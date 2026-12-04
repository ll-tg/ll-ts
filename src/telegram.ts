import type { TelegramApi } from "./types.js";
import {
  currentApiMethods,
  currentApiTypes,
  type ApiMethod,
  type ApiTypeDescriptor,
} from "./schema.js";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { assertSafeUpload } from "./helpers.js";
import { validateSemantics } from "./semantics.js";
import {
  fileReferencePath,
  isLocalFileReference,
  unwrapFileReferences,
} from "./file-reference.js";
import { RequestRateLimiter } from "./rate-limit.js";

/** Indicates local validation/preparation failed before HTTP dispatch began. */
export class DefinitelyNotSentError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "DefinitelyNotSentError";
  }
}

/** Telegram API rejection with retry/migration metadata; no automatic retry is performed. */
export class TelegramApiError extends Error {
  constructor(
    message: string,
    readonly errorCode?: number,
    readonly retryAfterSeconds?: number,
    readonly migrateToChatId?: number,
  ) {
    super(message);
    this.name = "TelegramApiError";
  }
}

export function canonicalMethod(method: string): string {
  const canonical = method.replace(/_([a-z])/g, (_, letter: string) =>
    letter.toUpperCase(),
  );
  if (canonical === "kickChatMember") return "banChatMember";
  if (canonical === "getChatMembersCount") return "getChatMemberCount";
  return canonical;
}

function isValidMethod(method: string): boolean {
  return /^[A-Za-z][A-Za-z0-9_]*$/.test(method);
}

function isLocalUploadReference(value: string): boolean {
  return (
    !value.includes("://") &&
    (value.startsWith("./") ||
      value.startsWith("../") ||
      value.startsWith("/") ||
      value.includes("/"))
  );
}

/** Normalize Telegram-documented legacy aliases at the outgoing request boundary. */
export function normalizeTelegramCompatibility(value: unknown): unknown {
  if (Array.isArray(value))
    return value.map((item) => normalizeTelegramCompatibility(item));
  if (value === null || typeof value !== "object") return value;
  const source = value as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  const keyboardButton =
    source.type === "KeyboardButtonRequestUser" ||
    source.type === "KeyboardButtonRequestUsers" ||
    (typeof source.text === "string" && "request_user" in source);
  for (const [key, item] of Object.entries(source)) {
    const normalizedKey =
      keyboardButton && key === "request_user" ? "request_users" : key;
    if (normalizedKey in result)
      throw new Error(`duplicate values for aliased field ${normalizedKey}`);
    const normalizedValue =
      key === "type" && item === "KeyboardButtonRequestUser"
        ? "KeyboardButtonRequestUsers"
        : normalizeTelegramCompatibility(item);
    result[normalizedKey] = normalizedValue;
  }
  return result;
}

type RequestMode = "json" | "form" | "get";

