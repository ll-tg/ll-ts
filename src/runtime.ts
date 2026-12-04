import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { createServer as createTlsServer } from "node:https";
import { timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import type {
  RuntimeConfig,
  TelegramUpdate,
  BotHandler,
  BotContext,
  Metrics,
  UpdateMiddleware,
} from "./types.js";
import { validateRuntimeConfig } from "./config.js";
import { TelegramClient } from "./telegram.js";
import { DurableQueue } from "./queue.js";
import { replaceDurably } from "./persistence.js";
import { runWithLease, type RuntimeCoordination } from "./coordination.js";

export type LifecycleHooks = {
  onStart?: () => Promise<void> | void;
  onReload?: () => Promise<void> | void;
  onStop?: () => Promise<void> | void;
};

type PollingState = { nextOffset: number; pending: TelegramUpdate[] };

export class BotRuntime {
  private server?: Server;
  private readonly metrics: Metrics = {
    received: 0,
    processed: 0,
    failed: 0,
    retried: 0,
    deadLettered: 0,
    queueDepth: 0,
    telegramRequests: 0,
    telegramErrors: 0,
  };
  private readonly queue: DurableQueue;
  private readonly api: TelegramClient;
  private readonly lifecycle = new AbortController();
  private poller?: Promise<void>;
  private stopping = false;
  private readonly hooks: LifecycleHooks;

  constructor(
    private readonly config: RuntimeConfig,
    handler: BotHandler,
    hooks: LifecycleHooks = {},
    middleware?: UpdateMiddleware,
    private readonly coordination?: RuntimeCoordination,
  ) {
    validateRuntimeConfig(config);
    const pollTimeout =
      Math.max(
        1,
        config.polling?.timeoutSeconds ?? config.polling?.timeout ?? 30,
      ) * 1000;
    this.api = new TelegramClient(
      config.token,
      Math.max(30_000, pollTimeout + 5_000),
      config.fileRoot,
      (failed) => {
        this.metrics.telegramRequests++;
        if (failed) this.metrics.telegramErrors++;
      },
      config.telegramRequestsPerSecond ?? 30,
    );
    const context: BotContext = {
      api: this.api,
      signal: this.lifecycle.signal,
    };
    this.queue = new DurableQueue(
      config.queueCapacity,
      handler,
      context,
      {
        spoolPath: config.spoolPath,
        deadLetterPath: config.deadLetterPath,
        middleware,
      },
      this.metrics,
    );
    this.hooks = hooks;
  }

  async start(): Promise<void> {
    await this.queue.replay();
    this.queue.start(Math.min(configuredWorkers(this.config.workers), 9));
    const requestHandler = this.requestHandler();
    this.server = this.config.tls
      ? createTlsServer(
          {
            cert: await readFile(this.config.tls.cert),
            key: await readFile(this.config.tls.key),
            ca: this.config.tls.ca
              ? await readFile(this.config.tls.ca)
              : undefined,
            requestCert: this.config.tls.requestCert,
            rejectUnauthorized: this.config.tls.requestCert,
          },
          requestHandler,
        )
      : createServer(requestHandler);
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject).listen(
        this.config.listenPort,
        this.config.listenHost,
        resolve,
      );
    });
    if (this.config.polling?.enabled)
      this.poller = this.coordination
        ? runWithLease(
            this.coordination,
            (signal) => this.poll(signal),
            this.lifecycle.signal,
          )
        : this.poll(this.lifecycle.signal);
    await this.hooks.onStart?.();
  }

  async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    this.lifecycle.abort();
    this.api.close();
    await this.hooks.onStop?.();
    await new Promise<void>((resolve) => {
      if (!this.server) resolve();
      else this.server.close(() => resolve());
    });
    await this.poller;
    await this.queue.stop();
  }

  private requestHandler() {
    return async (req: IncomingMessage, res: ServerResponse) => {
      const path = new URL(
        req.url ?? "/",
        `http://${req.headers.host ?? "localhost"}`,
      ).pathname;
      if (path === this.config.healthPath)
        return respond(res, 200, { status: "ok" });
      if (path === this.config.readyPath)
        return respond(res, this.stopping ? 503 : 200, {
          ready: !this.stopping,
          queueDepth: this.metrics.queueDepth,
        });
      if (path === this.config.metricsPath)
        return respond(
          res,
          200,
          `ll_ts_updates_received ${this.metrics.received}\nll_ts_updates_processed ${this.metrics.processed}\nll_ts_updates_failed ${this.metrics.failed}\nll_ts_updates_retried ${this.metrics.retried}\nll_ts_updates_dead_lettered ${this.metrics.deadLettered}\nll_ts_queue_depth ${this.metrics.queueDepth}\nll_ts_telegram_requests ${this.metrics.telegramRequests}\nll_ts_telegram_errors ${this.metrics.telegramErrors}\n`,
          "text/plain; version=0.0.4",
        );
      if (path !== this.config.webhookPath || req.method !== "POST")
        return respond(res, 404, { error: "not found" });
      if (!this.config.webhookSecret)
        return respond(res, 500, { error: "webhook secret is not configured" });
      const providedSecret = req.headers["x-telegram-bot-api-secret-token"];
      if (
        typeof providedSecret !== "string" ||
        !constantTimeEqual(providedSecret, this.config.webhookSecret)
      )
        return respond(res, 403, { error: "forbidden" });
      let body = "";
      let bodyBytes = 0;
      let tooLarge = false;
      req.setEncoding("utf8");
      req.on("data", (chunk) => {
        bodyBytes += Buffer.byteLength(chunk, "utf8");
        if (bodyBytes > 2 * 1024 * 1024) {
          tooLarge = true;
          body = "";
        } else if (!tooLarge) body += chunk;
      });
      req.on("end", async () => {
        if (tooLarge) return respond(res, 413, { error: "payload too large" });
        try {
          const update = JSON.parse(body) as TelegramUpdate;
          if (
            !update ||
            typeof update !== "object" ||
            Array.isArray(update) ||
            !Number.isSafeInteger(update.update_id) ||
            update.update_id < 0 ||
            !hasTelegramUpdatePayload(update)
          )
            throw new Error("invalid update_id");
          if (!(await this.queue.push(update)))
            return respond(res, 429, { error: "queue full" });
          respond(res, 202, { accepted: true });
        } catch {
          respond(res, 400, { error: "invalid update" });
        }
      });
    };
  }

  private async poll(signal: AbortSignal): Promise<void> {
    const state = await this.loadPollingState();
    const timeoutSeconds = Math.max(
      0,
      Math.min(
        50,
        Math.floor(
          this.config.polling?.timeoutSeconds ??
            this.config.polling?.timeout ??
            30,
        ),
      ),
    );
    const minimumBackoffMs = 1_000;
    const maximumBackoffMs = 30_000;
    let backoffMs = minimumBackoffMs;
    while (!signal.aborted) {
      try {
        if (!state.pending.length) {
          const updates = await this.api.getUpdates<TelegramUpdate[]>(
            {
              offset: state.nextOffset || undefined,
              timeout: timeoutSeconds,
              allowed_updates: [],
            },
            signal,
          );
          if (!Array.isArray(updates))
            throw new Error("Telegram getUpdates returned a non-array result");
          if (
            updates.some(
              (update) =>
                !update ||
                typeof update !== "object" ||
                Array.isArray(update) ||
                !Number.isSafeInteger(update.update_id) ||
                update.update_id < 0 ||
                !hasTelegramUpdatePayload(update),
            )
          )
            throw new Error("Telegram getUpdates returned a malformed update");
          state.pending = updates;
        }
        let admittedOffset = state.nextOffset;
        while (state.pending.length && !signal.aborted) {
          if (!(await this.queue.push(state.pending[0]))) {
            await abortableDelay(25, signal);
            continue;
          }
          const accepted = state.pending.shift()!;
          admittedOffset = Math.max(admittedOffset, accepted.update_id + 1);
        }
        if (!state.pending.length && admittedOffset > state.nextOffset) {
          // Commit only after every update from this Telegram batch is durably queued.
          await this.savePollingState(admittedOffset);
          state.nextOffset = admittedOffset;
        }
        backoffMs = minimumBackoffMs;
      } catch (error) {
        if (!signal.aborted) await abortableDelay(backoffMs, signal);
        else if (!(error instanceof Error && error.name === "AbortError"))
          break;
        backoffMs = Math.min(maximumBackoffMs, backoffMs * 2);
      }
    }
  }

  private async loadPollingState(): Promise<PollingState> {
    const path = this.config.polling?.offsetPath;
    if (!path) return { nextOffset: 0, pending: [] };
    try {
      const value = Number.parseInt((await readFile(path, "utf8")).trim(), 10);
      return {
        nextOffset: Number.isSafeInteger(value) && value >= 0 ? value : 0,
        pending: [],
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        return { nextOffset: 0, pending: [] };
      throw error;
    }
  }

  private async savePollingState(nextOffset: number): Promise<void> {
    const path = this.config.polling?.offsetPath;
    if (!path) return;
    await replaceDurably(path, `${nextOffset}\n`);
  }
}

