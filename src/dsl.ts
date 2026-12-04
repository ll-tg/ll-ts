import type {
  BotContext,
  BotHandler,
  ExternalStore,
  RuntimeConfig,
  TelegramApi,
  TelegramUpdate,
  UpdateMiddleware,
} from "./types.js";
import { currentApiMethods } from "./schema.js";
import { configFromEnv } from "./config.js";
import { BotRuntime, type LifecycleHooks } from "./runtime.js";
import type { ScheduledTask } from "./scheduler.js";
import type { RuntimeCoordination } from "./coordination.js";
import {
  canonicalMethodAlias,
  expandApiPlaceholders,
  inferModifiers,
  inlineKeyboard,
  mediaGroup,
  mediaParams,
  pollParams,
  runActions,
  type Action,
  type InlineButton,
  type MediaGroupItem,
} from "./helpers.js";

type RouteHandler = (
  ctx: NativeBotContext,
  update: TelegramUpdate,
) => Promise<unknown> | unknown;
type Matcher =
  string | RegExp | ((value: string, update: TelegramUpdate) => boolean);
export type UpdateEvent = string;

export interface NativeBotContext extends BotContext {
  readonly update: TelegramUpdate;
  readonly send: (text: string, extra?: MessageOptions) => Promise<unknown>;
  readonly reply: (text: string, extra?: MessageOptions) => Promise<unknown>;
  readonly send_message: (
    text: string,
    extra?: MessageOptions,
  ) => Promise<unknown>;
  readonly sendMessage: (
    text: string,
    extra?: MessageOptions,
  ) => Promise<unknown>;
  readonly answer_callback_query: (
    params?: Record<string, unknown>,
  ) => Promise<unknown>;
  readonly answerCallbackQuery: (
    params?: Record<string, unknown>,
  ) => Promise<unknown>;
  readonly sendPhoto: (
    media: string,
    caption?: string,
    extra?: Record<string, unknown>,
  ) => Promise<unknown>;
  readonly sendDocument: (
    media: string,
    caption?: string,
    extra?: Record<string, unknown>,
  ) => Promise<unknown>;
  readonly sendLocation: (
    latitude: number,
    longitude: number,
    extra?: Record<string, unknown>,
  ) => Promise<unknown>;
  readonly sendPoll: (
    question: string,
    options: readonly string[],
    extra?: Record<string, unknown>,
  ) => Promise<unknown>;
  readonly sendMediaGroup: (
    items: readonly MediaGroupItem[],
    extra?: Record<string, unknown>,
  ) => Promise<unknown>;
  readonly sendAlbum: (
    items: readonly MediaGroupItem[],
    extra?: Record<string, unknown>,
  ) => Promise<unknown>;
  readonly answerInlineQuery: (
    results: readonly unknown[],
    extra?: Record<string, unknown>,
  ) => Promise<unknown>;
  readonly keyboard: typeof inlineKeyboard;
  readonly actions: (items: readonly Action[]) => Promise<unknown[]>;
  readonly call: (method: string, ...args: unknown[]) => Promise<unknown>;
  readonly forward: () => Promise<unknown>;
  readonly copy: () => Promise<unknown>;
  readonly editMessageText: (
    text: string,
    chatId?: number | string,
    messageId?: number,
  ) => Promise<unknown>;
}

export interface NativeBotOptions {
  config?: RuntimeConfig;
  hooks?: LifecycleHooks;
  /** Per-update policy/middleware stage applied before route dispatch. */
  middleware?: UpdateMiddleware;
  /** Optional cluster membership, polling lease, and shared-inbox integration. */
  coordination?: RuntimeCoordination;
  /** Optional application store made available as `ctx.store`. */
  store?: ExternalStore;
  /** Close an injected store once after the runtime has drained on stop. */
  closeStoreOnStop?: boolean;
}
export type MessageOptions =
  | Record<string, unknown>
  | readonly string[]
  | readonly (InlineButton | readonly [string, string])[];
