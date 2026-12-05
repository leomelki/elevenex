import type { ListRange } from '@angular/cdk/collections';

/** Unmeasured files reserve about the height of a small diff. The surrounding
 * CSS gap is accounted for separately, including when the panel changes width. */
export const ESTIMATED_DIFF_HEIGHT = 160;

export interface DiffStreamWindow extends ListRange {
  readonly before: number;
  readonly after: number;
}

/** Variable-height offsets for the continuous diff stream. A sparse Fenwick
 * tree sums measured corrections in logarithmic time, including on thumb drags. */
export class DiffStreamLayout {
  private readonly measured = new Map<number, number>();
  private readonly sums = new Map<number, number>();

  constructor(readonly count: number) {}

  measure(index: number, height: number): void {
    if (height <= 0 || index < 0 || index >= this.count) return;
    const change = height - (this.measured.get(index) ?? ESTIMATED_DIFF_HEIGHT);
    if (Math.abs(change) < .25) return;
    this.measured.set(index, height);
    for (let node = index + 1; node <= this.count; node += node & -node) {
      this.sums.set(node, (this.sums.get(node) ?? 0) + change);
    }
  }

  offset(index: number, gap: number): number {
    let offset = index * (ESTIMATED_DIFF_HEIGHT + gap);
    for (let node = index; node > 0; node -= node & -node) offset += this.sums.get(node) ?? 0;
    return offset;
  }

  private indexAt(top: number, gap: number): number {
    let low = 0, high = this.count;
    while (low + 1 < high) {
      const mid = Math.floor((low + high) / 2);
      if (this.offset(mid, gap) <= top) low = mid;
      else high = mid;
    }
    return low;
  }

  window(top: number, height: number, gap: number): DiffStreamWindow {
    const first = this.indexAt(top, gap);
    const last = this.indexAt(top + height, gap);
    // At most a few extra cards, even when a long run of viewed files is folded.
    const start = Math.max(0, first - 3);
    const end = Math.min(this.count, last + 4);
    return { start, end, before: this.offset(start, gap), after: this.offset(this.count, gap) - this.offset(end, gap) };
  }
}
