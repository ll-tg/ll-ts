export type UpdateReservation = {
  accepted: boolean;
  committed: boolean;
};

export type UpdateDeduplicatorOptions = {
  windowMs?: number;
  maxEntries?: number;
  now?: () => number;
  onEviction?: () => void;
};

/** Bounded, process-local update-id deduplication for webhook admission. */
export class UpdateDeduplicator {
  private readonly seen = new Map<number, number>();
  private readonly pending = new Map<number, number>();
  private readonly windowMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly onEviction?: () => void;

  constructor(options: UpdateDeduplicatorOptions = {}) {
    this.windowMs = options.windowMs ?? 10 * 60 * 1000;
    this.maxEntries = options.maxEntries ?? 100_000;
    this.now = options.now ?? Date.now;
    this.onEviction = options.onEviction;
    if (!Number.isSafeInteger(this.windowMs) || this.windowMs <= 0)
      throw new RangeError("dedup windowMs must be a positive safe integer");
    if (!Number.isSafeInteger(this.maxEntries) || this.maxEntries <= 0)
      throw new RangeError("dedup maxEntries must be a positive safe integer");
  }

  reserve(id: number): UpdateReservation {
    if (!Number.isSafeInteger(id) || id <= 0)
      return { accepted: true, committed: false };
    const now = this.now();
    if (!Number.isFinite(now))
      throw new Error("dedup clock returned a non-finite value");
    this.prune(now);
    if (this.seen.has(id)) return { accepted: true, committed: true };
    if (this.pending.has(id)) return { accepted: false, committed: false };
    if (this.pending.size >= this.maxEntries)
      return { accepted: false, committed: false };
    if (this.seen.size >= this.maxEntries) this.evictOldest();
    this.pending.set(id, now);
    return { accepted: true, committed: false };
  }

  commit(id: number): void {
    if (!Number.isSafeInteger(id) || id <= 0) return;
    const now = this.now();
    if (!Number.isFinite(now))
      throw new Error("dedup clock returned a non-finite value");
    this.pending.delete(id);
    this.prune(now);
    if (this.seen.size >= this.maxEntries) this.evictOldest();
    this.seen.set(id, now);
  }

  forget(id: number): void {
    this.pending.delete(id);
    this.seen.delete(id);
  }

  private prune(now: number): void {
    for (const [id, acceptedAt] of this.seen)
      if (now - acceptedAt > this.windowMs) this.seen.delete(id);
    for (const [id, reservedAt] of this.pending)
      if (now - reservedAt > this.windowMs) this.pending.delete(id);
  }

  private evictOldest(): void {
    let oldestId: number | undefined;
    let oldestAt = Number.POSITIVE_INFINITY;
    for (const [id, acceptedAt] of this.seen) {
      if (acceptedAt < oldestAt) {
        oldestId = id;
        oldestAt = acceptedAt;
      }
    }
    if (oldestId !== undefined && this.seen.delete(oldestId))
      this.onEviction?.();
  }
}
