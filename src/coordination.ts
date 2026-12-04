import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { decodeFrames, encodeFrame, replaceDurably } from "./persistence.js";

export interface ClusterMember {
  nodeId: string;
  lastSeenAt: number;
}

export interface Lease {
  name: string;
  nodeId: string;
  epoch: number;
  expiresAt: number;
}

/**
 * Atomic coordination contract required by a poller or cluster runtime.
 * Implementations shared across processes must make each lease operation atomic.
 */
export interface CoordinationBackend {
  heartbeat(member: ClusterMember): Promise<void>;
  listMembers(now: number, ttlMs: number): Promise<ClusterMember[]>;
  acquireLease(
    name: string,
    nodeId: string,
    now: number,
    ttlMs: number,
  ): Promise<Lease | undefined>;
  renewLease(
    name: string,
    nodeId: string,
    epoch: number,
    now: number,
    ttlMs: number,
  ): Promise<Lease | undefined>;
  releaseLease(name: string, nodeId: string, epoch: number): Promise<boolean>;
}

/** Process-local test/development backend; it does not coordinate separate processes. */
export class MemoryCoordinationBackend implements CoordinationBackend {
  private readonly members = new Map<string, ClusterMember>();
  private readonly leases = new Map<string, Lease>();

  async heartbeat(member: ClusterMember): Promise<void> {
    this.members.set(member.nodeId, { ...member });
  }

  async listMembers(now: number, ttlMs: number): Promise<ClusterMember[]> {
    return [...this.members.values()]
      .filter((member) => now - member.lastSeenAt < ttlMs)
      .map((member) => ({ ...member }))
      .sort((a, b) => a.nodeId.localeCompare(b.nodeId));
  }

  async acquireLease(
    name: string,
    nodeId: string,
    now: number,
    ttlMs: number,
  ): Promise<Lease | undefined> {
    validateLeaseInput(name, nodeId, ttlMs);
    const current = this.leases.get(name);
    if (current && current.expiresAt > now && current.nodeId !== nodeId)
      return undefined;
    const lease: Lease = {
      name,
      nodeId,
      epoch:
        current && current.expiresAt > now && current.nodeId === nodeId
          ? current.epoch
          : (current?.epoch ?? 0) + 1,
      expiresAt: now + ttlMs,
    };
    this.leases.set(name, lease);
    return { ...lease };
  }

  async renewLease(
    name: string,
    nodeId: string,
    epoch: number,
    now: number,
    ttlMs: number,
  ): Promise<Lease | undefined> {
    validateLeaseInput(name, nodeId, ttlMs);
    const current = this.leases.get(name);
    if (
      !current ||
      current.nodeId !== nodeId ||
      current.epoch !== epoch ||
      current.expiresAt <= now
    )
      return undefined;
    const lease = { ...current, expiresAt: now + ttlMs };
    this.leases.set(name, lease);
    return { ...lease };
  }

  async releaseLease(
    name: string,
    nodeId: string,
    epoch: number,
  ): Promise<boolean> {
    const current = this.leases.get(name);
    if (!current || current.nodeId !== nodeId || current.epoch !== epoch)
      return false;
    this.leases.delete(name);
    return true;
  }
}

/**
 * Durable backend for nodes that see the same filesystem. Lock-directory creation
 * serializes mutations across processes; this is not suitable for filesystems that
 * do not provide reliable atomic mkdir/rename semantics.
 */
export class FileCoordinationBackend implements CoordinationBackend {
  private readonly lockPath: string;
  private readonly lockTimeoutMs: number;
  private readonly staleLockMs: number;

  constructor(
    readonly directory: string,
    options: { lockTimeoutMs?: number; staleLockMs?: number } = {},
  ) {
    this.lockPath = join(directory, ".coordination.lock");
    this.lockTimeoutMs = options.lockTimeoutMs ?? 10_000;
    this.staleLockMs = options.staleLockMs ?? 60_000;
    if (this.lockTimeoutMs <= 0 || this.staleLockMs <= this.lockTimeoutMs)
      throw new Error(
        "coordination lock timeouts must be positive and ordered",
      );
  }

