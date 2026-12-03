import { isIP } from "node:net";

const dice = new Set(["🎲", "🎯", "🏀", "⚽", "🎰", "🏈"]);
const actions = new Set([
  "typing",
  "upload_photo",
  "record_video",
  "upload_video",
  "record_voice",
  "upload_voice",
  "upload_document",
  "choose_sticker",
  "find_location",
  "record_video_note",
  "upload_video_note",
]);
const count = (value: string) => Array.from(value).length;

function text(
  p: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
): void {
  const v = p[key];
  if (
    v !== undefined &&
    v !== null &&
    (typeof v !== "string" || count(v) < min || count(v) > max)
  )
    throw new Error(
      `Telegram parameter ${key} must contain ${min}..${max} characters`,
    );
}
function integer(
  p: Record<string, unknown>,
  key: string,
  min: number,
  max?: number,
): void {
  const v = p[key];
  if (v === undefined || v === null) return;
  if (
    !Number.isInteger(Number(v)) ||
    Number(v) < min ||
    (max !== undefined && Number(v) > max)
  )
    throw new Error(
      `Telegram parameter ${key} must be an integer in ${min}..${max ?? "∞"}`,
    );
}
function number(
  p: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
): void {
  const v = p[key];
  if (v === undefined || v === null) return;
  if (
    (typeof v !== "number" && typeof v !== "string") ||
    !Number.isFinite(Number(v)) ||
    Number(v) < min ||
    Number(v) > max
  )
    throw new Error(
      `Telegram parameter ${key} must be a number in ${min}..${max}`,
    );
}
function array(
  p: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
): unknown[] | undefined {
  const value = p[key];
  if (value === undefined || value === null) return;
  let items: unknown;
  try {
    items = typeof value === "string" ? JSON.parse(value) : value;
  } catch {
    throw new Error(`Telegram parameter ${key} must be a JSON array`);
  }
  if (!Array.isArray(items) || items.length < min || items.length > max)
    throw new Error(
      `Telegram parameter ${key} must contain ${min}..${max} items`,
    );
  return items;
}
function target(p: Record<string, unknown>): void {
  const inline =
    p.inline_message_id !== undefined &&
    p.inline_message_id !== null &&
    p.inline_message_id !== "";
  const chat =
    p.chat_id !== undefined && p.chat_id !== null && p.chat_id !== "";
  const message =
    p.message_id !== undefined && p.message_id !== null && p.message_id !== "";
  if ((inline && (chat || message)) || (!inline && (!chat || !message)))
    throw new Error(
      "Telegram method requires either inline_message_id or chat_id with message_id",
    );
}

/** Enforce documented deterministic constraints before the transport performs network I/O. */
export function validateSemantics(
  method: string,
  p: Record<string, unknown>,
): void {
  switch (method) {
    case "getUpdates":
      integer(p, "limit", 1, 100);
      integer(p, "timeout", 0);
      break;
    case "setWebhook": {
      integer(p, "max_connections", 1, 100);
      if (p.url) {
        try {
          const u = new URL(String(p.url));
          if (u.protocol !== "https:" || !u.hostname) throw 0;
        } catch {
          throw new Error("Telegram setWebhook url must be a valid HTTPS URL");
        }
      }
      if (
        p.ip_address &&
        (typeof p.ip_address !== "string" || isIP(p.ip_address) === 0)
      )
        throw new Error(
          "Telegram setWebhook ip_address must be a valid IP address",
        );
      text(p, "secret_token", 1, 256);
      if (
        typeof p.secret_token === "string" &&
        !/^[A-Za-z0-9_-]+$/.test(p.secret_token)
      )
        throw new Error(
          "Telegram setWebhook secret_token contains an unsupported character",
        );
      break;
    }
    case "sendMessage":
    case "editMessageText":
      text(p, "text", 1, 4096);
      if (method === "editMessageText") target(p);
      break;
    case "sendPhoto":
    case "sendAudio":
    case "sendDocument":
    case "sendVideo":
    case "sendAnimation":
    case "sendVoice":
      text(p, "caption", 0, 1024);
      break;
    case "editMessageCaption":
      text(p, "caption", 0, 1024);
      target(p);
      break;
    case "editMessageReplyMarkup":
      target(p);
      break;
    case "answerCallbackQuery":
      text(p, "text", 0, 200);
      integer(p, "cache_time", 0);
      break;
    case "sendMediaGroup": {
      const items = array(p, "media", 2, 10);
      if (items) {
        const types = items.map((x) => (x as { type?: unknown })?.type);
        if (types.some((x) => typeof x !== "string"))
          throw new Error("Telegram media group item type is required");
        const first = types[0];
        if (
          first === "audio" || first === "document"
            ? types.some((x) => x !== first)
            : types.some((x) => x !== "photo" && x !== "video")
        )
          throw new Error(
            "Telegram media group contains incompatible media types",
          );
      }
      break;
    }
    case "answerInlineQuery":
      array(p, "results", 0, 50);
      text(p, "next_offset", 0, 64);
      break;
    case "sendPoll":
      text(p, "question", 1, 300);
      {
        const options = array(p, "options", 2, 10);
        if (options && options.some((x) => typeof x !== "string" || !x.trim()))
          throw new Error("Telegram poll options must be non-empty strings");
        text(p, "explanation", 0, 200);
        integer(p, "open_period", 5, 600);
        break;
      }
    case "sendDice":
      if (p.emoji !== undefined && !dice.has(String(p.emoji)))
        throw new Error(
          "Telegram sendDice emoji must be one of 🎲, 🎯, 🏀, ⚽, 🎰, or 🏈",
        );
      break;
    case "sendChatAction":
      if (p.action !== undefined && !actions.has(String(p.action)))
        throw new Error(
          `Telegram sendChatAction action ${String(p.action)} is not supported`,
        );
      break;
    case "sendVideoNote":
      integer(p, "length", 1, 640);
      break;
    case "setMyName":
      text(p, "name", 0, 64);
      break;
    case "setMyDescription":
      text(p, "description", 0, 512);
      break;
    case "setMyShortDescription":
      text(p, "short_description", 0, 120);
      break;
    case "setChatTitle":
      text(p, "title", 1, 128);
      break;
    case "setChatDescription":
      text(p, "description", 0, 255);
      break;
    case "sendLocation":
    case "editMessageLiveLocation":
      number(p, "latitude", -90, 90);
      number(p, "longitude", -180, 180);
      number(p, "horizontal_accuracy", 0, 1500);
      integer(p, "live_period", 60, 86400);
      break;
    case "setMyCommands": {
      const commands = array(p, "commands", 1, 100);
      if (commands)
        for (const raw of commands) {
          const c = raw as { command?: unknown; description?: unknown };
          if (
            typeof c?.command !== "string" ||
            count(c.command) < 1 ||
            count(c.command) > 32
          )
            throw new Error("Telegram command must contain 1..32 characters");
          if (
            typeof c.description !== "string" ||
            count(c.description) < 1 ||
            count(c.description) > 256
          )
            throw new Error(
              "Telegram command description must contain 1..256 characters",
            );
        }
      break;
    }
    case "answerPreCheckoutQuery":
    case "answerShippingQuery":
      if (
        String(p.ok).toLowerCase() === "false" &&
        (typeof p.error_message !== "string" || !p.error_message.trim())
      )
        throw new Error(
          `Telegram ${method} requires error_message when ok is false`,
        );
      break;
  }
}
