import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Action } from "./helpers.js";
import type { TelegramApi } from "./types.js";
import { replaceDurably, encodeFrame, decodeFrames } from "./persistence.js";
import { DefinitelyNotSentError } from "./telegram.js";

type RecordState = {
  fingerprint: string;
  nextAction: number;
  inFlightAction?: number;
  attemptState?: "in_flight";
  complete: boolean;
};
type State = { version: 1; updates: Record<string, RecordState> };
const LIMIT = 4096;
const MAX_CHECKPOINT_BYTES = 4 * 1024 * 1024;
const LOCK_WAIT_MS = 30_000;
const STALE_LOCK_GRACE_MS = 1_000;
type Persist = (path: string, contents: Buffer) => Promise<void>;

/** Durable, per-update checkpoints for ordered Telegram API action batches. */
export class ActionProgress {
  private serial = Promise.resolve();
  constructor(
    private readonly path: string,
    private readonly persist: Persist = replaceDurably,
    private readonly lockWaitMs = LOCK_WAIT_MS,
  ) {}

  async run(
    updateId: number,
    actions: readonly Action[],
    api: TelegramApi,
  ): Promise<unknown[]> {
    if (!Number.isSafeInteger(updateId) || updateId < 0)
      throw new Error("invalid update_id for action checkpoint");
    if (!actions.length) return [];
    const fingerprint = createHash("sha256")
      .update(JSON.stringify(actions))
      .digest("hex");
    return this.exclusive(async () =>
      this.withFileLock(async () => {
        await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
        const state = await this.load();
        const key = String(updateId);
        let progress = state.updates[key];
        if (progress && progress.fingerprint !== fingerprint)
          throw new Error(
            `action batch identity changed for update ${updateId}; refusing to repeat or skip actions`,
          );
        if (progress?.complete) return [];
        if (!progress) {
          if (Object.keys(state.updates).length >= LIMIT)
            throw new Error("action checkpoint capacity exhausted");
          progress = { fingerprint, nextAction: 0, complete: false };
          state.updates[key] = progress;
          await this.save(state);
        }
        if (progress.nextAction < 0 || progress.nextAction > actions.length)
          throw new Error("invalid saved action checkpoint");
        if (
          progress.inFlightAction !== undefined &&
          (!Number.isSafeInteger(progress.inFlightAction) ||
            progress.inFlightAction !== progress.nextAction ||
            progress.inFlightAction >= actions.length)
        )
          throw new Error("invalid saved in-flight action checkpoint");
        if (progress.inFlightAction !== undefined) {
          throw new Error(
            `action ${progress.inFlightAction} for update ${updateId} has an indeterminate outcome; inspect and reconcile it with ActionProgress.reconcile()`,
          );
        }
        const results: unknown[] = [];
        for (let i = progress.nextAction; i < actions.length; i++) {
          progress.inFlightAction = i;
          progress.attemptState = "in_flight";
          await this.save(state);
          let result: unknown;
          try {
            result = await api.call(actions[i].method, actions[i].params);
          } catch (error) {
            if (error instanceof DefinitelyNotSentError) {
              delete progress.inFlightAction;
              delete progress.attemptState;
              await this.save(state);
            }
            // Other rejected promises cannot prove the remote side effect did
            // not happen, so keep the attempt marker for operator review.
            throw error;
          }
          results.push(result);
          progress.nextAction = i + 1;
          progress.complete = progress.nextAction === actions.length;
          delete progress.inFlightAction;
          delete progress.attemptState;
          await this.save(state);
        }
        if (progress.nextAction === actions.length && !progress.complete) {
          progress.complete = true;
          await this.save(state);
        }
        return results;
      }),
    );
  }

  async ack(updateId: number): Promise<void> {
    await this.exclusive(async () =>
      this.withFileLock(async () => {
        const state = await this.load();
        if (!Object.hasOwn(state.updates, String(updateId))) return;
        delete state.updates[String(updateId)];
        await this.save(state);
      }),
    );
  }

  /** Report unresolved requests; this is diagnostic, not remote-state proof. */
  async unresolved(): Promise<
    Array<{ updateId: number; actionIndex: number; fingerprint: string }>
  > {
    return this.exclusive(() =>
      this.withFileLock(async () => {
        const state = await this.load();
        return Object.entries(state.updates).flatMap(([key, value]) =>
          value.inFlightAction === undefined
            ? []
            : [
                {
                  updateId: Number(key),
                  actionIndex: value.inFlightAction,
                  fingerprint: value.fingerprint,
                },
              ],
        );
      }),
    );
  }

  /** Reconcile only after an operator checks the remote system independently. */
  async reconcile(
    updateId: number,
    actionIndex: number,
    outcome: "executed" | "not_executed",
  ): Promise<void> {
    await this.exclusive(() =>
      this.withFileLock(async () => {
        const state = await this.load();
        const progress = state.updates[String(updateId)];
        if (!progress || progress.inFlightAction !== actionIndex)
          throw new Error("no matching unresolved action attempt to reconcile");
        if (outcome === "executed") progress.nextAction = actionIndex + 1;
        delete progress.inFlightAction;
        delete progress.attemptState;
        progress.complete = false;
        await this.save(state);
      }),
    );
  }

