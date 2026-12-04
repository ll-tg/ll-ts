import { readFile, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import {
  appendDurably,
  replaceDurably,
  encodeFrame,
  decodeFramesWithLength,
  truncateDurably,
} from "./persistence.js";
import { ActionProgress } from "./action-progress.js";
import type {
  TelegramUpdate,
  BotHandler,
  BotContext,
  Metrics,
  UpdateMiddleware,
} from "./types.js";

type Entry = {
  id: string;
  update: TelegramUpdate;
  attempts: number;
  deadLetterError?: string;
  middlewareTags?: string[];
};
const defaultMetrics = (): Metrics => ({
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
});

export class DurableQueue {
  private readonly items: Entry[] = [];
  private readonly replayBacklog: Entry[] = [];
  private readonly durable = new Map<string, Entry>();
  private readonly updateIds = new Set<number>();
  private readonly waiters = new Set<() => void>();
  private running = false;
  private inFlight = 0;
  private replayed = false;
  private persistence = Promise.resolve();
  private readonly actionProgress?: ActionProgress;

  constructor(
    private readonly capacity: number,
    private readonly handler: BotHandler,
    private readonly context: BotContext,
    private readonly opts: {
      spoolPath?: string;
      deadLetterPath?: string;
      maxDeadLetterBytes?: number;
      maxRetries?: number;
      baseDelayMs?: number;
      middleware?: UpdateMiddleware;
    } = {},
    private readonly metrics: Metrics = defaultMetrics(),
  ) {
    this.actionProgress = opts.spoolPath
      ? new ActionProgress(`${opts.spoolPath}.actions.bin`)
      : undefined;
  }
  get stats(): Metrics {
    return this.metrics;
  }

  async replay(): Promise<void> {
    if (this.replayed || !this.opts.spoolPath) return;
    this.replayed = true;
    try {
      const data = await readFile(this.opts.spoolPath);
      let records: Partial<Entry>[];
      if (data.length && data.subarray(0, 4).toString() !== "LLPB") {
        throw new Error(
          "legacy JSON queue spool detected; back it up and migrate explicitly before replay",
        );
      }
      const recovered = decodeFramesWithLength<Partial<Entry>>(data, true);
      records = recovered.values;
      if (recovered.validBytes < data.length)
        await truncateDurably(this.opts.spoolPath, recovered.validBytes);
      this.metrics.queueSpoolBytes = recovered.validBytes;
      for (const parsed of records) {
        const entry: Entry = {
          id: parsed.id ?? `replay-${randomUUID()}`,
          update: parsed.update as TelegramUpdate,
          attempts: parsed.attempts ?? 0,
          ...(typeof parsed.deadLetterError === "string"
            ? { deadLetterError: parsed.deadLetterError }
            : {}),
          ...(parsed.middlewareTags
            ? { middlewareTags: parsed.middlewareTags }
            : {}),
        };
        this.durable.set(entry.id, entry);
        if (Number.isSafeInteger(entry.update?.update_id))
          this.updateIds.add(entry.update.update_id);
        this.replayBacklog.push(entry);
      }
      this.fillFromReplay();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      this.metrics.queueSpoolBytes = 0;
    }
    this.updateDepth();
  }

  async push(
    update: TelegramUpdate,
    middlewareTags?: readonly string[],
  ): Promise<boolean> {
    if (!Number.isSafeInteger(update?.update_id) || update.update_id < 0)
      return false;
    if (this.updateIds.has(update.update_id)) return true;
    if (
      this.items.length + this.replayBacklog.length + this.inFlight >=
      this.capacity
    ) {
      this.metrics.queueRejected++;
      return false;
    }
    this.updateIds.add(update.update_id);
    while (this.updateIds.size > 100_000)
      this.updateIds.delete(this.updateIds.values().next().value!);
    const entry: Entry = {
      id: `update-${randomUUID()}`,
      update,
      attempts: 0,
      ...(middlewareTags?.length
        ? {
            middlewareTags: middlewareTags
              .slice(0, 16)
              .map((tag) => String(tag).slice(0, 64))
              .filter(Boolean),
          }
        : {}),
    };
    if (this.opts.spoolPath)
      try {
        const frame = encodeFrame(entry);
        await this.enqueuePersistence(async () => {
          await appendDurably(this.opts.spoolPath!, frame);
          this.durable.set(entry.id, entry);
          this.metrics.queueSpoolBytes += frame.length;
        });
      } catch (error) {
        this.updateIds.delete(update.update_id);
        this.metrics.queueRejected++;
        throw error;
      }
    else this.durable.set(entry.id, entry);
    this.items.push(entry);
    this.metrics.received++;
    this.metrics.queueEnqueued++;
    this.updateDepth();
    this.wakeAll();
    return true;
  }

  start(workers: number): void {
    if (this.running) return;
    this.running = true;
    for (let i = 0; i < Math.max(1, Math.min(9, workers)); i++)
      void this.worker();
  }
  async stop(): Promise<void> {
    this.running = false;
    this.wakeAll();
    while (this.inFlight)
      await new Promise((resolve) => setTimeout(resolve, 5));
    await this.persistence;
  }

  private async worker(): Promise<void> {
    while (this.running || this.items.length || this.replayBacklog.length) {
      this.fillFromReplay();
      const entry = this.items.shift();
      this.updateDepth();
      if (!entry) {
        await new Promise<void>((resolve) => this.waiters.add(resolve));
        continue;
      }
      this.inFlight++;
      this.updateDepth();
      try {
        if (entry.deadLetterError !== undefined) {
          try {
            await this.appendDeadLetter(entry);
            this.metrics.deadLettered++;
            await this.acknowledge(entry);
          } catch {
            this.items.unshift(entry);
            await new Promise((resolve) =>
              setTimeout(resolve, this.opts.baseDelayMs ?? 250),
            );
            if (!this.running) return;
          }
          continue;
        }
        const decision = await this.opts.middleware?.(
          entry.update,
          this.context,
        );
        const allowed =
          typeof decision === "boolean" ? decision : decision?.allow !== false;
        const admittedUpdate =
          typeof decision === "object" && decision !== null && decision.update
            ? decision.update
            : entry.update;
        if (admittedUpdate.update_id !== entry.update.update_id)
          throw new Error("update middleware must preserve update_id");
        const tags =
          typeof decision === "object" && decision !== null
            ? decision.tags
                ?.slice(0, 16)
                .map((tag) => String(tag).slice(0, 64))
                .filter(Boolean)
            : entry.middlewareTags;
        if (allowed)
          await this.handler(admittedUpdate, {
            ...this.context,
            runActionBatch: this.actionProgress
              ? (_updateId, actions) =>
                  this.actionProgress!.run(
                    entry.update.update_id,
                    actions,
                    this.context.api,
                  )
              : undefined,
            middlewareTags: tags ? Object.freeze(tags) : undefined,
          });
        this.metrics.processed++;
        await this.acknowledge(entry);
      } catch (error) {
        this.metrics.failed++;
        entry.attempts++;
        const max = this.opts.maxRetries ?? 8;
        if (entry.attempts <= max && this.running) {
          this.metrics.retried++;
          await new Promise((resolve) =>
            setTimeout(
              resolve,
              (this.opts.baseDelayMs ?? 250) *
                2 ** Math.min(entry.attempts - 1, 6),
            ),
          );
          if (!this.running) {
            this.items.unshift(entry);
            return;
          }
          this.items.unshift(entry);
        } else if (!this.running) {
          // Shutdown is not a processing failure: retain the durable entry for replay.
          this.items.unshift(entry);
          return;
        } else {
          if (!this.opts.deadLetterPath) {
            this.metrics.deadLettered++;
            await this.acknowledge(entry);
          } else {
            entry.deadLetterError = String(error);
            try {
              await this.persistDurableEntries();
              await this.appendDeadLetter(entry);
              this.metrics.deadLettered++;
              await this.acknowledge(entry);
            } catch {
              // Preserve the original update and its pending-DLQ state; do not
              // acknowledge it or run the user handler again on the next pass.
              try {
                await this.persistDurableEntries();
              } catch {
                // The original durable frame is still present if replacement fails.
              }
              this.items.unshift(entry);
              await new Promise((resolve) =>
                setTimeout(resolve, this.opts.baseDelayMs ?? 250),
              );
              if (!this.running) return;
            }
          }
        }
      } finally {
        this.inFlight--;
        this.updateDepth();
        this.wakeAll();
      }
    }
  }

  private fillFromReplay(): void {
    while (this.items.length < this.capacity && this.replayBacklog.length)
      this.items.push(this.replayBacklog.shift()!);
    this.updateDepth();
  }
  private async appendDeadLetter(entry: Entry): Promise<void> {
    if (!this.opts.deadLetterPath) return;
    await this.enqueuePersistence(async () => {
      const frame = encodeFrame({
        ...entry,
        error: entry.deadLetterError ?? "",
      });
      const maximum = this.opts.maxDeadLetterBytes ?? 0;
      if (maximum > 0) {
        let existingBytes = 0;
        try {
          existingBytes = (await stat(this.opts.deadLetterPath!)).size;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        if (existingBytes + frame.length > maximum)
          throw new Error(
            `dead-letter file exceeds configured ${maximum} byte limit`,
          );
      }
      await appendDurably(this.opts.deadLetterPath!, frame);
    });
  }
  private async persistDurableEntries(): Promise<void> {
    if (!this.opts.spoolPath) return;
    await this.enqueuePersistence(async () => {
      const content = Buffer.concat(
        [...this.durable.values()].map((value) => encodeFrame(value)),
      );
      await replaceDurably(this.opts.spoolPath!, content);
      this.metrics.queueSpoolBytes = content.length;
    });
  }
  private async acknowledge(entry: Entry): Promise<void> {
    if (!this.opts.spoolPath) {
      this.durable.delete(entry.id);
      await this.actionProgress?.ack(entry.update.update_id);
      return;
    }
    await this.enqueuePersistence(async () => {
      const remaining = [...this.durable.values()].filter(
        (value) => value.id !== entry.id,
      );
      const content = Buffer.concat(
        remaining.map((value) => encodeFrame(value)),
      );
      await replaceDurably(this.opts.spoolPath!, content);
      this.metrics.queueSpoolBytes = content.length;
      this.durable.delete(entry.id);
    });
    await this.actionProgress?.ack(entry.update.update_id);
  }
  private enqueuePersistence(operation: () => Promise<void>): Promise<void> {
    const pending = this.persistence.then(operation, operation);
    this.persistence = pending.catch(() => undefined);
    return pending;
  }
  private updateDepth(): void {
    this.metrics.queueDepth = this.items.length + this.replayBacklog.length;
    this.metrics.queueInflight = this.inFlight;
  }
  private wakeAll(): void {
    for (const wake of this.waiters) wake();
    this.waiters.clear();
  }
}
