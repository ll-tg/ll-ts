import type { TelegramApi } from "./types.js";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { assertSafeUpload } from "./helpers.js";
import { validateSemantics } from "./semantics.js";

/** Indicates local validation/preparation failed before HTTP dispatch began. */
export class DefinitelyNotSentError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "DefinitelyNotSentError";
  }
}

export function canonicalMethod(method: string): string {
  return method.replace(/_([a-z])/g, (_, letter: string) =>
    letter.toUpperCase(),
  );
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

export class TelegramClient implements TelegramApi {
  private readonly controllers = new Set<AbortController>();
  private webhookActive = false;
  constructor(
    private readonly token: string,
    private readonly timeoutMs = 30_000,
    private readonly fileRoot?: string,
    private readonly onRequest?: (failed: boolean, durationMs: number) => void,
  ) {
    if (!token) throw new Error("Telegram token is required");
  }
  async call<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    signal?: AbortSignal,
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
    const controller = new AbortController();
    const abortRequest = () => controller.abort();
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener("abort", abortRequest, { once: true });
    this.controllers.add(controller);
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let requestStartedAt: number | undefined;
    let failed = true;
    try {
      let body: BodyInit;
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
            if (typeof source === "string" && isLocalUploadReference(source)) {
              if (!this.fileRoot)
                throw new DefinitelyNotSentError(
                  `local upload ${source} requires a configured LL_TS_FILE_ROOT`,
                );
              const path = await assertSafeUpload(this.fileRoot, source);
              const attachment = `file${index}`;
              fields.append(
                attachment,
                new Blob([await readFile(path)]),
                basename(path),
              );
              multipart = true;
              prepared.push({ ...mediaItem, media: `attach://${attachment}` });
            } else prepared.push(item);
          }
          fields.append(key, JSON.stringify(prepared));
        } else if (
          mediaKeys.has(key) &&
          typeof value === "string" &&
          isLocalUploadReference(value)
        ) {
          if (!this.fileRoot)
            throw new DefinitelyNotSentError(
              `local upload ${value} requires a configured LL_TS_FILE_ROOT`,
            );
          const path = await assertSafeUpload(this.fileRoot, value);
          fields.append(key, new Blob([await readFile(path)]), basename(path));
          multipart = true;
        } else if (value !== undefined && value !== null)
          fields.append(
            key,
            typeof value === "string" ? value : JSON.stringify(value),
          );
      }
      body = multipart ? fields : JSON.stringify(params);
      requestStartedAt = Date.now();
      const response = await fetch(
        `https://api.telegram.org/bot${encodeURIComponent(this.token)}/${canonical}`,
        {
          method: "POST",
          ...(multipart
            ? {}
            : { headers: { "content-type": "application/json" } }),
          body,
          signal: controller.signal,
        },
      );
      const payload = (await response.json()) as {
        ok?: boolean;
        result?: T;
        description?: string;
      };
      if (!response.ok || !payload.ok)
        throw new Error(
          `Telegram ${canonical} failed: ${payload.description ?? response.statusText}`,
        );
      if (canonical === "setWebhook") this.webhookActive = Boolean(params.url);
      if (canonical === "deleteWebhook") this.webhookActive = false;
      failed = false;
      return payload.result as T;
    } catch (error) {
      if (
        requestStartedAt === undefined &&
        !(error instanceof DefinitelyNotSentError)
      )
        throw new DefinitelyNotSentError("Telegram request was not sent", {
          cause: error,
        });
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
  close(): void {
    for (const controller of this.controllers) controller.abort();
    this.controllers.clear();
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
