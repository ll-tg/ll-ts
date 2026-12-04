import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { createServer as createTlsServer } from "node:https";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import type {
  RuntimeConfig,
  TelegramUpdate,
  BotHandler,
  BotContext,
  Metrics,
  ExternalStore,
  UpdateMiddleware,
} from "./types.js";
import { validateRuntimeConfig } from "./config.js";
import { TelegramClient } from "./telegram.js";
import { DurableQueue } from "./queue.js";
import { replaceDurably } from "./persistence.js";
import {
  ClusterCoordinator,
  SharedUpdateQueue,
  runWithLease,
  type RuntimeCoordination,
} from "./coordination.js";
import { UpdateDeduplicator } from "./dedup.js";
import { TlsCertificateReloader } from "./tls-reload.js";
import { IntervalScheduler, type ScheduledTask } from "./scheduler.js";

export type LifecycleHooks = {
  onStart?: () => Promise<void> | void;
  onReload?: () => Promise<void> | void;
  onStop?: () => Promise<void> | void;
};

type PollingState = { nextOffset: number; pending: TelegramUpdate[] };

export class BotRuntime {
  private server?: Server;
  private readonly startedAt = Date.now();
  private readonly metrics: Metrics = {
    received: 0,
    processed: 0,
    failed: 0,
    retried: 0,
    deadLettered: 0,
    queueDepth: 0,
    queueInflight: 0,
    queueSpoolBytes: 0,
    telegramRequests: 0,
    telegramErrors: 0,
    dedupEvictions: 0,
    webhookAccepted: 0,
    webhookRejected: 0,
    pollingRequests: 0,
    pollingErrors: 0,
    policyRejected: 0,
    policyErrors: 0,
    queueRejected: 0,
    queueEnqueued: 0,
    sharedQueueErrors: 0,
  };
  private readonly queue: DurableQueue;
  private readonly api: TelegramClient;
  private readonly deduplicator?: UpdateDeduplicator;
  private readonly lifecycle = new AbortController();
  private poller?: Promise<void>;
  private pollerReady = true;
  private pollerError?: string;
  private stopping = false;
  private readonly hooks: LifecycleHooks;
  private tlsReloader?: TlsCertificateReloader;
  private sharedQueue?: SharedUpdateQueue;
  private sharedHealthy = true;
  private sharedQueueError?: string;
  private sharedTransfer?: Promise<void>;
  private readonly scheduler = new IntervalScheduler();
  private schedulerStarted = false;

