export type ScheduledTask = {
  everyMs: number;
  run: (signal: AbortSignal) => Promise<unknown> | unknown;
};

/** Process-local repeating task scheduler; tasks first run after one interval. */
export class IntervalScheduler {
  private readonly tasks: ScheduledTask[] = [];
  private controller?: AbortController;
  private parentSignal?: AbortSignal;
  private stopFromParent?: () => void;
  private stopping?: Promise<void>;
  private timers: ReturnType<typeof setInterval>[] = [];
  private active = new Set<Promise<void>>();

  add(task: ScheduledTask): void {
    if (
      Number.isFinite(task.everyMs) &&
      task.everyMs > 0 &&
      typeof task.run === "function"
    )
      this.tasks.push(task);
  }

  start(parentSignal?: AbortSignal): void {
    if (this.controller || this.stopping) return;
    const controller = new AbortController();
    this.controller = controller;
    const stopFromParent = () => void this.stop();
    if (parentSignal?.aborted) {
      void this.stop();
      return;
    }
    this.parentSignal = parentSignal;
    this.stopFromParent = stopFromParent;
    parentSignal?.addEventListener("abort", stopFromParent, { once: true });
    for (const task of this.tasks) {
      let running = false;
      const timer = setInterval(() => {
        if (running || controller.signal.aborted) return;
        running = true;
        const work = Promise.resolve()
          .then(() => task.run(controller.signal))
          .catch(() => undefined)
          .then(() => {
            running = false;
            this.active.delete(work);
          });
        this.active.add(work);
      }, task.everyMs);
      this.timers.push(timer);
    }
  }

  async stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    const controller = this.controller;
    if (!controller) return;
    this.controller = undefined;
    if (this.parentSignal && this.stopFromParent)
      this.parentSignal.removeEventListener("abort", this.stopFromParent);
    this.parentSignal = undefined;
    this.stopFromParent = undefined;
    controller.abort();
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
    const stopping = Promise.all([...this.active]).then(() => undefined);
    this.stopping = stopping;
    try {
      await stopping;
    } finally {
      if (this.stopping === stopping) this.stopping = undefined;
    }
  }
}
