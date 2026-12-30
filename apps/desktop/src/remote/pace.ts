const LEAST = 64 * 1024;
const MOST = 8 * 1024 * 1024;
const REMEASURE = 10_000;

/**
 * How much may be on its way to the other side at once: twice what fits on the
 * way there and back, measured. More would only wait in pipes and in the
 * network, and whatever a person types would wait behind it.
 *
 * `apps/engine/crates/remote/src/pace.rs` is the same for the other direction
 * and explains it.
 */
export class Pace {
  private sentBytes = 0;
  private confirmedBytes = 0;
  /** Where each packet ends, when it left and what had been confirmed by then. */
  private packets: { readonly end: number; readonly left: number; readonly before: number }[] = [];
  private way?: { readonly time: number; readonly seen: number };
  /** Bytes per millisecond: the best of this period, and of the one before it. */
  private rates: [number, number] = [0, 0];
  private period?: number;
  private emptying = false;
  private outdated = false;
  private filling?: number;

  get flying(): number { return this.sentBytes - this.confirmedBytes; }

  /** Whether it is time to let the way run empty. True once: the other side has to be asked for what it did not confirm yet. */
  runsOut(now: number): boolean {
    if (!this.way || now - this.way.seen <= REMEASURE || this.emptying) return false;
    this.emptying = true;
    return this.flying > 0;
  }

  room(now: number): number {
    if (this.emptying && this.flying) return 0;
    return Math.max(0, this.window(now) - this.flying);
  }

  window(now: number): number {
    if (!this.way) return LEAST;
    const times = this.filling !== undefined && now - this.filling > this.way.time ? 2 : 1;
    return Math.min(MOST, Math.max(LEAST, times * Math.max(...this.rates) * this.way.time));
  }

  sent(bytes: number, now: number): void {
    if (!this.flying) {
      this.filling = now;
      if (this.emptying) { this.emptying = false; this.outdated = true; }
    }
    this.sentBytes += bytes;
    this.packets.push({ end: this.sentBytes, left: now, before: this.confirmedBytes });
  }

  /** The other side has this many more bytes, and waited so long before it said so. */
  confirmed(bytes: number, late: number, now: number): void {
    this.confirmedBytes += bytes;
    if (this.confirmedBytes > this.sentBytes) throw new Error('More has arrived than was sent');
    const arrived = this.packets.findIndex(packet => packet.end > this.confirmedBytes);
    const done = this.packets.splice(0, arrived < 0 ? this.packets.length : arrived);
    const last = done.at(-1);
    if (!last) return;
    const time = Math.max(0.05, now - last.left - late);
    if (!this.way || this.outdated || time <= this.way.time) { this.way = { time, seen: now }; this.outdated = false; }
    if (this.period === undefined || now - this.period > Math.max(1000, this.way.time * 10)) {
      this.period = now;
      this.rates = [0, this.rates[0]];
    }
    this.rates[0] = Math.max(this.rates[0], (this.confirmedBytes - last.before) / time);
  }
}
