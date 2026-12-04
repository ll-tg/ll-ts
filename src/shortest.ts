import type { ApiMethod, ApiParameter } from "./schema.js";
import { configFromEnv } from "./config.js";
import { currentApiMethods, schemaMethods, type ApiSchema } from "./schema.js";
import { NativeBot } from "./dsl.js";
import { assertSafeUpload, expandApiPlaceholders } from "./helpers.js";
import {
  containsLocalFileReference,
  fileReference,
  fileReferencePath,
  isLocalFileReference,
  unwrapFileReferences,
} from "./file-reference.js";
import type {
  RuntimeConfig,
  TelegramUpdate,
  UpdateMiddleware,
} from "./types.js";

export type ShortestApiCall = {
  method: string;
  params: Record<string, unknown>;
};
export type ShortestAction =
  | {
      kind: "reply";
      text: string;
      modifiers: Record<string, unknown>;
      pin: boolean;
    }
  | { kind: "api"; call: ShortestApiCall }
  | { kind: "sequence"; actions: ShortestApiCall[] };
export type ShortestRoute = {
  pattern: string;
  line: number;
  action: ShortestAction;
};
export type ShortestProgram = {
  routes: ShortestRoute[];
};
export type ShortestDiagnostic = { line: number; message: string };
export class ShortestSyntaxError extends Error {
  readonly diagnostics: ShortestDiagnostic[];
  constructor(diagnostics: ShortestDiagnostic[]) {
    super(diagnostics.map((d) => `line ${d.line}: ${d.message}`).join("\n"));
    this.name = "ShortestSyntaxError";
    this.diagnostics = diagnostics;
  }
}

const EVENTS = new Set([
  "message",
  "edited_message",
  "channel_post",
  "edited_channel_post",
  "business_message",
  "edited_business_message",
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
  "deleted_business_messages",
  "guest_message",
  "widget_query",
  "shared_widget_query",
  "managed_bot",
  "subscription",
  "stopped_message_generation",
]);
const PREFERRED: Record<string, string> = {
  sendMessage: "send",
  sendPhoto: "photo",
  sendDocument: "document",
  sendLocation: "location",
  sendPoll: "poll",
  editMessageText: "edit",
  sendMediaGroup: "album",
  forwardMessage: "forward",
  copyMessage: "copy",
  getUpdates: "updates",
  setWebhook: "webhook",
  deleteWebhook: "off",
  banChatMember: "ban",
  getChatMemberCount: "count",
};
const PREFIXES = new Set([
  "add",
  "answer",
  "approve",
  "ban",
  "close",
  "convert",
  "copy",
  "create",
  "decline",
  "delete",
  "edit",
  "export",
  "forward",
  "get",
  "gift",
  "hide",
  "leave",
  "log",
  "open",
  "pin",
  "post",
  "promote",
  "read",
  "refund",
  "remove",
  "reopen",
  "replace",
  "repost",
  "restrict",
  "revoke",
  "save",
  "send",
  "set",
  "stop",
  "transfer",
  "unban",
  "unhide",
  "unpin",
  "upgrade",
  "upload",
  "verify",
]);

function kebab(method: string): string {
  let result = "";
  let previousLowerOrDigit = false;
  for (const character of method) {
    if (/[A-Z]/.test(character) && previousLowerOrDigit) result += "-";
    result += character.toLowerCase();
    previousLowerOrDigit = /[a-z0-9]/.test(character);
  }
  return result;
}
function shortened(_method: string, full: string): string {
  const split = full.indexOf("-");
  if (split < 0) return full;
  const prefix = full.slice(0, split);
  const suffix = full.slice(split + 1);
  return PREFIXES.has(prefix) && suffix ? suffix : full;
}
function buildRouteCatalog(
  methods: readonly ApiMethod[],
): ReadonlyMap<string, string> {
  const candidates = methods
    .filter(
      (m) => !["answerCallbackQuery", "answerInlineQuery"].includes(m.name),
    )
    .map((method) => {
      const full = kebab(method.name);
      return {
        method: method.name,
        full,
        candidate: PREFERRED[method.name] ?? shortened(method.name, full),
        preferred: Boolean(PREFERRED[method.name]),
      };
    });
  const counts = new Map<string, number>();
  for (const item of candidates)
    counts.set(item.candidate, (counts.get(item.candidate) ?? 0) + 1);
  return new Map(
    candidates.map((item) => [
      item.preferred || counts.get(item.candidate) === 1
        ? item.candidate
        : item.full,
      item.method,
    ]),
  );
}
export let API_ROUTE_CATALOG: ReadonlyMap<string, string> =
  buildRouteCatalog(currentApiMethods());
let activeMethods: readonly ApiMethod[] = currentApiMethods();
let activeRoutes: ReadonlyMap<string, string> = API_ROUTE_CATALOG;

