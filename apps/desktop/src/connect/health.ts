import { performance } from "node:perf_hooks";

export function retryDelay(attempt: number) {
  // Keep the first retry quick. Even repeated failures should not leave a
  // laptop waiting tens of seconds once its route comes back.
  return (
    Math.min(8000, 250 * 2 ** Math.min(attempt, 6)) * (0.75 + Math.random() / 2)
  );
}

/** Probe a quiet connection rather than timing out a productive long poll.
 * A route change accelerates the probe, but never kills a healthy socket.
 */
export class LinkHealth {
  private timer?: ReturnType<typeof setTimeout>;
  private sent?: number;
  private serial = 0;
  private rtt = 550;
  private active = false;
  private observed = 0;
  private closed = false;
  constructor(
    private readonly ping: (id: number) => void,
    private readonly lost: () => void,
    private readonly bytesRead?: () => number,
  ) {
    this.schedule();
  }
  private schedule(delay = this.active ? 1500 : 10000) {
    clearTimeout(this.timer);
    if (!this.closed) this.timer = setTimeout(() => this.check(), delay);
  }
  private check() {
    if (this.closed) return;
    if (this.sent !== undefined) {
      // A partial frame on a very slow link is progress too. A single
      // transport ping cannot extend the window.
      const bytes = this.bytesRead?.() ?? 0;
      if (bytes - this.observed >= 256) {
        this.observed = bytes;
        this.schedule(3200);
        return;
      }
      this.lost();
      return;
    }
    this.observed = this.bytesRead?.() ?? 0;
    this.sent = performance.now();
    this.serial = (this.serial + 1) >>> 0;
    this.schedule(Math.max(3200, Math.min(12000, this.rtt * 5 + 500)));
    try {
      this.ping(this.serial);
    } catch {
      this.lost();
    }
  }
  activity(active: boolean) {
    if (active === this.active) return;
    this.active = active;
    if (this.sent === undefined) this.schedule();
  }
  received(echo?: number) {
    if (echo !== undefined && (echo !== this.serial || this.sent === undefined))
      return;
    if (this.sent !== undefined && echo !== undefined) {
      const ms = performance.now() - this.sent;
      this.rtt = Math.max(ms, 0.75 * this.rtt + ms * 0.25);
    }
    this.sent = undefined;
    this.schedule();
  }
  legacyTransfer() {
    this.sent = undefined;
    this.schedule(30000);
  }
  probe() {
    if (this.closed) return;
    this.sent = undefined;
    this.check();
  }
  stop() {
    this.closed = true;
    clearTimeout(this.timer);
  }
}