function schemaTypeMatches(
  value: unknown,
  type: string,
  types: ReadonlyMap<string, ApiTypeDescriptor>,
  depth = 0,
  allowUnknownObjectFields = false,
): boolean {
  if (depth > 32) return false;
  const normalizedType = type.trim();
  const arrayPrefix = "Array of ";
  if (normalizedType.startsWith(arrayPrefix))
    return (
      Array.isArray(value) &&
      value.every((item) =>
        schemaTypeMatches(
          item,
          normalizedType.slice(arrayPrefix.length),
          types,
          depth + 1,
          allowUnknownObjectFields,
        ),
      )
    );
  const normalized = normalizedType.toLowerCase();
  if (normalized === "integer")
    return typeof value === "number" && Number.isInteger(value);
  if (normalized === "float" || normalized === "number")
    return typeof value === "number" && Number.isFinite(value);
  if (normalized === "boolean") return typeof value === "boolean";
  if (normalized === "string") return typeof value === "string";
  if (normalized === "true") return value === true;
  if (normalized.includes("inputfile"))
    return (
      typeof value === "string" || (typeof value === "object" && value !== null)
    );
  const descriptor = types.get(normalizedType);
  if (descriptor?.subtypes.length) {
    return (
      typeof value === "object" &&
      value !== null &&
      !Array.isArray(value) &&
      descriptor.subtypes.some((subtype) =>
        schemaTypeMatches(
          value,
          subtype,
          types,
          depth + 1,
          allowUnknownObjectFields,
        ),
      )
    );
  }
  if (descriptor?.fields !== null && descriptor?.fields !== undefined) {
    if (typeof value !== "object" || value === null || Array.isArray(value))
      return false;
    const object = value as Record<string, unknown>;
    const fields = new Map(
      descriptor.fields.map((field) => [field.name, field]),
    );
    if (
      !allowUnknownObjectFields &&
      Object.keys(object).some((key) => !fields.has(key))
    )
      return false;
    return descriptor.fields.every((field) => {
      const fieldValue = object[field.name];
      if (field.required && (fieldValue === undefined || fieldValue === null))
        return false;
      return (
        fieldValue === undefined ||
        fieldValue === null ||
        field.types.length === 0 ||
        field.types.some((fieldType) =>
          schemaTypeMatches(
            fieldValue,
            fieldType,
            types,
            depth + 1,
            allowUnknownObjectFields,
          ),
        )
      );
    });
  }
  if (descriptor?.fields === null)
    return typeof value === "object" && value !== null;
  if (normalized === "object")
    return typeof value === "object" && value !== null;
  return false;
}

function validateCheckedCall(
  method: string,
  params: Record<string, unknown>,
  catalog: readonly ApiMethod[],
  types: ReadonlyMap<string, ApiTypeDescriptor>,
): void {
  if (catalog.length === 0)
    throw new Error(
      "Telegram API schema is not installed; checked calls require installApiSchema() or an initialized CLI catalog",
    );
  const descriptor = catalog.find(
    (entry) =>
      entry.name === method ||
      entry.name.toLowerCase() === method.toLowerCase(),
  );
  if (!descriptor) throw new Error(`Unknown Telegram method: ${method}`);
  const fields = new Map(
    descriptor.parameters.map((parameter) => [parameter.name, parameter]),
  );
  for (const key of Object.keys(params))
    if (!fields.has(key))
      throw new Error(`Unknown parameter ${key} for ${method}`);
  for (const parameter of descriptor.parameters) {
    const value = params[parameter.name];
    if (parameter.required && (value === undefined || value === null))
      throw new Error(
        `Missing required parameter ${parameter.name} for ${method}`,
      );
    if (
      value !== undefined &&
      value !== null &&
      parameter.types.length &&
      !parameter.types.some((type) => schemaTypeMatches(value, type, types))
    )
      throw new TypeError(
        `Invalid type for parameter ${parameter.name} in ${method}`,
      );
  }
}