function fail(line: number, message: string): never {
  throw new ShortestSyntaxError([{ line, message }]);
}
function lineAt(source: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) if (source[i] === "\n") line++;
  return line;
}
function topLevelEnd(text: string, start: number): number {
  let quote = false;
  let escaped = false;
  const stack: string[] = [];
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote) {
      if (ch === "\\") escaped = true;
      else if (ch === '"') quote = false;
      continue;
    }
    if (ch === '"') quote = true;
    else if (ch === "[" || ch === "{" || ch === "(") stack.push(ch);
    else if (ch === "]" || ch === "}" || ch === ")") {
      const expected = ch === "]" ? "[" : ch === "}" ? "{" : "(";
      if (stack.pop() !== expected) return -1;
    } else if (ch === "\n" && stack.length === 0) return i;
  }
  return quote || stack.length ? -1 : text.length;
}
function findUnquoted(text: string, character: string): number {
  let quote = false;
  let escaped = false;
  const stack: string[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote) {
      if (ch === "\\") escaped = true;
      else if (ch === '"') quote = false;
      continue;
    }
    if (ch === character && stack.length === 0) return i;
    if (ch === '"') quote = true;
    else if (ch === "[" || ch === "{" || ch === "(") stack.push(ch);
    else if (ch === "]" || ch === "}" || ch === ")") stack.pop();
  }
  return -1;
}
function decodeString(raw: string, line: number): string {
  if (!raw.startsWith('"')) fail(line, "expected a quoted string");
  const body = raw.slice(1, raw.endsWith('"') ? -1 : undefined);
  if (!raw.endsWith('"')) fail(line, "unterminated quoted string");
  let output = "";
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (ch !== "\\") {
      output += ch;
      continue;
    }
    if (++i >= body.length) fail(line, "trailing escape in quoted string");
    const next = body[i]!;
    output +=
      next === "n" ? "\n" : next === "r" ? "\r" : next === "t" ? "\t" : next;
  }
  return output;
}
function splitValues(text: string, line: number): string[] {
  const values: string[] = [];
  let start = 0;
  let quote = false;
  let escaped = false;
  const stack: string[] = [];
  let afterComma = false;
  const push = (end: number) => {
    const value = text.slice(start, end).trim();
    if (!value) fail(line, "empty positional value");
    values.push(value);
    start = end + 1;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote) {
      if (ch === "\\") escaped = true;
      else if (ch === '"') quote = false;
      continue;
    }
    if (ch === '"') quote = true;
    else if (ch === "[" || ch === "{" || ch === "(") stack.push(ch);
    else if (ch === "]" || ch === "}" || ch === ")") {
      const expected = ch === "]" ? "[" : ch === "}" ? "{" : "(";
      if (stack.pop() !== expected) fail(line, "unbalanced API/JSON value");
    } else if (stack.length === 0 && ch === ",") {
      push(i);
      afterComma = true;
    } else if (stack.length === 0 && /\s/.test(ch)) {
      const left = text.slice(start, i).trimEnd();
      const right = text.slice(i + 1).trimStart();
      if (left && right && !left.endsWith("=") && !right.startsWith("=")) {
        push(i);
        while (text[start] === " ") start++;
        afterComma = false;
      }
    } else if (ch.trim()) afterComma = false;
  }
  if (quote || escaped || stack.length)
    fail(line, "unterminated quoted or nested API value");
  const rest = text.slice(start).trim();
  if (rest) values.push(rest);
  else if (afterComma) fail(line, "trailing comma in positional values");
  return values;
}
function parseValue(raw: string, line: number): unknown {
  const value = raw.trim();
  if (!value) fail(line, "empty value");
  if (/^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(value))
    fail(
      line,
      "named API arguments are not source syntax; use positional values",
    );
  if (value.startsWith('"')) return decodeString(value, line);
  if (value.startsWith("json(") && value.endsWith(")")) {
    try {
      return JSON.parse(value.slice(5, -1));
    } catch {
      fail(line, "malformed JSON value");
    }
  }
  if (value.startsWith("file(") && value.endsWith(")")) {
    const inner = value.slice(5, -1).trim();
    const path = inner.startsWith('"') ? decodeString(inner, line) : inner;
    try {
      return fileReference(path);
    } catch (error) {
      fail(line, String(error));
    }
  }
  if (
    (value.startsWith("[") && value.endsWith("]")) ||
    (value.startsWith("{") && value.endsWith("}"))
  ) {
    try {
      return JSON.parse(value);
    } catch {
      if (value.startsWith("[")) return parseCompactArray(value, line);
      fail(line, "malformed JSON object");
    }
  }
  if (value === "true") return true;
  if (value === "false") return false;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value))
    return Number(value);
  if (/\s/.test(value))
    fail(line, `bare values cannot contain whitespace: ${value}`);
  return value;
}
function parseCompactArray(raw: string, line: number): unknown[] {
  const inner = raw.slice(1, -1).trim();
  if (!inner) return [];
  return splitValues(inner, line).map((item) => {
    if (item.startsWith('"')) return decodeString(item, line);
    if (item === "true") return true;
    if (item === "false") return false;
    if (/^-?\d+(?:\.\d+)?$/.test(item)) return Number(item);
    if (item.startsWith("{") || item.startsWith("["))
      return parseValue(item, line);
    if (/\s/.test(item))
      fail(line, `quote array labels containing whitespace: ${item}`);
    return item;
  });
}
function jsonLike(raw: string, line: number): unknown {
  const trimmed = raw.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return parseCompactArray(trimmed, line);
    }
  }
  return parseValue(trimmed, line);
}
function paramType(parameter: ApiParameter): string[] {
  return [...parameter.types];
}