type Route = {
  kind: "command" | "text" | "event" | "any";
  matcher?: Matcher;
  exactCommand?: boolean;
  event?: UpdateEvent;
  payload?: string;
  handler: RouteHandler;
};

/** A concise, executable TypeScript-native bot API. The explicit BotRuntime API remains supported. */
export class NativeBot {
  private readonly routes: Route[] = [];
  private readonly scheduledTasks: ScheduledTask[] = [];
  private runtime?: BotRuntime;
  private readonly options: NativeBotOptions;
  constructor(options: NativeBotOptions = {}) {
    this.options = options;
  }

  /** Register the shortest route form: route("/start", ctx => ctx.send("Hello")). */
  route(pattern: string, handler: RouteHandler): this {
    if (typeof pattern !== "string" || !pattern.trim())
      throw new Error("route pattern must be a non-empty string");
    if (pattern.startsWith("/")) {
      this.routes.push({
        kind: "command",
        matcher: pattern,
        exactCommand: true,
        handler,
      });
      return this;
    }
    const split = pattern.indexOf(":");
    if (split > 0 && isUpdateEvent(pattern.slice(0, split))) {
      if (split === pattern.length - 1)
        throw new Error("event route payload must be non-empty");
      this.routes.push({
        kind: "event",
        event: pattern.slice(0, split),
        payload: pattern.slice(split + 1),
        handler,
      });
      return this;
    }
    if (isUpdateEvent(pattern)) return this.on(pattern, handler);
    if (pattern === "text") {
      this.routes.push({ kind: "text", handler });
      return this;
    }
    return this.text(pattern, handler);
  }

  /** Register a catch-all handler. Used by canonical single-block DSL bots. */
  routeAny(handler: RouteHandler): this {
    this.routes.push({ kind: "any", handler });
    return this;
  }

