import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import type { TelegramApi, TelegramUpdate } from "./types.js";
import type { MethodDescriptor } from "./schema.js";

export type SendModifiers = {
  parseMode?: "HTML" | "Markdown" | "MarkdownV2";
  mute?: boolean;
  pin?: boolean;
};
export type InlineButton = { text: string; callback_data: string };
export type MediaKind = "photo" | "video" | "audio" | "document";
export type MediaGroupItem = {
  type: MediaKind;
  media: string;
  caption?: string;
  parse_mode?: string;
};

/** Parse bare modifier words without relying on argument order. */
export function inferModifiers(words: readonly string[]): {
  parse_mode?: string;
  disable_notification?: boolean;
  pin?: boolean;
} {
  const result: {
    parse_mode?: string;
    disable_notification?: boolean;
    pin?: boolean;
  } = {};
  for (const raw of words) {
    const word = raw.toLowerCase();
    if (["html", "markdown", "markdownv2"].includes(word))
      result.parse_mode =
        word === "html"
          ? "HTML"
          : word === "markdown"
            ? "Markdown"
            : "MarkdownV2";
    else if (["mute", "silent", "quiet"].includes(word))
      result.disable_notification = true;
    else if (["unmute", "notify"].includes(word))
      result.disable_notification = false;
    else if (word === "pin") result.pin = true;
  }
  return result;
}

/** Supports sendPhoto/sendDocument(path, caption) and (caption, path) forms. */
export function mediaParams(
  method: "sendPhoto" | "sendDocument" | "sendVideo" | "sendAudio",
  chatId: number | string,
  first: string,
  second?: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const mediaKey =
    method === "sendPhoto"
      ? "photo"
      : method === "sendDocument"
        ? "document"
        : method === "sendVideo"
          ? "video"
          : "audio";
  const isPathOrUrl = (value: string) =>
    /^(https?:\/\/|file_id:|\.?\.?\/|\/)/i.test(value);
  if (second !== undefined && !isPathOrUrl(first) && isPathOrUrl(second))
    throw new Error(
      `Use canonical ${method}(media, caption) argument order; caption-first media calls are not supported`,
    );
  return {
    chat_id: chatId,
    [mediaKey]: first,
    ...(second === undefined ? {} : { caption: second }),
    ...extra,
  };
}

export function inlineKeyboard(
  buttons: readonly (InlineButton | readonly [string, string])[],
): { inline_keyboard: InlineButton[][] } {
  return {
    inline_keyboard: [
      buttons.map((button) =>
        Array.isArray(button)
          ? { text: button[0], callback_data: button[1] }
          : (button as InlineButton),
      ),
    ],
  };
}
export function pollOptions(options: readonly string[]): string[] {
  if (
    options.length < 2 ||
    options.length > 10 ||
    options.some((option) => !option.trim())
  )
    throw new Error("Telegram polls require 2–10 non-empty options");
  return [...options];
}
export function pollParams(
  chatId: number | string,
  question: string,
  options: readonly string[],
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  if (!question.trim() || question.length > 300)
    throw new Error("Poll question must contain 1–300 characters");
  return { chat_id: chatId, question, options: pollOptions(options), ...extra };
}
export function mediaGroup(items: readonly MediaGroupItem[]): {
  media: MediaGroupItem[];
} {
  if (items.length < 2 || items.length > 10)
    throw new Error("Telegram media groups require 2–10 items");
  return { media: items.map((item) => ({ ...item })) };
}

export type Action = { method: string; params: Record<string, unknown> };
export const METHOD_ALIASES: Readonly<Record<string, string>> = {
  send: "sendMessage",
  photo: "sendPhoto",
  document: "sendDocument",
  video: "sendVideo",
  audio: "sendAudio",
  location: "sendLocation",
  poll: "sendPoll",
  edit: "editMessageText",
  updates: "getUpdates",
  reply: "sendMessage",
  forward: "forwardMessage",
  copy: "copyMessage",
  album: "sendMediaGroup",
  webhook: "setWebhook",
  off: "deleteWebhook",
  ban: "banChatMember",
  count: "getChatMemberCount",
  send_message: "sendMessage",
  send_photo: "sendPhoto",
  send_document: "sendDocument",
  answer_callback_query: "answerCallbackQuery",
  kickChatMember: "banChatMember",
  getChatMembersCount: "getChatMemberCount",
  unwebhook: "deleteWebhook",
};
export function canonicalMethodAlias(method: string): string {
  const camel = method.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase());
  return METHOD_ALIASES[method] ?? METHOD_ALIASES[camel] ?? camel;
}