  async heartbeat(member: ClusterMember): Promise<void> {
    validateMember(member);
    await this.transaction(async () => {
      await this.writeRecord(this.memberPath(member.nodeId), member);
    });
  }

  async listMembers(now: number, ttlMs: number): Promise<ClusterMember[]> {
    if (!Number.isFinite(now) || ttlMs <= 0)
      throw new Error("invalid member expiry parameters");
    return this.transaction(async () => {
      const members: ClusterMember[] = [];
      for (const name of await readdir(this.directory)) {
        if (!name.endsWith(".member")) continue;
        const path = join(this.directory, name);
        const member = await this.readRecord<ClusterMember>(path);
        if (member && now - member.lastSeenAt < ttlMs) members.push(member);
        else await rm(path, { force: true });
      }
      return members.sort((a, b) => a.nodeId.localeCompare(b.nodeId));
    });
  }

  async acquireLease(
    name: string,
    nodeId: string,
    now: number,
    ttlMs: number,
  ): Promise<Lease | undefined> {
    validateLeaseInput(name, nodeId, ttlMs);
    if (!Number.isFinite(now)) throw new Error("invalid lease timestamp");
    return this.transaction(async () => {
      const path = this.leasePath(name);
      const current = await this.readRecord<Lease>(path);
      if (current && current.expiresAt > now && current.nodeId !== nodeId)
        return undefined;
      const lease: Lease = {
        name,
        nodeId,
        epoch:
          current && current.expiresAt > now && current.nodeId === nodeId
            ? current.epoch
            : (current?.epoch ?? 0) + 1,
        expiresAt: now + ttlMs,
      };
      await this.writeRecord(path, lease);
      return lease;
    });
  }

  async renewLease(
    name: string,
    nodeId: string,
    epoch: number,
    now: number,
    ttlMs: number,
  ): Promise<Lease | undefined> {
    validateLeaseInput(name, nodeId, ttlMs);
    if (!Number.isFinite(now)) throw new Error("invalid lease timestamp");
    return this.transaction(async () => {
      const path = this.leasePath(name);
      const current = await this.readRecord<Lease>(path);
      if (
        !current ||
        current.nodeId !== nodeId ||
        current.epoch !== epoch ||
        current.expiresAt <= now
      )
        return undefined;
      const lease = { ...current, expiresAt: now + ttlMs };
      await this.writeRecord(path, lease);
      return lease;
    });
  }

  async releaseLease(
    name: string,
    nodeId: string,
    epoch: number,
  ): Promise<boolean> {
    return this.transaction(async () => {
      const path = this.leasePath(name);
      const current = await this.readRecord<Lease>(path);
      if (!current || current.nodeId !== nodeId || current.epoch !== epoch)
        return false;
      await rm(path, { force: true });
      return true;
    });
  }