function configuredWorkers(value: number) {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 9;
}
function hasTelegramUpdatePayload(update: TelegramUpdate): boolean {
  return [
    "message",
    "edited_message",
    "channel_post",
    "edited_channel_post",
    "business_connection",
    "business_message",
    "edited_business_message",
    "deleted_business_messages",
    "message_reaction",
    "message_reaction_count",
    "inline_query",
    "chosen_inline_result",
    "callback_query",
    "shipping_query",
    "pre_checkout_query",
    "purchased_paid_media",
    "poll",
    "poll_answer",
    "my_chat_member",
    "chat_member",
    "chat_join_request",
    "chat_boost",
    "removed_chat_boost",
    "guest_message",
    "widget_query",
    "shared_widget_query",
    "managed_bot",
    "subscription",
    "stopped_message_generation",
  ].some((key) => {
    const payload = update[key];
    return (
      Object.hasOwn(update, key) &&
      payload !== null &&
      typeof payload === "object" &&
      !Array.isArray(payload)
    );
  });
}
function constantTimeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}
function respond(
  res: ServerResponse,
  status: number,
  body: unknown,
  type = "application/json",
) {
  res.statusCode = status;
  res.setHeader("content-type", type);
  res.end(type.startsWith("application/json") ? JSON.stringify(body) : body);
}
function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}