/** Ordered API actions stop naturally on the first rejected call. */
export async function runActions(
  api: TelegramApi,
  actions: readonly Action[],
): Promise<unknown[]> {
  const results: unknown[] = [];
  for (const action of actions)
    results.push(await api.call(action.method, action.params));
  return results;
}

/** Expand only documented scalar update fields and a bounded set of known Telegram object fields. */
export function expandPlaceholders(
  template: string,
  update: TelegramUpdate,
): string {
  const fields: Record<string, unknown> = { update_id: update.update_id };
  const events = [
    "message",
    "edited_message",
    "channel_post",
    "edited_channel_post",
    "business_message",
    "edited_business_message",
    "deleted_business_messages",
    "callback_query",
    "inline_query",
    "chosen_inline_result",
    "shipping_query",
    "pre_checkout_query",
    "my_chat_member",
    "chat_member",
    "chat_join_request",
    "poll",
    "poll_answer",
    "message_reaction",
    "message_reaction_count",
    "chat_boost",
    "removed_chat_boost",
    "business_connection",
    "purchased_paid_media",
    "guest_message",
    "widget_query",
    "shared_widget_query",
    "managed_bot",
    "subscription",
    "stopped_message_generation",
  ];
  const scalar = (value: unknown): value is string | number | boolean =>
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean";
  const record = (value: unknown): Record<string, unknown> | undefined =>
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  for (const key of events) {
    const obj = record(update[key]);
    if (!obj) continue;
    // Only documented top-level scalar names are exported; no arbitrary paths.
    for (const field of [
      "id",
      "text",
      "data",
      "query",
      "invoice_payload",
      "user_id",
      "chat_id",
      "message_id",
      "poll_id",
      "callback_query_id",
      "inline_query_id",
      "shipping_query_id",
      "pre_checkout_query_id",
    ])
      if (scalar(obj[field])) fields[field] = obj[field];
    if (scalar(obj.id)) {
      fields["event_id"] = obj.id;
      fields[`${key}_id`] = obj.id;
    }
    const from = record(obj.from) ?? record(obj.user);
    if (scalar(from?.id)) fields.user_id = from.id;
    const chat = record(obj.chat);
    if (scalar(chat?.id)) fields.chat_id = chat.id;
    // Message-shaped updates (and callback_query.message) expose only known IDs/text.
    const msg = key === "callback_query" ? record(obj.message) : obj;
    if (msg) {
      if (scalar(msg.message_id)) fields.message_id = msg.message_id;
      if (scalar(msg.text)) fields.text = msg.text;
      const msgChat = record(msg.chat);
      if (scalar(msgChat?.id)) fields.chat_id = msgChat.id;
    }
    if (key === "callback_query" && scalar(obj.id))
      fields.callback_query_id = obj.id;
    if (key === "inline_query" && scalar(obj.id))
      fields.inline_query_id = obj.id;
    if (key === "shipping_query" && scalar(obj.id))
      fields.shipping_query_id = obj.id;
    if (key === "pre_checkout_query" && scalar(obj.id))
      fields.pre_checkout_query_id = obj.id;
  }
  return template.replace(/\{([^{}]+)\}/g, (_match, name: string) => {
    if (Object.hasOwn(fields, name)) return String(fields[name]);
    const path = name.split(".");
    if (
      path.length < 2 ||
      path.length > 6 ||
      path.some(
        (part) =>
          !/^[A-Za-z_][A-Za-z0-9_]*$/.test(part) ||
          ["__proto__", "prototype", "constructor"].includes(part),
      )
    )
      throw new Error(`Unavailable placeholder: {${name}}`);
    let current: unknown = update;
    for (const part of path) {
      if (
        current === null ||
        typeof current !== "object" ||
        Array.isArray(current) ||
        !Object.hasOwn(current, part)
      )
        throw new Error(`Unavailable placeholder: {${name}}`);
      current = (current as Record<string, unknown>)[part];
    }
    if (
      typeof current !== "string" &&
      typeof current !== "number" &&
      typeof current !== "boolean"
    )
      throw new Error(`Unavailable placeholder: {${name}}`);
    return String(current);
  });
}