  private async transaction<T>(operation: () => Promise<T>): Promise<T> {
    await mkdir(this.directory, { recursive: true, mode: 0o750 });
    const token = randomUUID();
    const deadline = Date.now() + this.lockTimeoutMs;
    for (;;) {
      try {
        await mkdir(this.lockPath, { mode: 0o700 });
        await writeFile(join(this.lockPath, "owner"), token, { mode: 0o600 });
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        try {
          const info = await stat(this.lockPath);
          if (Date.now() - info.mtimeMs > this.staleLockMs) {
            const quarantine = `${this.lockPath}.stale-${randomUUID()}`;
            try {
              await rename(this.lockPath, quarantine);
              await rm(quarantine, { recursive: true, force: true });
            } catch (moveError) {
              const code = (moveError as NodeJS.ErrnoException).code;
              if (code !== "ENOENT" && code !== "EEXIST") throw moveError;
            }
            continue;
          }
        } catch (statError) {
          if ((statError as NodeJS.ErrnoException).code !== "ENOENT")
            throw statError;
        }
        if (Date.now() >= deadline)
          throw new Error("timed out acquiring coordination filesystem lock");
        await delay(10);
      }
    }
    try {
      return await operation();
    } finally {
      try {
        const owner = await readFile(join(this.lockPath, "owner"), "utf8");
        if (owner === token)
          await rm(this.lockPath, { recursive: true, force: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }

  private async readRecord<T>(path: string): Promise<T | undefined> {
    try {
      const records = decodeFrames<T>(await readFile(path));
      if (records.length !== 1) throw new Error("invalid coordination record");
      return records[0];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  private async writeRecord(path: string, value: unknown): Promise<void> {
    await replaceDurably(path, encodeFrame(value));
  }

  private memberPath(nodeId: string): string {
    return join(this.directory, `${safeName(nodeId)}.member`);
  }

  private leasePath(name: string): string {
    return join(this.directory, `${safeName(name)}.lease`);
  }
}

/** Member registry, deterministic consistent owner selection, and leader lookup. */
export class ClusterCoordinator {
  constructor(
    readonly nodeId: string,
    private readonly backend: CoordinationBackend,
    readonly memberTtlMs = 30_000,
  ) {
    if (!nodeId || memberTtlMs <= 0)
      throw new Error("invalid cluster settings");
  }

  heartbeat(now = Date.now()): Promise<void> {
    return this.backend.heartbeat({ nodeId: this.nodeId, lastSeenAt: now });
  }

  async members(now = Date.now()): Promise<ClusterMember[]> {
    return this.backend.listMembers(now, this.memberTtlMs);
  }

  async leader(now = Date.now()): Promise<ClusterMember | undefined> {
    return (await this.members(now))[0];
  }

  async owner(
    key: string,
    now = Date.now(),
  ): Promise<ClusterMember | undefined> {
    return selectOwner(key, await this.members(now));
  }
}

export interface RuntimeCoordination {
  backend: CoordinationBackend;
  nodeId: string;
  leaseName?: string;
  leaseTtlMs?: number;
  heartbeatIntervalMs?: number;
  memberTtlMs?: number;
  /** Optional durable inbox backend; when omitted runtime admission remains local. */
  sharedQueue?: SharedQueueBackend;
  sharedQueueClaimTtlMs?: number;
  sharedQueueDrainIntervalMs?: number;
}

/** Runs a long-lived task only while this node holds and can renew its lease. */
export async function runWithLease(
  options: Required<Pick<RuntimeCoordination, "backend" | "nodeId">> &
    RuntimeCoordination,
  task: (signal: AbortSignal) => Promise<void>,
  signal: AbortSignal,
): Promise<void> {
  const leaseName = options.leaseName ?? "telegram-poller";
  const intervalMs = options.heartbeatIntervalMs ?? 10_000;
  const ttlMs = options.leaseTtlMs ?? 90_000;
  const memberTtlMs = options.memberTtlMs ?? Math.max(30_000, ttlMs * 2);
  if (
    !options.nodeId ||
    intervalMs <= 0 ||
    ttlMs <= intervalMs * 2 ||
    memberTtlMs <= intervalMs
  )
    throw new Error("invalid runtime coordination lease intervals");

  while (!signal.aborted) {
    let lease: Lease | undefined;
    try {
      const now = Date.now();
      await options.backend.heartbeat({
        nodeId: options.nodeId,
        lastSeenAt: now,
      });
      lease = await options.backend.acquireLease(
        leaseName,
        options.nodeId,
        now,
        ttlMs,
      );
    } catch {
      // Coordination outages fail closed: polling is not started or continued.
    }
    if (!lease) {
      await delay(intervalMs, signal);
      continue;
    }

    const session = new AbortController();
    const onAbort = () => session.abort();
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) session.abort();
    let taskError: unknown;
    let taskDone = false;
    const running = Promise.resolve()
      .then(() => task(session.signal))
      .catch((error: unknown) => {
        taskError = error;
      })
      .finally(() => {
        taskDone = true;
      });

    while (!signal.aborted && !session.signal.aborted && !taskDone) {
      await delay(intervalMs, signal);
      if (signal.aborted || taskDone) break;
      try {
        const now = Date.now();
        await options.backend.heartbeat({
          nodeId: options.nodeId,
          lastSeenAt: now,
        });
        const renewed = await options.backend.renewLease(
          leaseName,
          options.nodeId,
          lease.epoch,
          now,
          ttlMs,
        );
        if (!renewed) session.abort();
        else lease = renewed;
      } catch {
        session.abort();
      }
    }
    session.abort();
    signal.removeEventListener("abort", onAbort);
    await running;
    try {
      await options.backend.releaseLease(
        leaseName,
        options.nodeId,
        lease.epoch,
      );
    } catch {
      // Expiry is the recovery path when release cannot reach the shared backend.
    }
    if (taskError !== undefined && !signal.aborted) throw taskError;
  }
}

function selectOwner(
  key: string,
  members: ClusterMember[],
): ClusterMember | undefined {
  let owner: ClusterMember | undefined;
  let best = -1;
  for (const member of members) {
    const score = fnv1a(`${key}\0${member.nodeId}`);
    if (score > best) {
      best = score;
      owner = member;
    }
  }
  return owner;
}

function validateMember(member: ClusterMember): void {
  if (!member.nodeId || !Number.isFinite(member.lastSeenAt))
    throw new Error("invalid cluster member");
}

function validateLeaseInput(name: string, nodeId: string, ttlMs: number): void {
  if (!name || !nodeId || !Number.isFinite(ttlMs) || ttlMs <= 0)
    throw new Error("invalid lease parameters");
}

function safeName(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function fnv1a(value: string): number {
  let hash = 0x811c9dc5;
  for (const byte of Buffer.from(value)) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(finish, ms);
    const onAbort = () => {
      clearTimeout(timer);
      finish();
    };
    function done() {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }
    function finish() {
      done();
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface SharedQueueItem<T = unknown> {
  id: string;
  routingKey: string;
  payload: T;
  ownerNodeId: string;
  claimant?: string;
  expiresAt?: number;
}

/** Atomic shared queue contract; implementations must be shared by all participating nodes. */
export interface SharedQueueBackend {
  enqueue<T>(item: SharedQueueItem<T>): Promise<boolean>;
  claim<T>(
    ownerNodeId: string | undefined,
    claimant: string,
    now: number,
    ttlMs: number,
    limit?: number,
    eligible?: (item: SharedQueueItem<T>) => boolean,
  ): Promise<SharedQueueItem<T>[]>;
  ack(ownerNodeId: string, id: string, claimant: string): Promise<boolean>;
  nack(ownerNodeId: string, id: string, claimant: string): Promise<boolean>;
}

/** Process-local queue backend for deterministic development tests only. */
export class MemorySharedQueueBackend implements SharedQueueBackend {
  private readonly items = new Map<string, SharedQueueItem>();
  async enqueue<T>(item: SharedQueueItem<T>): Promise<boolean> {
    const key = item.id;
    if (this.items.has(key)) return false;
    this.items.set(key, structuredClone(item));
    return true;
  }
  async claim<T>(
    ownerNodeId: string | undefined,
    claimant: string,
    now: number,
    ttlMs: number,
    limit = 100,
    eligible?: (item: SharedQueueItem<T>) => boolean,
  ): Promise<SharedQueueItem<T>[]> {
    validateQueueClaim(claimant, now, ttlMs, limit);
    const result: SharedQueueItem<T>[] = [];
    for (const [key, item] of [...this.items].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      if (
        (ownerNodeId && item.ownerNodeId !== ownerNodeId) ||
        (item.claimant && (item.expiresAt ?? Infinity) > now) ||
        (eligible && !eligible(item as SharedQueueItem<T>))
      )
        continue;
      const claimed = { ...item, claimant, expiresAt: now + ttlMs };
      this.items.set(key, claimed);
      result.push(structuredClone(claimed) as SharedQueueItem<T>);
      if (result.length >= limit) break;
    }
    return result;
  }
  async ack(
    ownerNodeId: string,
    id: string,
    claimant: string,
  ): Promise<boolean> {
    const key = id,
      item = this.items.get(key);
    if (!item || item.ownerNodeId !== ownerNodeId || item.claimant !== claimant)
      return false;
    return this.items.delete(key);
  }
  async nack(
    ownerNodeId: string,
    id: string,
    claimant: string,
  ): Promise<boolean> {
    const key = id,
      item = this.items.get(key);
    if (!item || item.ownerNodeId !== ownerNodeId || item.claimant !== claimant)
      return false;
    this.items.set(key, { ...item, claimant: undefined, expiresAt: undefined });
    return true;
  }
}

/**
 * Durable atomic queue on a filesystem shared by nodes. Atomic directory creation
 * serializes mutations; use only storage with reliable shared mkdir/rename semantics.
 */
export class FileSharedQueueBackend implements SharedQueueBackend {
  private readonly lockPath: string;
  constructor(
    readonly directory: string,
    private readonly lockTimeoutMs = 10_000,
    private readonly staleLockMs = 60_000,
  ) {
    if (lockTimeoutMs <= 0 || staleLockMs <= lockTimeoutMs)
      throw new Error("invalid shared queue lock timeouts");
    this.lockPath = join(directory, ".shared-queue.lock");
  }
  async enqueue<T>(item: SharedQueueItem<T>): Promise<boolean> {
    validateQueueItem(item);
    return this.transaction(async () => {
      const path = this.itemPath(item.ownerNodeId, item.id);
      if (await this.readQueueItem(path)) return false;
      await replaceDurably(path, encodeFrame(item));
      return true;
    });
  }
  async claim<T>(
    ownerNodeId: string | undefined,
    claimant: string,
    now: number,
    ttlMs: number,
    limit = 100,
    eligible?: (item: SharedQueueItem<T>) => boolean,
  ): Promise<SharedQueueItem<T>[]> {
    validateQueueClaim(claimant, now, ttlMs, limit);
    return this.transaction(async () => {
      const found: SharedQueueItem<T>[] = [];
      for (const filename of await readdir(this.directory)) {
        if (!filename.endsWith(".item")) continue;
        const path = join(this.directory, filename);
        const item = await this.readQueueItem<T>(path);
        if (
          !item ||
          (ownerNodeId && item.ownerNodeId !== ownerNodeId) ||
          (item.claimant && (item.expiresAt ?? Infinity) > now) ||
          (eligible && !eligible(item))
        )
          continue;
        const claimed = { ...item, claimant, expiresAt: now + ttlMs };
        await replaceDurably(path, encodeFrame(claimed));
        found.push(claimed);
        if (found.length >= limit) break;
      }
      return found;
    });
  }
  async ack(
    ownerNodeId: string,
    id: string,
    claimant: string,
  ): Promise<boolean> {
    return this.transaction(async () => {
      const path = this.itemPath(ownerNodeId, id),
        item = await this.readQueueItem(path);
      if (
        !item ||
        item.ownerNodeId !== ownerNodeId ||
        item.claimant !== claimant
      )
        return false;
      await rm(path, { force: true });
      return true;
    });
  }
  async nack(
    ownerNodeId: string,
    id: string,
    claimant: string,
  ): Promise<boolean> {
    return this.transaction(async () => {
      const path = this.itemPath(ownerNodeId, id),
        item = await this.readQueueItem(path);
      if (
        !item ||
        item.ownerNodeId !== ownerNodeId ||
        item.claimant !== claimant
      )
        return false;
      await replaceDurably(
        path,
        encodeFrame({ ...item, claimant: undefined, expiresAt: undefined }),
      );
      return true;
    });
  }
  private async readQueueItem<T>(
    path: string,
  ): Promise<SharedQueueItem<T> | undefined> {
    try {
      const records = decodeFrames<SharedQueueItem<T>>(await readFile(path));
      if (records.length !== 1) throw new Error("invalid shared queue record");
      return records[0];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }
  private itemPath(_owner: string, id: string): string {
    return join(this.directory, `${safeName(id)}.item`);
  }
  private async transaction<T>(operation: () => Promise<T>): Promise<T> {
    await mkdir(this.directory, { recursive: true, mode: 0o750 });
    const token = randomUUID();
    const deadline = Date.now() + this.lockTimeoutMs;
    while (true) {
      try {
        await mkdir(this.lockPath, { mode: 0o700 });
        await writeFile(join(this.lockPath, "owner"), token, { mode: 0o600 });
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        try {
          const info = await stat(this.lockPath);
          if (Date.now() - info.mtimeMs > this.staleLockMs) {
            const quarantine = `${this.lockPath}.stale-${randomUUID()}`;
            try {
              await rename(this.lockPath, quarantine);
              await rm(quarantine, { recursive: true, force: true });
            } catch (moveError) {
              const code = (moveError as NodeJS.ErrnoException).code;
              if (code !== "ENOENT" && code !== "EEXIST") throw moveError;
            }
            continue;
          }
        } catch (statError) {
          if ((statError as NodeJS.ErrnoException).code !== "ENOENT")
            throw statError;
        }
        if (Date.now() >= deadline)
          throw new Error("timed out acquiring shared queue lock");
        await delay(10);
      }
    }
    try {
      return await operation();
    } finally {
      try {
        const owner = await readFile(join(this.lockPath, "owner"), "utf8");
        if (owner === token)
          await rm(this.lockPath, { recursive: true, force: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }
}

/** Routes by deterministic owner at enqueue/claim time; membership changes enable failover. */
export class SharedUpdateQueue {
  constructor(
    private readonly coordinator: ClusterCoordinator,
    private readonly backend: SharedQueueBackend,
  ) {}
  async enqueue<T>(
    id: string,
    routingKey: string,
    payload: T,
    now = Date.now(),
  ): Promise<boolean> {
    if (!id || !routingKey) return false;
    const owner = await this.coordinator.owner(routingKey, now);
    return owner
      ? this.backend.enqueue({
          id,
          routingKey,
          payload,
          ownerNodeId: owner.nodeId,
        })
      : false;
  }
  async claim<T>(
    now = Date.now(),
    ttlMs = 30_000,
    limit = 100,
  ): Promise<SharedQueueItem<T>[]> {
    const members = await this.coordinator.members(now);
    const localId = this.coordinator.nodeId;
    return this.backend.claim<T>(
      undefined,
      localId,
      now,
      ttlMs,
      limit,
      (item) => selectOwner(item.routingKey, members)?.nodeId === localId,
    );
  }
  ack(item: SharedQueueItem): Promise<boolean> {
    return this.backend.ack(item.ownerNodeId, item.id, this.coordinator.nodeId);
  }
  nack(item: SharedQueueItem): Promise<boolean> {
    return this.backend.nack(
      item.ownerNodeId,
      item.id,
      this.coordinator.nodeId,
    );
  }
}

function validateQueueItem(item: SharedQueueItem): void {
  if (!item.id || !item.routingKey || !item.ownerNodeId)
    throw new Error("invalid shared queue item");
}
function validateQueueClaim(
  claimant: string,
  now: number,
  ttlMs: number,
  limit: number,
): void {
  if (
    !claimant ||
    !Number.isFinite(now) ||
    !Number.isFinite(ttlMs) ||
    ttlMs <= 0 ||
    !Number.isSafeInteger(limit) ||
    limit <= 0
  )
    throw new Error("invalid shared queue claim parameters");
}