  private async load(): Promise<State> {
    try {
      const file = await readFile(this.path);
      if (file.byteLength > MAX_CHECKPOINT_BYTES)
        throw new Error("action checkpoint file exceeds recovery limit");
      if (file.length && file.subarray(0, 4).toString() !== "LLPB")
        throw new Error(
          "legacy JSON action checkpoint detected; back it up and migrate explicitly before use",
        );
      const frames = decodeFrames<State>(file);
      const value: unknown = frames.length === 1 ? frames[0] : undefined;
      if (
        !value ||
        typeof value !== "object" ||
        (value as State).version !== 1 ||
        !(value as State).updates ||
        typeof (value as State).updates !== "object"
      )
        throw new Error("invalid action checkpoint file");
      const updates = (value as State).updates;
      if (Object.keys(updates).length > LIMIT)
        throw new Error("action checkpoint capacity exceeded");
      for (const [key, record] of Object.entries(updates)) {
        if (
          !/^(0|[1-9]\d*)$/.test(key) ||
          !record ||
          typeof record !== "object" ||
          !/^[a-f0-9]{64}$/.test(record.fingerprint) ||
          !Number.isSafeInteger(record.nextAction) ||
          record.nextAction < 0 ||
          typeof record.complete !== "boolean" ||
          (record.attemptState !== undefined &&
            record.attemptState !== "in_flight") ||
          (record.inFlightAction !== undefined &&
            !Number.isSafeInteger(record.inFlightAction))
        )
          throw new Error("invalid action checkpoint record");
      }
      return value as State;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        return { version: 1, updates: {} };
      throw error;
    }
  }

  private async save(state: State): Promise<void> {
    await this.persist(this.path, encodeFrame(state));
  }

  /** Owner metadata permits recovery only when an aged owner is verifiably gone. */
  private async withFileLock<T>(fn: () => Promise<T>): Promise<T> {
    const lockPath = `${this.path}.lock`;
    const deadline = Date.now() + this.lockWaitMs;
    const token = randomUUID();
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    while (true) {
      try {
        await mkdir(lockPath, { mode: 0o700 });
        await writeFile(
          `${lockPath}/owner.bin`,
          encodeFrame({ pid: process.pid, token }),
          { mode: 0o600, flag: "wx" },
        );
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
          // mkdir succeeded but owner creation failed; remove only our own lock.
          try {
            const owner = decodeFrames<{ token?: string }>(
              await readFile(`${lockPath}/owner.bin`),
            )[0];
            if (owner.token === token)
              await rm(lockPath, { recursive: true, force: true });
          } catch {
            /* preserve an unvalidated lock */
          }
          throw error;
        }
        if (await this.recoverStaleLock(lockPath)) continue;
        if (Date.now() >= deadline)
          throw new Error(
            "action checkpoint lock unavailable; refusing concurrent write",
          );
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    try {
      return await fn();
    } finally {
      try {
        const owner = decodeFrames<{ token?: string }>(
          await readFile(`${lockPath}/owner.bin`),
        )[0];
        if (owner.token === token)
          await rm(lockPath, { recursive: true, force: true });
      } catch {
        /* do not remove a lock whose ownership cannot be established */
      }
    }
  }

  private async recoverStaleLock(lockPath: string): Promise<boolean> {
    let lockStat;
    try {
      lockStat = await stat(lockPath);
      if (Date.now() - lockStat.mtimeMs < STALE_LOCK_GRACE_MS) return false;
      const owner = decodeFrames<{ pid?: number; token?: string }>(
        await readFile(`${lockPath}/owner.bin`),
      )[0];
      if (
        !Number.isSafeInteger(owner.pid) ||
        owner.pid! < 1 ||
        typeof owner.token !== "string"
      )
        return false;
      try {
        process.kill(owner.pid!, 0);
        return false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") return false;
      }
      const current = await stat(lockPath);
      if (current.ino !== lockStat.ino || current.dev !== lockStat.dev)
        return false;
      const quarantine = `${lockPath}.stale-${randomUUID()}`;
      await rename(lockPath, quarantine);
      try {
        const moved = decodeFrames<{ token?: string }>(
          await readFile(`${quarantine}/owner.bin`),
        )[0];
        if (moved.token !== owner.token) {
          try {
            await rename(quarantine, lockPath);
          } catch {
            /* fail closed */
          }
          return false;
        }
        await rm(quarantine, { recursive: true, force: true });
        return true;
      } catch {
        return false;
      }
    } catch {
      return false;
    }
  }

  private async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const prior = this.serial;
    this.serial = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prior;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}