/** Expand placeholders in API parameter values without rescanning inserted text. */
export function expandApiPlaceholders<T>(value: T, update: TelegramUpdate): T {
  if (typeof value === "string") return expandPlaceholders(value, update) as T;
  if (Array.isArray(value))
    return value.map((item) => expandApiPlaceholders(item, update)) as T;
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        expandApiPlaceholders(item, update),
      ]),
    ) as T;
  return value;
}

/** Validate method existence, parameter names and required fields using indexed Telegram schema metadata. */
export function validateApiCall(
  method: string,
  params: Record<string, unknown>,
  methods: ReadonlyMap<string, MethodDescriptor>,
): void {
  const descriptor =
    methods.get(method) ??
    methods.get(method[0]?.toLowerCase() + method.slice(1));
  if (!descriptor) throw new Error(`Unknown Telegram method: ${method}`);
  for (const key of Object.keys(params))
    if (descriptor.parameters.size && !descriptor.parameters.has(key))
      throw new Error(`Unknown parameter ${key} for ${method}`);
  for (const required of descriptor.required ?? [])
    if (params[required] === undefined || params[required] === null)
      throw new Error(`Missing required parameter ${required} for ${method}`);
}

/** Decorate an API with generated-schema checks without changing its transport. */
export function schemaValidatedApi(
  api: TelegramApi,
  methods: ReadonlyMap<string, MethodDescriptor>,
): TelegramApi {
  return {
    call<T = unknown>(
      method: string,
      params: Record<string, unknown> = {},
    ): Promise<T> {
      validateApiCall(method, params, methods);
      return api.call<T>(method, params);
    },
  };
}

/** Restrict an upload to a regular file contained under root; rejects traversal and symlink escapes. */
export async function assertSafeUpload(
  root: string,
  candidate: string,
  maxBytes = 16 * 1024 * 1024,
): Promise<string> {
  if (!root || !candidate || isAbsolute(candidate))
    throw new Error("Upload path must be relative to a configured file root");
  const rootPath = await realpath(root);
  const requested = resolve(rootPath, candidate);
  const resolved = await realpath(requested);
  const rel = relative(rootPath, resolved);
  if (!rel || rel.startsWith("..") || isAbsolute(rel))
    throw new Error("Upload path escapes configured file root");
  const info = await stat(resolved);
  if (!info.isFile()) throw new Error("Upload must be a regular file");
  if (info.size > maxBytes) throw new Error(`Upload exceeds ${maxBytes} bytes`);
  return resolved;
}

/** Choose positional parameter keys per common Telegram methods, preserving flexibility for other methods. */
export function positionalParams(
  method: string,
  values: readonly unknown[],
  parameterOrder: readonly string[],
): Record<string, unknown> {
  const normalized = canonicalMethodAlias(method);
  const special: Record<string, string[]> = {
    sendMessage: ["text"],
    sendPhoto: ["media", "caption"],
    sendDocument: ["media", "caption"],
    sendVideo: ["media", "caption"],
    sendAudio: ["media", "caption"],
    sendLocation: ["latitude", "longitude"],
    sendPoll: ["question", "options"],
    editMessageText: ["text", "chat_id", "message_id"],
    reply: ["text"],
    forward: [],
    copy: [],
  };
  const keys = special[normalized] ?? [...parameterOrder];
  if (values.length > keys.length)
    throw new Error(`Too many positional arguments for ${normalized}`);
  const result = Object.fromEntries(
    values.map((value, index) => [keys[index], value]),
  );
  if (
    normalized === "editMessageText" &&
    typeof result.chat_id === "number" &&
    typeof result.message_id === "number" &&
    result.chat_id > 0 &&
    result.message_id > 0 &&
    result.message_id > result.chat_id
  ) {
    [result.chat_id, result.message_id] = [result.message_id, result.chat_id];
  }
  return result;
}

/** Invoke a method from concise positional values; schema order handles the long tail. */
export async function callPositional<T = unknown>(
  api: TelegramApi,
  method: string,
  values: readonly unknown[],
  parameterOrder: readonly string[] = [],
): Promise<T> {
  const canonical = canonicalMethodAlias(method);
  const params = positionalParams(canonical, values, parameterOrder);
  return api.call<T>(canonical, params);
}
