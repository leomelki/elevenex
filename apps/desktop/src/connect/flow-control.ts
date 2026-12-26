import { performance } from "node:perf_hooks";

/** End-to-end credits. A successful socket write only means that the bytes
 * reached the local kernel, not that they cleared the slow leg of the relay.
 * Each window has one producer. Chat pages use a fixed two-page limit;
 * large replies adapt the number of unacknowledged chunks to the peer. */
export class CreditWindow {
  private readonly sent: number[] = [];
  private wake?: () => void;
  constructor(
    private capacity: number,
    private readonly maximum = capacity,
  ) {}
  grant() {
    const at = this.sent.shift();
    if (at === undefined) throw Error("Invalid credit");
    if (this.maximum > 2) {
      const elapsed = performance.now() - at;
      if (elapsed > 700)
        this.capacity = Math.max(2, Math.floor(this.capacity / 2));
      else if (elapsed < 250)
        this.capacity = Math.min(this.maximum, this.capacity + 1);
    }
    if (this.sent.length < this.capacity) this.wake?.();
  }
  async take(signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.sent.length >= this.capacity) {
      await new Promise<void>((resolve, reject) => {
        const done = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          this.wake = undefined;
          if (signal.aborted || this.sent.length >= this.capacity)
            reject(Error("Credit expired"));
          else resolve();
        };
        const timer = setTimeout(done, 60000);
        this.wake = done;
        signal.addEventListener("abort", done, { once: true });
      });
    }
    signal.throwIfAborted();
    this.sent.push(performance.now());
  }
}
