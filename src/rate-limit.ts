export type RateLimitSleep = (
  milliseconds: number,
  signal?: AbortSignal,
) => Promise<void>;

function abortError(): DOMException {
  return new DOMException("The operation was aborted", "AbortError");
}

function sleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(finish, milliseconds);
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(abortError());
    };
    function finish() {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** FIFO, per-process pacing for outbound Telegram Bot API calls. */
export class RequestRateLimiter {
  private nextRequestAt = 0;
  private tail: Promise<void> = Promise.resolve();

  constructor(
    private readonly intervalMs: number,
    private readonly now: () => number = Date.now,
    private readonly delay: RateLimitSleep = sleep,
  ) {
    if (!Number.isFinite(intervalMs) || intervalMs < 0)
      throw new RangeError(
        "request interval must be a finite non-negative number",
      );
  }

  async wait(signal?: AbortSignal): Promise<void> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      if (signal?.aborted) throw abortError();
      const current = this.now();
      if (!Number.isFinite(current))
        throw new Error("request rate-limit clock returned a non-finite value");
      const waitMs = Math.max(0, this.nextRequestAt - current);
      if (waitMs > 0) await this.delay(waitMs, signal);
      if (signal?.aborted) throw abortError();
      const dispatchedAt = this.now();
      if (!Number.isFinite(dispatchedAt))
        throw new Error("request rate-limit clock returned a non-finite value");
      this.nextRequestAt = dispatchedAt + this.intervalMs;
    } finally {
      release();
    }
  }
}