  constructor(
    private readonly config: RuntimeConfig,
    handler: BotHandler,
    hooks: LifecycleHooks = {},
    private readonly middleware?: UpdateMiddleware,
    private readonly coordination?: RuntimeCoordination,
    private readonly store?: ExternalStore,
    private readonly closeStoreOnStop = false,
  ) {
    validateRuntimeConfig(config);
    this.pollerReady = !Boolean(config.polling?.enabled);
    this.deduplicator =
      config.webhookDedup === false
        ? undefined
        : new UpdateDeduplicator({
            ...(config.webhookDedup ?? {}),
            onEviction: () => this.metrics.dedupEvictions++,
          });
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
      ...(this.store ? { store: this.store } : {}),
    };
    this.queue = new DurableQueue(
      config.queueCapacity,
      handler,
      context,
      {
        spoolPath: config.spoolPath,
        deadLetterPath: config.deadLetterPath,
        maxDeadLetterBytes: config.deadLetterMaxBytes,
        maxRetries: config.maxRetries,
        baseDelayMs: config.retryBaseDelayMs,
      },
      this.metrics,
    );
    this.hooks = hooks;
  }

  async start(): Promise<void> {
    await this.queue.replay();
    if (this.coordination?.sharedQueue) {
      const memberTtlMs = this.coordination.memberTtlMs ?? 30_000;
      const heartbeatMs = this.coordination.heartbeatIntervalMs ?? 10_000;
      const drainMs = this.coordination.sharedQueueDrainIntervalMs ?? 100;
      const claimTtlMs = this.coordination.sharedQueueClaimTtlMs ?? 30_000;
      if (
        heartbeatMs <= 0 ||
        memberTtlMs <= heartbeatMs ||
        drainMs <= 0 ||
        claimTtlMs <= 0
      )
        throw new Error("invalid shared queue runtime intervals");
      const coordinator = new ClusterCoordinator(
        this.coordination.nodeId,
        this.coordination.backend,
        memberTtlMs,
      );
      await coordinator.heartbeat();
      this.sharedQueue = new SharedUpdateQueue(
        coordinator,
        this.coordination.sharedQueue,
      );
      this.sharedHealthy = true;
      this.sharedTransfer = this.runSharedTransfer();
    }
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
    if (this.config.tls?.reloadIntervalMs)
      this.tlsReloader = await TlsCertificateReloader.start(
        this.server as import("node:https").Server,
        this.config.tls,
        this.config.tls.reloadIntervalMs,
      );
    if (this.config.polling?.enabled)
      this.poller = (
        this.coordination
          ? runWithLease(
              this.coordination,
              (signal) => this.poll(signal),
              this.lifecycle.signal,
            )
          : this.poll(this.lifecycle.signal)
      ).catch((error) => {
        this.pollerReady = false;
        this.pollerError = errorMessage(error);
        this.metrics.pollingErrors++;
      });
    await this.hooks.onStart?.();
    this.scheduler.start(this.lifecycle.signal);
    this.schedulerStarted = true;
  }

  /** Register a process-local repeating task before start(); it follows runtime shutdown. */
  schedule(task: ScheduledTask): void {
    if (this.schedulerStarted || this.stopping)
      throw new Error(
        "scheduled tasks must be registered before runtime start",
      );
    this.scheduler.add(task);
  }

  async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    this.tlsReloader?.stop();
    this.lifecycle.abort();
    await this.scheduler.stop();
    this.api.close();
    await this.sharedTransfer;
    await this.hooks.onStop?.();
    await new Promise<void>((resolve) => {
      if (!this.server) resolve();
      else this.server.close(() => resolve());
    });
    await this.poller;
    await this.queue.stop();
    if (this.closeStoreOnStop) await this.store?.close?.();
  }

  get address(): ReturnType<Server["address"]> {
    return this.server?.address() ?? null;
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
        return respond(
          res,
          this.stopping || !this.pollerReady || !this.sharedHealthy ? 503 : 200,
          {
            ready: !this.stopping && this.pollerReady && this.sharedHealthy,
            queueDepth: this.metrics.queueDepth,
            ...((this.pollerError ?? this.sharedQueueError)
              ? { error: this.pollerError ?? this.sharedQueueError }
              : {}),
          },
        );
      if (path === this.config.metricsPath)
        return respond(
          res,
          200,
          `ll_ts_updates_received ${this.metrics.received}\nll_ts_updates_processed ${this.metrics.processed}\nll_ts_updates_failed ${this.metrics.failed}\nll_ts_updates_retried ${this.metrics.retried}\nll_ts_updates_dead_lettered ${this.metrics.deadLettered}\n# TYPE ll_ts_queue_depth gauge\nll_ts_queue_depth ${this.metrics.queueDepth}\n# TYPE ll_ts_queue_inflight gauge\nll_ts_queue_inflight ${this.metrics.queueInflight}\n# TYPE ll_ts_queue_spool_bytes gauge\nll_ts_queue_spool_bytes ${this.metrics.queueSpoolBytes}\n# TYPE ll_ts_queue_durable gauge\nll_ts_queue_durable ${this.config.spoolPath ? 1 : 0}\n# TYPE ll_ts_uptime_seconds gauge\nll_ts_uptime_seconds ${Math.max(0, (Date.now() - this.startedAt) / 1000).toFixed(3)}\nll_ts_telegram_requests ${this.metrics.telegramRequests}\nll_ts_telegram_errors ${this.metrics.telegramErrors}\nll_ts_webhook_accepted_total ${this.metrics.webhookAccepted}\nll_ts_webhook_rejected_total ${this.metrics.webhookRejected}\nll_ts_polling_requests_total ${this.metrics.pollingRequests}\nll_ts_polling_errors_total ${this.metrics.pollingErrors}\nll_ts_shared_queue_errors_total ${this.metrics.sharedQueueErrors}\nll_ts_policy_rejected_total ${this.metrics.policyRejected}\nll_ts_policy_errors_total ${this.metrics.policyErrors}\nll_ts_queue_rejected_total ${this.metrics.queueRejected}\nll_ts_queue_enqueued_total ${this.metrics.queueEnqueued}\nll_ts_webhook_dedup_evictions_total ${this.metrics.dedupEvictions}\n`,
          "text/plain; version=0.0.4",
        );
      if (path !== this.config.webhookPath || req.method !== "POST")
        return respond(res, 404, { error: "not found" });
      if (
        this.config.rejectWebhookUpdates ??
        Boolean(this.config.polling?.enabled)
      ) {
        this.metrics.webhookRejected++;
        return respond(res, 404, { error: "not found" });
      }
      if (!this.config.webhookSecret) {
        this.metrics.webhookRejected++;
        return respond(res, 500, { error: "webhook secret is not configured" });
      }
      const providedSecret = req.headers["x-telegram-bot-api-secret-token"];
      if (
        typeof providedSecret !== "string" ||
        !constantTimeEqual(providedSecret, this.config.webhookSecret)
      ) {
        this.metrics.webhookRejected++;
        return respond(res, 403, { error: "forbidden" });
      }
      let body = "";
      let bodyBytes = 0;
      let tooLarge = false;
      const bodyLimit = this.config.webhookBodyLimitBytes ?? 4 * 1024 * 1024;
      req.setEncoding("utf8");
      req.on("data", (chunk) => {
        bodyBytes += Buffer.byteLength(chunk, "utf8");
        if (bodyBytes > bodyLimit) {
          tooLarge = true;
          body = "";
        } else if (!tooLarge) body += chunk;
      });
      req.on("end", async () => {
        if (tooLarge) {
          this.metrics.webhookRejected++;
          return respond(res, 413, { error: "payload too large" });
        }
        let update: TelegramUpdate;
        try {
          update = JSON.parse(body) as TelegramUpdate;
          if (
            !update ||
            typeof update !== "object" ||
            Array.isArray(update) ||
            !Number.isSafeInteger(update.update_id) ||
            update.update_id <= 0 ||
            !hasTelegramUpdatePayload(update)
          )
            throw new Error("invalid update_id");
        } catch {
          this.metrics.webhookRejected++;
          respond(res, 400, { error: "invalid update" });
          return;
        }
        const admission = await this.applyAdmissionMiddleware(update);
        if (!admission.allow) {
          this.metrics.webhookRejected++;
          const status = admission.reason?.includes("rate")
            ? 429
            : admission.reason?.includes("failed")
              ? 500
              : 403;
          respond(res, status, {
            error: admission.reason ?? "update rejected by middleware",
          });
          return;
        }
        update = admission.update;
        const reservation = this.deduplicator?.reserve(update.update_id);
        if (reservation && !reservation.accepted) {
          this.metrics.webhookRejected++;
          respond(res, 503, { error: "update enqueue in progress" });
          return;
        }
        if (reservation?.committed) {
          this.metrics.webhookRejected++;
          respond(res, 202, { accepted: true, duplicate: true });
          return;
        }
        try {
          if (!(await this.enqueueUpdate(update, admission.tags))) {
            this.deduplicator?.forget(update.update_id);
            this.metrics.webhookRejected++;
            respond(res, 503, { error: "queue full" });
            return;
          }
          this.deduplicator?.commit(update.update_id);
          this.metrics.webhookAccepted++;
          respond(res, 202, { accepted: true });
        } catch {
          this.deduplicator?.forget(update.update_id);
          this.metrics.webhookRejected++;
          respond(res, 500, { error: "update admission failed" });
        }
      });
    };
  }

  private async enqueueUpdate(
    update: TelegramUpdate,
    tags?: readonly string[],
  ): Promise<boolean> {
    if (!this.sharedQueue) return this.queue.push(update, tags);
    if (!this.sharedHealthy)
      throw new Error("shared queue membership unavailable");
    return this.sharedQueue.enqueue(
      `telegram-enqueue-${randomUUID()}`,
      `telegram-update:${update.update_id}`,
      { update, tags: tags ? [...tags] : undefined },
    );
  }

  private async runSharedTransfer(): Promise<void> {
    const signal = this.lifecycle.signal;
    const shared = this.sharedQueue!;
    const heartbeatMs = this.coordination?.heartbeatIntervalMs ?? 10_000;
    const claimTtlMs = this.coordination?.sharedQueueClaimTtlMs ?? 30_000;
    const drainMs = this.coordination?.sharedQueueDrainIntervalMs ?? 100;
    let nextHeartbeat = Date.now() + heartbeatMs;
    let backoff = 100;
    while (!signal.aborted) {
      try {
        const now = Date.now();
        if (now >= nextHeartbeat) {
          await this.coordination!.backend.heartbeat({
            nodeId: this.coordination!.nodeId,
            lastSeenAt: now,
          });
          this.sharedHealthy = true;
          nextHeartbeat = now + heartbeatMs;
        }
        const items = await shared.claim(now, claimTtlMs, 100);
        for (const item of items) {
          const payload = item.payload as {
            update?: TelegramUpdate;
            tags?: string[];
          };
          try {
            if (
              !payload?.update ||
              !(await this.queue.push(payload.update, payload.tags))
            ) {
              await shared.nack(item);
              continue;
            }
            if (!(await shared.ack(item)))
              throw new Error("shared queue acknowledgement failed");
          } catch (error) {
            await shared.nack(item);
            throw error;
          }
        }
        this.sharedHealthy = true;
        this.sharedQueueError = undefined;
        backoff = 100;
        await abortableDelay(drainMs, signal);
      } catch (error) {
        if (signal.aborted) break;
        this.sharedHealthy = false;
        this.sharedQueueError = `shared queue unavailable: ${errorMessage(error)}`;
        this.metrics.sharedQueueErrors++;
        await abortableDelay(backoff, signal);
        backoff = Math.min(30_000, backoff * 2);
      }
    }
  }

  private async applyAdmissionMiddleware(update: TelegramUpdate): Promise<{
    allow: boolean;
    update: TelegramUpdate;
    tags?: string[];
    reason?: string;
  }> {
    if (!this.middleware) return { allow: true, update };
    let result: Awaited<ReturnType<UpdateMiddleware>>;
    try {
      result = await this.middleware(update, {
        api: this.api,
        signal: this.lifecycle.signal,
      });
    } catch {
      this.metrics.policyErrors++;
      return { allow: false, update, reason: "middleware failed" };
    }
    if (typeof result === "boolean") {
      if (!result) this.metrics.policyRejected++;
      return {
        allow: result,
        update,
        ...(result ? {} : { reason: "middleware denied" }),
      };
    }
    if (result === undefined) return { allow: true, update };
    if (
      typeof result !== "object" ||
      result === null ||
      Array.isArray(result) ||
      (result.allow !== undefined && typeof result.allow !== "boolean")
    ) {
      this.metrics.policyErrors++;
      return { allow: false, update, reason: "invalid middleware decision" };
    }
    const transformed = result.update ?? update;
    if (
      !transformed ||
      typeof transformed !== "object" ||
      Array.isArray(transformed) ||
      transformed.update_id !== update.update_id
    ) {
      this.metrics.policyErrors++;
      return { allow: false, update, reason: "middleware changed update_id" };
    }
    const tags = Array.isArray(result.tags)
      ? result.tags
          .slice(0, 16)
          .map((tag) => String(tag).slice(0, 64))
          .filter(Boolean)
      : undefined;
    const allow = result.allow !== false;
    if (!allow) this.metrics.policyRejected++;
    return {
      allow,
      update: transformed,
      ...(tags?.length ? { tags } : {}),
      ...(typeof result.reason === "string"
        ? { reason: result.reason.slice(0, 256) }
        : {}),
    };
  }

  private async poll(signal: AbortSignal): Promise<void> {
    let state: PollingState;
    try {
      state = await this.loadPollingState();
    } catch (error) {
      this.pollerReady = false;
      this.pollerError = errorMessage(error);
      this.metrics.pollingErrors++;
      return;
    }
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
          this.metrics.pollingRequests++;
          const updates = await this.api.getUpdates<TelegramUpdate[]>(
            {
              offset: state.nextOffset || undefined,
              timeout: timeoutSeconds,
              limit: this.config.polling?.limit,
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
          const update = state.pending[0]!;
          const admission = await this.applyAdmissionMiddleware(update);
          if (!admission.allow) {
            state.pending.shift();
            admittedOffset = Math.max(admittedOffset, update.update_id + 1);
            continue;
          }
          if (!(await this.enqueueUpdate(admission.update, admission.tags))) {
            this.pollerReady = false;
            this.pollerError = "polling queue is full";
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
        this.pollerReady = true;
        this.pollerError = undefined;
        backoffMs = minimumBackoffMs;
      } catch (error) {
        if (!signal.aborted) {
          this.metrics.pollingErrors++;
          this.pollerReady = false;
          this.pollerError = errorMessage(error);
          await abortableDelay(backoffMs, signal);
        } else if (!(error instanceof Error && error.name === "AbortError"))
          break;
        backoffMs = Math.min(maximumBackoffMs, backoffMs * 2);
      }
    }
  }

  private async loadPollingState(): Promise<PollingState> {
    const path = this.config.polling?.offsetPath;
    if (!path) return { nextOffset: 0, pending: [] };
    try {
      const data = await readFile(path);
      if (
        data.length === 20 &&
        data.subarray(0, 4).toString("ascii") === "LGO1"
      ) {
        if (data.readUInt32BE(12) !== crc32Ieee(data.subarray(0, 12)))
          throw new Error("polling offset checksum mismatch");
        const rawOffset = data.readBigUInt64BE(4);
        if (rawOffset > BigInt(Number.MAX_SAFE_INTEGER))
          throw new Error("polling offset is outside the safe integer range");
        return { nextOffset: Number(rawOffset), pending: [] };
      }
      // Accept strict legacy decimal offsets, then upgrade on the next save.
      const legacyText = data.toString("utf8");
      const value = legacyText.trim();
      if (
        !Buffer.from(legacyText, "utf8").equals(data) ||
        !/^(0|[1-9]\d*)$/.test(value)
      )
        throw new Error("invalid polling offset format");
      const nextOffset = Number(value);
      if (!Number.isSafeInteger(nextOffset))
        throw new Error("polling offset is outside the safe integer range");
      return { nextOffset, pending: [] };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        return { nextOffset: 0, pending: [] };
      throw error;
    }
  }

  private async savePollingState(nextOffset: number): Promise<void> {
    const path = this.config.polling?.offsetPath;
    if (!path) return;
    if (!Number.isSafeInteger(nextOffset) || nextOffset < 0)
      throw new Error("cannot persist an invalid polling offset");
    const record = Buffer.alloc(20);
    record.write("LGO1", 0, "ascii");
    record.writeBigUInt64BE(BigInt(nextOffset), 4);
    record.writeUInt32BE(crc32Ieee(record.subarray(0, 12)), 12);
    await replaceDurably(path, record);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function crc32Ieee(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++)
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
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
