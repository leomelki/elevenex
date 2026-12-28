/** Input arrives in the order the person made it: one operation at a time, and
 * only a few waiting. More than that means the page does not keep up. */
export class InputLane {
  private readonly queue: { run(): Promise<void>; reject(error: Error): void }[] = [];
  private running = false;
  private disposed = false;
  private readonly waiters = new Set<() => void>();

  constructor(
    private readonly capacity = 8,
    private readonly onIdle?: () => void,
  ) {}

  get idle(): boolean {
    return !this.running && !this.queue.length;
  }

  enqueue<T>(operation: () => Promise<T>): Promise<T> {
    if (this.disposed) return Promise.reject(new Error('Browser input stopped'));
    if (this.queue.length + Number(this.running) >= this.capacity)
      return Promise.reject(new Error('Browser input capacity reached'));
    return new Promise<T>((resolve, reject) => {
      this.queue.push({ reject, run: () => operation().then(resolve, reject) });
      // Not at once: the caller may still have something to do in this turn.
      queueMicrotask(() => void this.drain());
    });
  }

  settled(): Promise<void> {
    return this.idle ? Promise.resolve() : new Promise(resolve => this.waiters.add(resolve));
  }

  destroy(): void {
    this.disposed = true;
    for (const job of this.queue.splice(0)) job.reject(new Error('Browser input stopped'));
    this.notifyIdle();
  }

  private async drain(): Promise<void> {
    if (this.running) return;
    for (let job = this.queue.shift(); job; job = this.queue.shift()) {
      this.running = true;
      await job.run();
      this.running = false;
    }
    this.notifyIdle();
  }

  private notifyIdle(): void {
    if (!this.idle) return;
    for (const resolve of this.waiters) resolve();
    this.waiters.clear();
    this.onIdle?.();
  }
}