  command(name: string, handler: RouteHandler): this {
    return this.addCommand(name, handler);
  }
  onCommand(name: string, handler: RouteHandler): this {
    return this.addCommand(name, handler);
  }
  on_command(name: string, handler: RouteHandler): this {
    return this.addCommand(name, handler);
  }
  private addCommand(name: string, handler: RouteHandler): this {
    this.routes.push({
      kind: "command",
      matcher: name.replace(/^\//, "").split("@")[0],
      handler,
    });
    return this;
  }

  text(matcher: Matcher, handler: RouteHandler): this {
    this.routes.push({ kind: "text", matcher, handler });
    return this;
  }
  onText(matcher: Matcher, handler: RouteHandler): this {
    return this.text(matcher, handler);
  }
  on_text(matcher: Matcher, handler: RouteHandler): this {
    return this.text(matcher, handler);
  }

  on(event: UpdateEvent, handler: RouteHandler): this {
    if (!isUpdateEvent(event))
      throw new Error(`unsupported Telegram update event: ${event}`);
    this.routes.push({ kind: "event", event, handler });
    return this;
  }
  onEvent(event: UpdateEvent, handler: RouteHandler): this {
    return this.on(event, handler);
  }
  event(event: UpdateEvent, handler: RouteHandler): this {
    return this.on(event, handler);
  }
  on_callback_query(handler: RouteHandler): this {
    return this.on("callback_query", handler);
  }
  on_inline_query(handler: RouteHandler): this {
    return this.on("inline_query", handler);
  }
  callbackQuery(handler: RouteHandler): this {
    return this.on("callback_query", handler);
  }
  inlineQuery(handler: RouteHandler): this {
    return this.on("inline_query", handler);
  }

  handler(): BotHandler {
    return async (update, baseContext) => {
      for (const route of this.routes) {
        if (!matches(route, update)) continue;
        await route.handler(makeContext(update, baseContext), update);
        return;
      }
    };
  }

  /** Register a process-local periodic callback before start(). */
  every(everyMs: number, run: ScheduledTask["run"]): this {
    if (this.runtime)
      throw new Error("scheduled tasks must be registered before bot start");
    this.scheduledTasks.push({ everyMs, run });
    return this;
  }

  async start(config = this.options.config ?? configFromEnv()): Promise<void> {
    if (this.runtime) return;
    this.runtime = new BotRuntime(
      config,
      this.handler(),
      this.options.hooks,
      this.options.middleware,
      this.options.coordination,
      this.options.store,
      this.options.closeStoreOnStop,
    );
    for (const task of this.scheduledTasks) this.runtime.schedule(task);
    await this.runtime.start();
  }
  async stop(): Promise<void> {
    await this.runtime?.stop();
    this.runtime = undefined;
  }
  async reload(): Promise<void> {
    await this.options.hooks?.onReload?.();
  }
  get running(): boolean {
    return Boolean(this.runtime);
  }
  get address() {
    return this.runtime?.address ?? null;
  }
}

export function createBot(options: NativeBotOptions = {}): NativeBot {
  return new NativeBot(options);
}
export const defineBot = createBot;

function matches(route: Route, update: TelegramUpdate): boolean {
  if (route.kind === "any") return true;
  if (route.kind === "event") {
    if (route.event === undefined || !(route.event in update)) return false;
    if (route.payload === undefined) return true;
    const object = update[route.event] as Record<string, unknown> | undefined;
    if (!object) return false;
    const payload = eventPayload(route.event, object);
    return payload !== undefined && String(payload) === route.payload;
  }
  const message = update.message as { text?: unknown } | undefined;
  const value = typeof message?.text === "string" ? message.text : undefined;
  if (value === undefined) return false;
  if (route.kind === "command") {
    if (route.exactCommand) return value === route.matcher;
    const command = value
      .trim()
      .split(/\s+/, 1)[0]
      .replace(/^\//, "")
      .split("@")[0];
    return command === route.matcher;
  }
  if (value.startsWith("/")) return false;
  if (route.matcher === undefined) return true;
  return matchValue(route.matcher!, value, update);
}

function eventPayload(event: string, object: Record<string, unknown>): unknown {
  const fields =
    event === "callback_query"
      ? ["data"]
      : event === "inline_query"
        ? ["query"]
        : event === "pre_checkout_query"
          ? ["invoice_payload"]
          : [
              "text",
              "caption",
              "data",
              "query",
              "invoice_payload",
              "poll_id",
              "user_id",
              "chat_id",
              "message_id",
              "id",
            ];
  for (const field of fields) {
    const value = object[field];
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

function matchValue(
  matcher: Matcher,
  value: string,
  update: TelegramUpdate,
): boolean {
  if (typeof matcher === "string") return matcher === value;
  if (matcher instanceof RegExp) {
    matcher.lastIndex = 0;
    return matcher.test(value);
  }
  return matcher(value, update);
}
function makeContext(
  update: TelegramUpdate,
  base: BotContext,
): NativeBotContext {
  const sendWithOptions = async (
    text: string,
    options: MessageOptions = {},
    replyParameters?: Record<string, unknown>,
  ) => {
    const message = (update.message ??
      (update.callback_query as { message?: unknown } | undefined)?.message) as
      { chat?: { id?: number | string } } | undefined;
    const chatId = message?.chat?.id;
    if (chatId === undefined)
      throw new Error("ctx.reply requires an update with a chat");
    const params: Record<string, unknown> = expandApiPlaceholders(
      {
        ...messageOptions(options),
        chat_id: chatId,
        text,
        ...(replyParameters ? { reply_parameters: replyParameters } : {}),
      },
      update,
    );
    const shouldPin = params.pin === true;
    delete params.pin;
    const result = (await base.api.call("sendMessage", params)) as {
      message_id?: number;
    };
    if (shouldPin && typeof result?.message_id === "number") {
      const pinParams: Record<string, unknown> = {
        chat_id: chatId,
        message_id: result.message_id,
      };
      if (params.disable_notification !== undefined)
        pinParams.disable_notification = params.disable_notification;
      await base.api.call("pinChatMessage", pinParams);
    }
    return result;
  };
  const send = (text: string, options: MessageOptions = {}) =>
    sendWithOptions(text, options);
  const answerCallbackQuery = (params: Record<string, unknown> = {}) => {
    const callbackId = (update.callback_query as { id?: unknown } | undefined)
      ?.id;
    if (typeof callbackId !== "string")
      throw new Error(
        "ctx.answerCallbackQuery requires a callback query update",
      );
    return base.api.call(
      canonicalMethodAlias("answer_callback_query"),
      expandApiPlaceholders(
        { ...params, callback_query_id: callbackId },
        update,
      ),
    );
  };
  const sourceMessage = (update.message ??
    (update.callback_query as { message?: unknown } | undefined)?.message) as
    { chat?: { id?: number | string } } | undefined;
  const chatId = sourceMessage?.chat?.id;
  const requireChat = () => {
    if (chatId === undefined)
      throw new Error("This helper requires an update with a chat");
    return chatId;
  };
  const messageId =
    (update.message as { message_id?: number } | undefined)?.message_id ??
    (update.callback_query as { message?: { message_id?: number } } | undefined)
      ?.message?.message_id;
  const reply = (text: string, options: MessageOptions = {}) =>
    sendWithOptions(
      text,
      options,
      messageId === undefined ? undefined : { message_id: messageId },
    );
  const sendPhoto = (
    media: string,
    caption?: string,
    extra: Record<string, unknown> = {},
  ) =>
    base.api.call(
      "sendPhoto",
      expandApiPlaceholders(
        mediaParams("sendPhoto", requireChat(), media, caption, extra),
        update,
      ),
    );
  const sendDocument = (
    media: string,
    caption?: string,
    extra: Record<string, unknown> = {},
  ) =>
    base.api.call(
      "sendDocument",
      expandApiPlaceholders(
        mediaParams("sendDocument", requireChat(), media, caption, extra),
        update,
      ),
    );
  const sendLocation = (
    latitude: number,
    longitude: number,
    extra: Record<string, unknown> = {},
  ) =>
    base.api.call(
      "sendLocation",
      expandApiPlaceholders(
        { chat_id: requireChat(), latitude, longitude, ...extra },
        update,
      ),
    );
  const sendPoll = (
    question: string,
    options: readonly string[],
    extra: Record<string, unknown> = {},
  ) =>
    base.api.call(
      "sendPoll",
      expandApiPlaceholders(
        pollParams(requireChat(), question, options, extra),
        update,
      ),
    );
  const sendMediaGroup = (
    items: readonly MediaGroupItem[],
    extra: Record<string, unknown> = {},
  ) =>
    base.api.call(
      "sendMediaGroup",
      expandApiPlaceholders(
        { chat_id: requireChat(), ...mediaGroup(items), ...extra },
        update,
      ),
    );
  const answerInlineQuery = (
    results: readonly unknown[],
    extra: Record<string, unknown> = {},
  ) => {
    const inlineQueryId = (update.inline_query as { id?: unknown } | undefined)
      ?.id;
    if (typeof inlineQueryId !== "string")
      throw new Error("ctx.answerInlineQuery requires an inline query update");
    return base.api.call(
      "answerInlineQuery",
      expandApiPlaceholders(
        { ...extra, inline_query_id: inlineQueryId, results },
        update,
      ),
    );
  };
  const forward = () => {
    if (messageId === undefined)
      throw new Error("ctx.forward requires an update with a message_id");
    return base.api.call("forwardMessage", {
      chat_id: requireChat(),
      from_chat_id: requireChat(),
      message_id: messageId,
    });
  };
  const copy = () => {
    if (messageId === undefined)
      throw new Error("ctx.copy requires an update with a message_id");
    return base.api.call("copyMessage", {
      chat_id: requireChat(),
      from_chat_id: requireChat(),
      message_id: messageId,
    });
  };
  const editMessageText = (
    text: string,
    targetChat = requireChat(),
    targetMessage = messageId,
  ) => {
    if (
      typeof targetChat === "number" &&
      typeof targetMessage === "number" &&
      targetChat > 0 &&
      targetMessage > 0 &&
      targetMessage > targetChat
    )
      [targetChat, targetMessage] = [targetMessage, targetChat];
    if (targetMessage === undefined)
      throw new Error(
        "ctx.editMessageText requires an update with a message_id",
      );
    return base.api.call(
      "editMessageText",
      expandApiPlaceholders(
        {
          chat_id: targetChat,
          message_id: targetMessage,
          text,
        },
        update,
      ),
    );
  };
  const call = (method: string, ...args: unknown[]) => {
    const action = method.toLowerCase();
    if (action === "reply")
      return reply(args[0] as string, args[1] as MessageOptions | undefined);
    if (action === "callback_query") {
      const modifiers = typeof args[1] === "string" ? [args[1]] : [];
      const extra =
        args[0] && typeof args[0] === "object"
          ? (args[0] as Record<string, unknown>)
          : {
              ...(typeof args[0] === "string" ? { text: args[0] } : {}),
              ...(modifiers.some((word) => word.toLowerCase() === "alert")
                ? { show_alert: true }
                : {}),
            };
      return answerCallbackQuery(extra);
    }
    if (action === "inline_query")
      return answerInlineQuery(
        (args[0] as readonly unknown[]) ?? [],
        args[1] && typeof args[1] === "object"
          ? (args[1] as Record<string, unknown>)
          : {},
      );

    const normalized = canonicalMethodAlias(method);
    if (normalized === "forwardMessage") return forward();
    if (normalized === "copyMessage") return copy();
    const objectArg =
      args.length === 1 &&
      args[0] !== null &&
      typeof args[0] === "object" &&
      !Array.isArray(args[0]);
    if (objectArg) {
      const params = expandApiPlaceholders(
        args[0] as Record<string, unknown>,
        update,
      );
      if (normalized === "sendMessage" || normalized.startsWith("send"))
        return base.api.call(normalized, {
          ...params,
          chat_id: params.chat_id ?? requireChat(),
        });
      return base.api.call(normalized, params);
    }

    const parameterOrder: Record<string, string[]> = {
      sendMessage: ["text"],
      sendPhoto: ["photo", "caption"],
      sendDocument: ["document", "caption"],
      sendVideo: ["video", "caption"],
      sendAudio: ["audio", "caption"],
      sendLocation: ["latitude", "longitude"],
      sendPoll: ["question", "options"],
      editMessageText: ["text", "chat_id", "message_id"],
      getUpdates: ["offset", "limit", "timeout"],
      setWebhook: ["url"],
      banChatMember: ["user_id"],
      getChatMemberCount: ["chat_id"],
    };
    if (normalized === "sendMessage") {
      const text = args[0];
      if (typeof text !== "string") throw new Error("send requires text");
      const params = {
        ...(args[1] === undefined
          ? {}
          : messageOptions(args[1] as MessageOptions)),
        chat_id: requireChat(),
        text,
      };
      return base.api.call(normalized, expandApiPlaceholders(params, update));
    }
    if (
      ["sendPhoto", "sendDocument", "sendVideo", "sendAudio"].includes(
        normalized,
      )
    ) {
      const media = args[0];
      if (typeof media !== "string")
        throw new Error(`${normalized} requires a media path, URL, or file ID`);
      const extra =
        args[2] && typeof args[2] === "object" && !Array.isArray(args[2])
          ? (args[2] as Record<string, unknown>)
          : {};
      const params = mediaParams(
        normalized as "sendPhoto" | "sendDocument" | "sendVideo" | "sendAudio",
        requireChat(),
        media,
        typeof args[1] === "string" ? args[1] : undefined,
        extra,
      );
      return base.api.call(normalized, expandApiPlaceholders(params, update));
    }
    if (normalized === "sendLocation")
      return sendLocation(args[0] as number, args[1] as number);
    if (normalized === "sendPoll")
      return sendPoll(args[0] as string, args[1] as readonly string[]);
    if (normalized === "sendMediaGroup")
      return sendMediaGroup(args[0] as readonly MediaGroupItem[]);
    if (normalized === "editMessageText")
      if (
        typeof args[1] === "string" &&
        !args[1].startsWith("@") &&
        args[2] === undefined
      )
        return base.api.call(
          "editMessageText",
          expandApiPlaceholders(
            {
              inline_message_id: args[1],
              text: args[0],
            },
            update,
          ),
        );
      else
        return editMessageText(
          args[0] as string,
          args[1] as number | string | undefined,
          args[2] as number | undefined,
        );
    if (normalized === "answerCallbackQuery") {
      const params =
        args[0] && typeof args[0] === "object"
          ? (args[0] as Record<string, unknown>)
          : {
              ...(typeof args[0] === "string" ? { text: args[0] } : {}),
              ...(String(args[1] ?? "").toLowerCase() === "alert"
                ? { show_alert: true }
                : {}),
            };
      return answerCallbackQuery(params);
    }
    if (normalized === "answerInlineQuery")
      return answerInlineQuery(
        args[0] as readonly unknown[],
        args[1] && typeof args[1] === "object"
          ? (args[1] as Record<string, unknown>)
          : {},
      );
    const keys =
      parameterOrder[normalized] ??
      currentApiMethods()
        .find((item) => item.name === normalized)
        ?.parameters.map((parameter) => parameter.name);
    if (!keys && args.length)
      throw new Error(
        `No positional profile for ${method}; pass a parameter object`,
      );
    if (keys && args.length > keys.length)
      throw new Error(`Too many positional arguments for ${normalized}`);
    const params = Object.fromEntries(
      args.map((value, index) => [keys?.[index], value]),
    );
    if (normalized === "banChatMember") params.chat_id = requireChat();
    if (normalized === "getChatMemberCount" && args.length === 0)
      params.chat_id = requireChat();
    return base.api.call(normalized, expandApiPlaceholders(params, update));
  };
  return {
    ...base,
    update,
    send,
    reply,
    send_message: send,
    sendMessage: send,
    answer_callback_query: answerCallbackQuery,
    answerCallbackQuery,
    sendPhoto,
    sendDocument,
    sendLocation,
    sendPoll,
    sendMediaGroup,
    keyboard: inlineKeyboard,
    sendAlbum: sendMediaGroup,
    answerInlineQuery,
    actions: (items) =>
      (() => {
        const actions = items.map((item) => ({
          ...item,
          method: canonicalMethodAlias(item.method),
          params: expandApiPlaceholders(item.params, update),
        }));
        return base.runActionBatch
          ? base.runActionBatch(update.update_id, actions)
          : runActions(base.api, actions);
      })(),
    call,
    forward,
    copy,
    editMessageText,
  };
}

function messageOptions(options: MessageOptions): Record<string, unknown> {
  if (!Array.isArray(options)) return options as Record<string, unknown>;
  const isButton = (
    value: unknown,
  ): value is InlineButton | readonly [string, string] =>
    (Array.isArray(value) &&
      value.length === 2 &&
      value.every((part) => typeof part === "string")) ||
    (value !== null &&
      typeof value === "object" &&
      typeof (value as InlineButton).text === "string" &&
      typeof (value as InlineButton).callback_data === "string");
  if (options.length > 0 && options.every(isButton))
    return { reply_markup: inlineKeyboard(options) };
  if (options.some((value) => typeof value !== "string"))
    throw new Error(
      "Message option arrays must contain only modifier words or inline keyboard buttons",
    );
  return inferModifiers(options as readonly string[]);
}

const UPDATE_EVENTS = new Set([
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
  "deleted_business_messages",
  "guest_message",
  "widget_query",
  "shared_widget_query",
  "managed_bot",
  "subscription",
  "stopped_message_generation",
]);
function isUpdateEvent(value: string): boolean {
  return UPDATE_EVENTS.has(value);
}

export function nativeHandler(bot: NativeBot): BotHandler {
  return bot.handler();
}
export type { TelegramApi };