function positionalOrder(method: ApiMethod): string[] {
  const names = method.parameters.map((p) => p.name);
  const required = method.parameters
    .filter((p) => p.required)
    .map((p) => p.name);
  const requiredWithoutChat = required.filter((name) => name !== "chat_id");
  let preferred: string[] = [];
  if (method.name === "sendMessage")
    preferred = ["text", "parse_mode", "disable_notification"];
  else if (
    [
      "sendPhoto",
      "sendDocument",
      "sendAudio",
      "sendVideo",
      "sendAnimation",
      "sendVoice",
    ].includes(method.name)
  ) {
    const media = method.parameters.find((p) =>
      ["photo", "document", "audio", "video", "animation", "voice"].includes(
        p.name,
      ),
    )?.name;
    if (media) preferred = [media, "caption"];
  } else if (method.name === "sendPoll") preferred = ["question", "options"];
  else if (["sendLocation", "editMessageLiveLocation"].includes(method.name))
    preferred = ["latitude", "longitude"];
  else if (method.name === "editMessageText")
    preferred = ["text", "chat_id", "message_id"];
  else if (method.name === "editMessageCaption")
    preferred = ["caption", "chat_id", "message_id"];
  else if (method.name === "editMessageReplyMarkup")
    preferred = ["chat_id", "message_id", "reply_markup"];
  for (const name of requiredWithoutChat)
    if (!preferred.includes(name)) preferred.push(name);
  if (!preferred.length && required.includes("chat_id"))
    preferred.push("chat_id");
  // Generated Telegram schemas commonly put optional context fields (for
  // example business_connection_id and message_thread_id) before the actual
  // required payload. Positional syntax is sparse: callers must not have to
  // provide those optional prefixes just to reach a required field. Keep the
  // generated order within each group, but always emit required fields first.
  const optional = names.filter(
    (name) =>
      name !== "chat_id" &&
      !preferred.includes(name) &&
      !requiredWithoutChat.includes(name),
  );
  return [
    ...preferred.filter((name) => names.includes(name)),
    ...requiredWithoutChat.filter(
      (name) => names.includes(name) && !preferred.includes(name),
    ),
    ...optional,
  ];
}
function scalarModifier(
  method: ApiMethod,
  value: unknown,
): [string, unknown] | undefined {
  if (
    typeof value === "boolean" &&
    method.parameters.some((p) => p.name === "disable_notification")
  )
    return ["disable_notification", value];
  if (typeof value !== "string") return;
  const word = value.toLowerCase();
  if (["html", "markdown", "markdownv2"].includes(word)) {
    const name = method.parameters.some((p) => p.name === "parse_mode")
      ? "parse_mode"
      : method.parameters.some((p) => p.name === "question_parse_mode")
        ? "question_parse_mode"
        : undefined;
    if (!name) return;
    return [
      name,
      word === "html"
        ? "HTML"
        : word === "markdown"
          ? "Markdown"
          : "MarkdownV2",
    ];
  }
  if (
    ["mute", "silent", "quiet"].includes(word) &&
    method.parameters.some((p) => p.name === "disable_notification")
  )
    return ["disable_notification", true];
  if (
    ["unmute", "notify"].includes(word) &&
    method.parameters.some((p) => p.name === "disable_notification")
  )
    return ["disable_notification", false];
}
function compactPoll(value: unknown, line: number): unknown {
  if (
    typeof value === "string" &&
    value.startsWith("[") &&
    value.endsWith("]")
  ) {
    const options = parseCompactArray(value, line);
    if (
      options.some(
        (item) =>
          typeof item !== "string" ||
          (/\s/.test(item) && !value.includes(JSON.stringify(item))),
      )
    )
      fail(line, "quote poll options containing whitespace");
    return options;
  }
  return value;
}
function parseMediaGroup(raw: string, line: number): Record<string, unknown>[] {
  const inner = raw.slice(1, -1).trim();
  const items = splitValues(inner, line).map((item) => {
    const colon = findUnquoted(item, ":");
    if (colon <= 0) fail(line, "album items must use type:media");
    const type = item.slice(0, colon).trim();
    if (!["photo", "video", "audio", "document"].includes(type))
      fail(line, `unsupported album media type: ${type}`);
    const components = splitValues(item.slice(colon + 1), line);
    if (components.length < 1 || components.length > 2)
      fail(line, "album item accepts media and optional caption");
    const media = parseValue(components[0]!, line);
    const caption =
      components[1] === undefined ? undefined : parseValue(components[1], line);
    return { type, media, ...(caption === undefined ? {} : { caption }) };
  });
  if (items.length < 2 || items.length > 10)
    fail(line, "albums must contain 2–10 media items");
  const types = items.map((item) => item.type);
  const first = types[0];
  if (
    first === "audio" || first === "document"
      ? types.some((type) => type !== first)
      : types.some((type) => type !== "photo" && type !== "video")
  )
    fail(line, "album media types are incompatible");
  return items;
}
function validateParams(
  method: ApiMethod,
  params: Record<string, unknown>,
  line: number,
): void {
  const known = new Set(method.parameters.map((p) => p.name));
  for (const key of Object.keys(params))
    if (!known.has(key))
      fail(line, `unknown parameter ${key} for API method ${method.name}`);
  for (const parameter of method.parameters)
    if (
      parameter.required &&
      parameter.name !== "chat_id" &&
      params[parameter.name] === undefined
    )
      fail(
        line,
        `missing required parameter ${parameter.name} for API method ${method.name}`,
      );
  for (const [name, value] of Object.entries(params)) {
    const descriptor = method.parameters.find((p) => p.name === name)!;
    const types = paramType(descriptor);
    if (value === undefined || value === null) continue;
    if (
      types.includes("Integer") &&
      (typeof value !== "number" || !Number.isInteger(value)) &&
      !(
        types.includes("String") &&
        typeof value === "string" &&
        /^@?[A-Za-z0-9_-]+$/.test(value)
      )
    )
      fail(line, `parameter ${name} must be an integer or string`);
    if (
      types.includes("Float") &&
      typeof value !== "number" &&
      typeof value !== "string"
    )
      fail(line, `parameter ${name} must be numeric`);
    if (
      types.includes("Boolean") &&
      typeof value !== "boolean" &&
      value !== "true" &&
      value !== "false"
    )
      fail(line, `parameter ${name} must be boolean`);
    if (types.some((type) => type.startsWith("Array")) && !Array.isArray(value))
      fail(line, `parameter ${name} must be a JSON array`);
    if (
      types.includes("String") &&
      typeof value !== "string" &&
      !types.some(
        (type) =>
          type.startsWith("Array") ||
          type.startsWith("Input") ||
          type.startsWith("Inline") ||
          type === "Boolean" ||
          type === "Integer",
      )
    )
      fail(line, `parameter ${name} must be a string`);
  }
}
function actionCall(
  methodName: string,
  args: string[],
  line: number,
): ShortestApiCall {
  const method = activeMethods.find((item) => item.name === methodName);
  if (!method) fail(line, `unknown Telegram API method: ${methodName}`);
  let values = args.map((arg) => parseValue(arg, line));
  const params: Record<string, unknown> = {};
  if (method.name === "sendMessage") {
    if (!values.length)
      fail(line, "missing required parameter text for API method sendMessage");
    params.text = values[0];
    for (const value of values.slice(1)) {
      const modifier = scalarModifier(method, value);
      if (modifier) {
        if (params[modifier[0]] !== undefined)
          fail(line, `duplicate modifier ${modifier[0]}`);
        params[modifier[0]] = modifier[1];
      } else if (typeof value === "object" && value && !Array.isArray(value)) {
        if (params.reply_markup !== undefined)
          fail(line, "duplicate reply markup");
        params.reply_markup = value;
      } else if (Array.isArray(value)) {
        if (params.entities !== undefined) fail(line, "duplicate entities");
        params.entities = value;
      } else {
        const next = positionalOrder(method).find(
          (key) => params[key] === undefined,
        );
        if (!next)
          fail(line, `too many positional arguments for ${method.name}`);
        params[next] = value;
      }
    }
  } else {
    const mediaName = method.parameters.find((p) =>
      ["photo", "document", "video", "audio", "animation", "voice"].includes(
        p.name,
      ),
    )?.name;
    if (mediaName && values.length >= 2) {
      const first = values[0];
      const second = values[1];
      const isMedia = (value: unknown) =>
        isLocalFileReference(value) ||
        (typeof value === "string" &&
          /^(https?:\/\/|file_id:|attach:\/\/|\.\.?\/|\/)/i.test(value));
      if (isMedia(first) && !isMedia(second))
        fail(
          line,
          `use canonical caption-first order for /${[...activeRoutes].find(([, method]) => method === methodName)?.[0] ?? methodName}`,
        );
      params[mediaName] = second;
      params.caption = first;
      values = values.slice(2);
    }
    if (method.name === "sendPoll" && values.length > 1)
      values[1] = compactPoll(
        args[1]!.startsWith("[") ? args[1] : values[1],
        line,
      );
    if (
      method.name === "sendMediaGroup" &&
      values.length &&
      typeof values[0] === "string" &&
      values[0].startsWith("[") &&
      !Array.isArray(values[0])
    )
      values[0] = parseMediaGroup(args[0]!, line);
    if (
      method.name === "editMessageText" &&
      values.length === 2 &&
      typeof values[1] === "string" &&
      !/^-?\d+$/.test(values[1]) &&
      !values[1].startsWith("@") &&
      values[1] !== "{chat_id}"
    ) {
      params.text = values[0];
      params.inline_message_id = values[1];
      values = [];
    } else if (method.name === "editMessageText" && values.length >= 3) {
      const [text, a, b] = values;
      if (typeof a === "number" && typeof b === "number") {
        if (a === 0 || b === 0 || (a < 0 && b < 0))
          fail(
            line,
            "edit requires one positive message_id and a non-zero chat_id",
          );
        params.text = text;
        if (a < 0 || b < 0) {
          params.chat_id = a < 0 ? a : b;
          params.message_id = a < 0 ? b : a;
        } else {
          params.chat_id = Math.max(a, b);
          params.message_id = Math.min(a, b);
        }
        values = values.slice(3);
      } else if (
        typeof a === "number" &&
        a > 0 &&
        typeof b === "string" &&
        b.startsWith("@")
      ) {
        params.text = text;
        params.chat_id = b;
        params.message_id = a;
        values = values.slice(3);
      }
    }
    const primaryCount =
      method.name === "sendPoll" ||
      method.name === "sendLocation" ||
      method.name === "editMessageLiveLocation"
        ? 2
        : method.name.startsWith("send") && mediaName
          ? 2
          : 0;
    const order = positionalOrder(method);
    for (let i = 0; i < values.length; i++) {
      const value = values[i];
      if (i >= primaryCount) {
        const modifier = scalarModifier(method, value);
        if (modifier) {
          if (params[modifier[0]] !== undefined)
            fail(line, `duplicate modifier ${modifier[0]}`);
          params[modifier[0]] = modifier[1];
          continue;
        }
      }
      let key = order.find((name) => params[name] === undefined);
      if (mediaName && i < 2 && params[mediaName] !== undefined)
        key = order.find(
          (name) =>
            name !== "chat_id" &&
            name !== "caption" &&
            params[name] === undefined,
        );
      if (!key) fail(line, `too many positional arguments for ${method.name}`);
      params[key] = value;
    }
  }
  if (method.name === "sendMessage" && Array.isArray(params.reply_markup)) {
    const buttons = params.reply_markup;
    if (
      buttons.some(
        (item) =>
          typeof item !== "string" &&
          (typeof item !== "object" || item === null),
      )
    )
      fail(line, "invalid inline keyboard shorthand");
  }
  validateParams(method, params, line);
  return { method: method.name, params };
}
function splitSequence(raw: string, line: number): string[] {
  const parts: string[] = [];
  let quote = false;
  let escape = false;
  const stack: string[] = [];
  let start = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (escape) {
      escape = false;
      continue;
    }
    if (quote) {
      if (ch === "\\") escape = true;
      else if (ch === '"') quote = false;
      continue;
    }
    if (ch === '"') quote = true;
    else if (["[", "{", "("].includes(ch)) stack.push(ch);
    else if (["]", "}", ")"].includes(ch)) stack.pop();
    else if (ch === "|" && !stack.length) {
      parts.push(raw.slice(start, i).trim());
      start = i + 1;
    }
  }
  if (quote || stack.length) fail(line, "malformed quoted or nested sequence");
  parts.push(raw.slice(start).trim());
  if (parts.length < 2 || parts.some((part) => !part))
    fail(line, "sequence requires a message followed by typed media after |");
  return parts;
}
function parseSendKeyboard(value: string, line: number): unknown {
  if (!value.startsWith("[") || !value.endsWith("]")) return undefined;
  const inside = value.slice(1, -1).trim();
  if (!inside) return undefined;
  const entries = splitValues(inside, line);
  if (!entries.every((entry) => findUnquoted(entry, ":") > 0)) return undefined;
  const buttons = entries.map((entry) => {
    const colon = findUnquoted(entry, ":");
    const label = parseValue(entry.slice(0, colon).trim(), line);
    const data = parseValue(entry.slice(colon + 1).trim(), line);
    if (typeof label !== "string" || typeof data !== "string")
      fail(line, "keyboard label and callback must be strings");
    return { text: label, callback_data: data };
  });
  return { inline_keyboard: [buttons] };
}
function parseApiRoute(
  pattern: string,
  raw: string,
  line: number,
): ShortestAction | undefined {
  if (!pattern.startsWith("/")) return;
  const route = pattern.slice(1);
  if (route === "forward" || route === "copy") {
    if (!raw.trim())
      return {
        kind: "api",
        call: {
          method: route === "forward" ? "forwardMessage" : "copyMessage",
          params: { from_chat_id: "{chat_id}", message_id: "{message_id}" },
        },
      };
  }
  const method = activeRoutes.get(route);
  if (!method) fail(line, `unknown API route /${route}`);
  let args = raw.trim() ? splitValues(raw, line) : [];
  if (route === "send" && args.length) {
    const first = args.shift()!;
    if (!first.startsWith('"'))
      fail(line, "/send requires a quoted first message text");
    const text = decodeString(first, line);
    const modifiers: Record<string, unknown> = {};
    let keyboard: unknown;
    let pin = false;
    for (const arg of args) {
      const keyboardValue = parseSendKeyboard(arg, line);
      if (keyboardValue !== undefined) {
        if (keyboard !== undefined) fail(line, "duplicate inline keyboard");
        keyboard = keyboardValue;
        continue;
      }
      if (arg.toLowerCase() === "pin") {
        if (pin) fail(line, "duplicate pin modifier");
        pin = true;
        continue;
      }
      const value = parseValue(arg, line);
      const modifier = scalarModifier(
        activeMethods.find((item) => item.name === method)!,
        value,
      );
      if (modifier) {
        if (modifiers[modifier[0]] !== undefined)
          fail(line, `duplicate modifier ${modifier[0]}`);
        modifiers[modifier[0]] = modifier[1];
      } else if (typeof value === "object" && value && !Array.isArray(value)) {
        if (modifiers.reply_markup !== undefined)
          fail(line, "duplicate reply markup");
        modifiers.reply_markup = value;
      } else if (Array.isArray(value)) {
        if (modifiers.entities !== undefined) fail(line, "duplicate entities");
        modifiers.entities = value;
      } else {
        fail(line, `unknown /send modifier: ${arg}`);
      }
    }
    const params = {
      text,
      ...modifiers,
      ...(keyboard === undefined ? {} : { reply_markup: keyboard }),
    };
    return pin
      ? {
          kind: "sequence",
          actions: [
            { method: "sendMessage", params },
            {
              method: "pinChatMessage",
              params: {
                message_id: "{last_message_id}",
                ...(modifiers.disable_notification === undefined
                  ? {}
                  : { disable_notification: modifiers.disable_notification }),
              },
            },
          ],
        }
      : { kind: "api", call: { method: "sendMessage", params } };
  }
  if (route === "album" && args.length === 1 && args[0]!.startsWith("[")) {
    const media = parseMediaGroup(args[0]!, line);
    return {
      kind: "api",
      call: { method: "sendMediaGroup", params: { media } },
    };
  }
  if (route === "edit" && args.length > 1) {
    const [text, a, b] = args;
    if (b === undefined) {
      const second = parseValue(a!, line);
      if (
        typeof second === "string" &&
        !/^-?\d+$/.test(second) &&
        !second.startsWith("@")
      )
        return {
          kind: "api",
          call: {
            method: "editMessageText",
            params: {
              text: parseValue(text!, line),
              inline_message_id: second,
            },
          },
        };
    }
  }
  return { kind: "api", call: actionCall(method, args, line) };
}
function parseTarget(
  pattern: string,
  raw: string,
  line: number,
): ShortestAction {
  const action = raw.trim();
  if (splitSequenceCandidate(action)) {
    const pieces = splitSequence(action, line);
    const firstArgs = splitValues(pieces[0]!, line);
    const first = actionCall("sendMessage", firstArgs, line);
    const actions = [first];
    for (const piece of pieces.slice(1)) {
      const values = splitValues(piece, line);
      const lead = values.shift();
      const [type, media] = (lead ?? "").split(/:(.*)/s, 2);
      const method = (
        {
          photo: "sendPhoto",
          video: "sendVideo",
          audio: "sendAudio",
          document: "sendDocument",
        } as Record<string, string>
      )[type ?? ""];
      if (!method || !media)
        fail(line, "sequence media must use photo|video|audio|document:media");
      const mediaMethod = activeMethods.find((item) => item.name === method)!;
      const mediaKey = mediaMethod.parameters.find((p) =>
        ["photo", "video", "audio", "document"].includes(p.name),
      )!.name;
      const params: Record<string, unknown> = {
        [mediaKey]: parseValue(media, line),
      };
      if (values.length) params.caption = parseValue(values.shift()!, line);
      if (values.length) fail(line, "too many typed media arguments");
      validateParams(mediaMethod, params, line);
      actions.push({ method, params });
    }
    return { kind: "sequence", actions };
  }
  if (pattern.startsWith("event:"))
    fail(
      line,
      "event: prefixes are not source syntax; use the event name directly",
    );
  if (pattern === "callback_query" || pattern.startsWith("callback_query:")) {
    if (!action.startsWith('"'))
      fail(
        line,
        "callback_query response requires quoted text and optional alert",
      );
    const values = splitValues(action, line);
    const text = decodeString(values.shift()!, line);
    const alert = values.length === 1 && values[0]!.toLowerCase() === "alert";
    if (values.length && !alert)
      fail(line, "callback_query accepts only the alert modifier");
    return {
      kind: "api",
      call: {
        method: "answerCallbackQuery",
        params: {
          callback_query_id: "{callback_query_id}",
          text,
          ...(alert ? { show_alert: true } : {}),
        },
      },
    };
  }
  if (pattern === "inline_query" || pattern.startsWith("inline_query:")) {
    const results = jsonLike(action, line);
    if (!Array.isArray(results) || results.length > 50)
      fail(
        line,
        "inline_query requires a JSON result array with at most 50 items",
      );
    return {
      kind: "api",
      call: {
        method: "answerInlineQuery",
        params: { inline_query_id: "{inline_query_id}", results },
      },
    };
  }
  if (pattern.startsWith("/") && activeRoutes.has(pattern.slice(1))) {
    const api = parseApiRoute(pattern, action, line);
    if (api) return api;
  }
  if (pattern === "/reply" && action.startsWith('"')) {
    const values = splitValues(action, line);
    const text = decodeString(values.shift()!, line);
    let pin = false;
    const modifiers: Record<string, unknown> = {};
    for (const item of values) {
      if (item.toLowerCase() === "pin") {
        if (pin) fail(line, "duplicate pin modifier");
        pin = true;
        continue;
      }
      const modifier = scalarModifier(
        activeMethods.find((method) => method.name === "sendMessage")!,
        parseValue(item, line),
      );
      if (!modifier) fail(line, `unknown reply modifier: ${item}`);
      if (modifiers[modifier[0]] !== undefined)
        fail(line, `duplicate modifier ${modifier[0]}`);
      modifiers[modifier[0]] = modifier[1];
    }
    const params = {
      text,
      ...modifiers,
      reply_parameters: { message_id: "{message_id}" },
    };
    return pin
      ? {
          kind: "sequence",
          actions: [
            { method: "sendMessage", params },
            {
              method: "pinChatMessage",
              params: {
                message_id: "{last_message_id}",
                ...(modifiers.disable_notification === undefined
                  ? {}
                  : { disable_notification: modifiers.disable_notification }),
              },
            },
          ],
        }
      : { kind: "api", call: { method: "sendMessage", params } };
  }
  if (action.startsWith('"')) {
    const values = splitValues(action, line);
    const text = decodeString(values.shift()!, line);
    let pin = false;
    let keyboard: unknown;
    const modifiers: Record<string, unknown> = {};
    for (const item of values) {
      const key = parseSendKeyboard(item, line);
      if (key !== undefined) {
        if (keyboard !== undefined) fail(line, "duplicate inline keyboard");
        keyboard = key;
        continue;
      }
      if (item.toLowerCase() === "pin") {
        if (pin) fail(line, "duplicate pin modifier");
        pin = true;
        continue;
      }
      const modifier = scalarModifier(
        activeMethods.find((method) => method.name === "sendMessage")!,
        parseValue(item, line),
      );
      if (!modifier) fail(line, `unknown reply modifier: ${item}`);
      if (modifiers[modifier[0]] !== undefined)
        fail(line, `duplicate modifier ${modifier[0]}`);
      modifiers[modifier[0]] = modifier[1];
    }
    return {
      kind: "reply",
      text,
      modifiers: {
        ...modifiers,
        ...(keyboard === undefined ? {} : { reply_markup: keyboard }),
      },
      pin,
    };
  }
  const api = parseApiRoute(pattern, action, line);
  if (api) return api;
  fail(line, "expected a quoted reply or method-free API route");
}
function splitSequenceCandidate(raw: string): boolean {
  let quote = false;
  let escaped = false;
  const stack: string[] = [];
  for (const ch of raw) {
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote) {
      if (ch === "\\") escaped = true;
      else if (ch === '"') quote = false;
      continue;
    }
    if (ch === '"') quote = true;
    else if (["[", "{", "("].includes(ch)) stack.push(ch);
    else if (["]", "}", ")"].includes(ch)) stack.pop();
    else if (ch === "|" && !stack.length) return true;
  }
  return false;
}