export class TelegramClient implements TelegramApi {
  private readonly controllers = new Set<AbortController>();
  private readonly rateLimiter: RequestRateLimiter;
  private webhookActive = false;
  private pollingActive = false;
  constructor(
    private readonly token: string,
    private readonly timeoutMs = 30_000,
    private readonly fileRoot?: string,
    private readonly onRequest?: (failed: boolean, durationMs: number) => void,
    requestsPerSecond = 30,
  ) {
    if (!token) throw new Error("Telegram token is required");
    if (!Number.isFinite(requestsPerSecond) || requestsPerSecond <= 0)
      throw new RangeError(
        "requestsPerSecond must be a positive finite number",
      );
    this.rateLimiter = new RequestRateLimiter(1000 / requestsPerSecond);
  }
  async call<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<T> {
    return this.request<T>(method, params, signal, "json");
  }
  private async request<T>(
    method: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    mode: RequestMode,
  ): Promise<T> {
    const canonical = canonicalMethod(method);
    if (!isValidMethod(canonical))
      throw new DefinitelyNotSentError(`Invalid Telegram method: ${method}`);
    params = normalizeTelegramCompatibility(params) as Record<string, unknown>;
    validateSemantics(canonical, params);
    if (canonical === "getUpdates" && this.webhookActive)
      throw new DefinitelyNotSentError(
        "getUpdates cannot be used while a webhook is active",
      );
    if (canonical === "setWebhook" && this.pollingActive)
      throw new DefinitelyNotSentError(
        "setWebhook cannot be used after polling; call deleteWebhook or resetUpdateMode first",
      );
    const controller = new AbortController();
    const abortRequest = () => controller.abort();
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener("abort", abortRequest, { once: true });
    this.controllers.add(controller);
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let requestStartedAt: number | undefined;
    let failed = true;
    try {
      let body: BodyInit | undefined;
      const fields = new FormData();
      let multipart = false;
      const mediaKeys = new Set([
        "photo",
        "document",
        "video",
        "audio",
        "animation",
        "voice",
        "sticker",
      ]);
      for (const [key, value] of Object.entries(params)) {
        if (key === "media" && Array.isArray(value)) {
          const prepared = [];
          for (const [index, item] of value.entries()) {
            if (!item || typeof item !== "object" || Array.isArray(item)) {
              prepared.push(item);
              continue;
            }
            const mediaItem = item as Record<string, unknown>;
            const source = mediaItem.media;
            const explicitPath = fileReferencePath(source);
            const uploadPath =
              explicitPath !== undefined && isLocalFileReference(source)
                ? explicitPath
                : explicitPath === undefined &&
                    typeof source === "string" &&
                    isLocalUploadReference(source)
                  ? source
                  : undefined;
            if (uploadPath !== undefined) {
              if (!this.fileRoot)
                throw new DefinitelyNotSentError(
                  `local upload ${uploadPath} requires a configured LL_TS_FILE_ROOT`,
                );
              const uploadLimit =
                canonical === "sendPhoto" ? 10 * 1024 * 1024 : 50 * 1024 * 1024;
              const path = await assertSafeUpload(
                this.fileRoot,
                uploadPath,
                uploadLimit,
              );
              const attachment = `file${index}`;
              fields.append(
                attachment,
                new Blob([await readFile(path)]),
                basename(path),
              );
              multipart = true;
              prepared.push({ ...mediaItem, media: `attach://${attachment}` });
            } else if (explicitPath !== undefined)
              prepared.push({ ...mediaItem, media: explicitPath });
            else prepared.push(item);
          }
          fields.append(key, JSON.stringify(prepared));
        } else if (
          fileReferencePath(value) !== undefined
            ? isLocalFileReference(value)
            : mediaKeys.has(key) &&
              typeof value === "string" &&
              isLocalUploadReference(value)
        ) {
          const localPath = fileReferencePath(value) ?? (value as string);
          if (!this.fileRoot)
            throw new DefinitelyNotSentError(
              `local upload ${localPath} requires a configured LL_TS_FILE_ROOT`,
            );
          const uploadLimit =
            canonical === "sendPhoto" ? 10 * 1024 * 1024 : 50 * 1024 * 1024;
          const path = await assertSafeUpload(
            this.fileRoot,
            localPath,
            uploadLimit,
          );
          fields.append(key, new Blob([await readFile(path)]), basename(path));
          multipart = true;
        } else if (fileReferencePath(value) !== undefined)
          fields.append(key, fileReferencePath(value)!);
        else if (value !== undefined && value !== null)
          fields.append(
            key,
            typeof value === "string" ? value : JSON.stringify(value),
          );
      }
      const serializedParams = unwrapFileReferences(params);
      const query = new URLSearchParams();
      const form = new URLSearchParams();
      for (const [key, value] of Object.entries(serializedParams)) {
        if (value === undefined || value === null) continue;
        const serialized =
          typeof value === "string" ? value : JSON.stringify(value);
        query.append(key, serialized);
        form.append(key, serialized);
      }
      const endpoint = `https://api.telegram.org/bot${encodeURIComponent(this.token)}/${canonical}`;
      const url = mode === "get" ? `${endpoint}?${query.toString()}` : endpoint;
      if (mode === "json")
        body = multipart ? fields : JSON.stringify(serializedParams);
      else if (mode === "form") body = multipart ? fields : form.toString();
      await this.rateLimiter.wait(controller.signal);
      requestStartedAt = Date.now();
      const response = await fetch(url, {
        method: mode === "get" ? "GET" : "POST",
        ...(multipart
          ? {}
          : mode === "json"
            ? { headers: { "content-type": "application/json" } }
            : mode === "form"
              ? {
                  headers: {
                    "content-type":
                      "application/x-www-form-urlencoded;charset=UTF-8",
                  },
                }
              : {}),
        ...(body === undefined ? {} : { body }),
        signal: controller.signal,
      });
      const payload = (await response.json()) as {
        ok?: boolean;
        result?: T;
        description?: string;
        error_code?: number;
        parameters?: { retry_after?: number; migrate_to_chat_id?: number };
      };
      if (!response.ok || !payload.ok)
        throw new TelegramApiError(
          `Telegram ${canonical} failed: ${(payload.description ?? response.statusText).split(this.token).join("[redacted]")}`,
          payload.error_code ?? response.status,
          payload.parameters?.retry_after,
          payload.parameters?.migrate_to_chat_id,
        );
      if (canonical === "setWebhook") this.webhookActive = Boolean(params.url);
      if (canonical === "deleteWebhook") this.webhookActive = false;
      if (canonical === "getUpdates") this.pollingActive = true;
      if (canonical === "deleteWebhook") this.pollingActive = false;
      failed = false;
      return payload.result as T;
    } catch (error) {
      if (
        requestStartedAt === undefined &&
        !(error instanceof DefinitelyNotSentError)
      )
        throw new DefinitelyNotSentError("Telegram request was not sent");
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abortRequest);
      this.controllers.delete(controller);
      if (requestStartedAt !== undefined) {
        try {
          this.onRequest?.(failed, Date.now() - requestStartedAt);
        } catch {
          // Telemetry must not alter Telegram API outcomes.
        }
      }
    }
  }
  /** Send using Telegram's POST form encoding; local files use multipart/form-data. */
  callForm<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<T> {
    return this.request<T>(method, params, signal, "form");
  }
  /** Send parameters in a Telegram GET query string. */
  callGet<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<T> {
    return this.request<T>(method, params, signal, "get");
  }
  /** Validate against the installed currentApiMethods() catalog before dispatch. */
  callChecked<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<T> {
    const canonical = canonicalMethod(method);
    const normalized = normalizeTelegramCompatibility(params) as Record<
      string,
      unknown
    >;
    const catalog = currentApiMethods();
    const descriptor = catalog.find(
      (entry) =>
        entry.name === canonical ||
        entry.name.toLowerCase() === canonical.toLowerCase(),
    );
    const types = currentApiTypes();
    validateCheckedCall(canonical, normalized, catalog, types);
    return this.request<unknown>(canonical, normalized, signal, "json").then(
      (result) => {
        if (
          descriptor?.returns?.length &&
          !descriptor.returns.some((type) =>
            schemaTypeMatches(result, type, types, 0, true),
          )
        )
          throw new TypeError(
            `Invalid response type for Telegram method ${canonical}`,
          );
        return result as T;
      },
    );
  }
  close(): void {
    for (const controller of this.controllers) controller.abort();
    this.controllers.clear();
  }
  /** Clear local mode state after an externally managed webhook/polling transition. */
  resetUpdateMode(): void {
    this.webhookActive = false;
    this.pollingActive = false;
  }
  sendMessage<T = unknown>(params: Record<string, unknown> = {}): Promise<T> {
    return this.call<T>("sendMessage", params);
  }
  getUpdates<T = unknown>(
    params: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<T> {
    return this.call<T>("getUpdates", params, signal);
  }
  send_message<T = unknown>(params: Record<string, unknown> = {}): Promise<T> {
    return this.sendMessage<T>(params);
  }
  answerCallbackQuery<T = unknown>(
    params: Record<string, unknown> = {},
  ): Promise<T> {
    return this.call<T>("answerCallbackQuery", params);
  }
  answer_callback_query<T = unknown>(
    params: Record<string, unknown> = {},
  ): Promise<T> {
    return this.answerCallbackQuery<T>(params);
  }
}