export function parseShortestSyntax(
  source: string,
  methods: readonly ApiMethod[] = currentApiMethods(),
): ShortestProgram {
  activeMethods = methods;
  activeRoutes = buildRouteCatalog(methods);
  API_ROUTE_CATALOG = activeRoutes;
  const routes: ShortestRoute[] = [];
  const diagnostics: ShortestDiagnostic[] = [];
  let cursor = 0;
  while (cursor < source.length) {
    while (cursor < source.length && /\s/.test(source[cursor]!)) cursor++;
    if (cursor >= source.length) break;
    const line = lineAt(source, cursor);
    if (source.startsWith("//", cursor)) {
      const newline = source.indexOf("\n", cursor);
      cursor = newline < 0 ? source.length : newline + 1;
      continue;
    }
    if (source[cursor] === "#") {
      const newline = source.indexOf("\n", cursor);
      cursor = newline < 0 ? source.length : newline + 1;
      continue;
    }
    if (source[cursor] === "@") {
      diagnostics.push({
        line,
        message:
          "native language blocks are not supported; use a TypeScript entrypoint instead",
      });
      const newline = source.indexOf("\n", cursor);
      cursor = newline < 0 ? source.length : newline + 1;
      continue;
    }
    const end = topLevelEnd(source, cursor);
    if (end < 0) {
      diagnostics.push({
        line,
        message: "unbalanced or unterminated quoted API statement",
      });
      break;
    }
    const statement = source.slice(cursor, end).trim();
    cursor = end + 1;
    if (!statement) continue;
    try {
      const split = statement.search(/\s/);
      const pattern = split < 0 ? statement : statement.slice(0, split);
      const target = split < 0 ? "" : statement.slice(split).trim();
      if (!pattern || /\s/.test(pattern))
        fail(line, "route pattern must be one token");
      if (pattern.startsWith("event:"))
        fail(
          line,
          "event: prefixes are not source syntax; use the event name directly",
        );
      if (pattern.includes(":") && !EVENTS.has(pattern.split(":", 1)[0]!))
        fail(line, `unknown event payload route: ${pattern}`);
      if (routes.some((route) => route.pattern === pattern))
        fail(line, `duplicate route: ${pattern}`);
      const action = parseTarget(pattern, target, line);
      routes.push({ pattern, line, action });
    } catch (error) {
      if (error instanceof ShortestSyntaxError)
        diagnostics.push(...error.diagnostics);
      else diagnostics.push({ line, message: String(error) });
    }
  }
  if (diagnostics.length) throw new ShortestSyntaxError(diagnostics);
  return { routes };
}

export function looksLikeShortestSyntax(source: string): boolean {
  const first = source
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line && !line.startsWith("//") && !line.startsWith("#"));
  const routeStart =
    /^(?:\/|@|(?:message|edited_message|channel_post|edited_channel_post|business_message|edited_business_message|callback_query|inline_query|chosen_inline_result|shipping_query|pre_checkout_query|my_chat_member|chat_member|chat_join_request|poll|poll_answer|message_reaction|message_reaction_count|chat_boost|removed_chat_boost|business_connection|purchased_paid_media|deleted_business_messages|guest_message|widget_query|shared_widget_query|managed_bot|subscription|stopped_message_generation|text)\b)/;
  if (
    !first ||
    /^(?:import|export|const|let|var|class|function|async|interface|type|declare)\b/.test(
      first,
    )
  )
    return false;
  return (
    routeStart.test(first) ||
    /^\S+\s+"/.test(first) ||
    /^\S+\s+(?:go|lua|rs|rb|py|cpp|js|ts):\S+$/.test(first)
  );
}

export type ShortestRunOptions = {
  config?: RuntimeConfig;
  /** A validated in-memory upstream method catalog. */
  methods?: readonly ApiMethod[];
  schema?: ApiSchema;
  /** Optional TypeScript-native policy/middleware stage for DSL routes. */
  middleware?: UpdateMiddleware;
};
export function createShortestBot(
  source: string,
  options: ShortestRunOptions = {},
): NativeBot {
  const methods =
    options.methods ??
    (options.schema ? schemaMethods(options.schema) : currentApiMethods());
  const program = parseShortestSyntax(source, methods);
  const config = options.config ?? configFromEnv();
  const bot = new NativeBot({ config, middleware: options.middleware });
  for (const route of program.routes) {
    bot.route(route.pattern, async (ctx) => {
      const update = ctx.update;
      if (route.action.kind === "reply") {
        const params = expandApiPlaceholders(
          {
            chat_id: chatId(update),
            text: route.action.text,
            ...route.action.modifiers,
          },
          update,
        );
        const result = await ctx.api.call("sendMessage", params);
        if (route.action.pin)
          await ctx.api.call("pinChatMessage", {
            chat_id: chatId(update),
            message_id: resultMessageId(result),
            ...(route.action.modifiers.disable_notification === undefined
              ? {}
              : {
                  disable_notification:
                    route.action.modifiers.disable_notification,
                }),
          });
      } else if (route.action.kind === "api") {
        await executeApi(route.action.call, update, ctx.api, config, methods);
      } else {
        let last: unknown;
        for (const action of route.action.actions) {
          const params =
            action.params.message_id === "{last_message_id}"
              ? { ...action.params, message_id: resultMessageId(last) }
              : action.params;
          last = await executeApi(
            { ...action, params },
            update,
            ctx.api,
            config,
            methods,
          );
        }
      }
    });
  }
  // The Go source runner acknowledges callback queries even when no source
  // route matched, so an inline keyboard never remains in a pending state.
  bot.route("callback_query", (ctx) => ctx.answerCallbackQuery());
  return bot;
}
function resultMessageId(result: unknown): unknown {
  if (result && typeof result === "object" && "message_id" in result)
    return (result as { message_id: unknown }).message_id;
  throw new Error("API response did not include message_id for pin operation");
}
function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined;
}
function chatId(update: TelegramUpdate): unknown {
  const message =
    record(update.message) ??
    (record(update.callback_query)
      ? record(record(update.callback_query)?.message)
      : undefined) ??
    record(update.inline_query);
  const chat = record(message?.chat);
  if (chat?.id !== undefined) return chat.id;
  const sender =
    record(record(update.callback_query)?.from) ??
    record(record(update.message)?.from);
  if (sender?.id !== undefined) return sender.id;
  return undefined;
}
async function executeApi(
  call: ShortestApiCall,
  update: TelegramUpdate,
  api: {
    call<T = unknown>(
      method: string,
      params?: Record<string, unknown>,
    ): Promise<T>;
    callForm?<T = unknown>(
      method: string,
      params?: Record<string, unknown>,
    ): Promise<T>;
  },
  config: RuntimeConfig,
  methods: readonly ApiMethod[] = currentApiMethods(),
): Promise<unknown> {
  const method = methods.find((item) => item.name === call.method);
  const params: Record<string, unknown> = { ...call.params };
  if (
    method?.parameters.some((p) => p.name === "chat_id") &&
    params.chat_id === undefined
  )
    params.chat_id = chatId(update);
  const hydrated = expandApiPlaceholders(params, update) as Record<
    string,
    unknown
  >;
  if (method)
    for (const parameter of method.parameters) {
      const value = hydrated[parameter.name];
      if (
        parameter.types.includes("Integer") &&
        typeof value === "string" &&
        /^-?\d+$/.test(value)
      )
        hydrated[parameter.name] = Number(value);
    }
  const replyParameters = record(hydrated.reply_parameters);
  if (
    typeof replyParameters?.message_id === "string" &&
    /^-?\d+$/.test(replyParameters.message_id)
  )
    replyParameters.message_id = Number(replyParameters.message_id);
  const uploadFields = new Set([
    "photo",
    "document",
    "video",
    "audio",
    "animation",
    "voice",
    "sticker",
  ]);
  for (const [key, value] of Object.entries(hydrated)) {
    const validateLocalUpload = async (candidate: unknown) => {
      const path = fileReferencePath(candidate);
      if (path === undefined || !isLocalFileReference(candidate)) return;
      if (!config.fileRoot)
        throw new Error(
          `local upload ${path} requires a configured LL_TS_FILE_ROOT`,
        );
      await assertSafeUpload(config.fileRoot, path);
    };
    if (uploadFields.has(key)) await validateLocalUpload(value);
    if (Array.isArray(value) && key === "media")
      for (const item of value) {
        const media = record(item)?.media;
        await validateLocalUpload(media);
      }
  }
  if (containsLocalFileReference(hydrated)) {
    if (!api.callForm)
      throw new Error(
        "local file references require an API client with callForm()",
      );
    return api.callForm(call.method, hydrated);
  }
  return api.call(call.method, unwrapFileReferences(hydrated));
}
export function shortestSchemaMethodCount(): number {
  return currentApiMethods().length;
}
export function shortestRouteCount(): number {
  return activeRoutes.size;
}
