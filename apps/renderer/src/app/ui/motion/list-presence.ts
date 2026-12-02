import { afterRenderEffect, DestroyRef, linkedSignal, WritableSignal } from '@angular/core';

export interface ListRow<T> {
  readonly key: string;
  readonly value: T;
  readonly present: boolean;
  readonly entering: boolean;
}

/** Keep removed identities in their old gaps until Fold closes. A key that
 * returns during its exit revives the same component and its local state. */
export function retainListRows<T>(values: readonly T[], previous: readonly ListRow<T>[], keyOf: (value: T) => string, animate: boolean): readonly ListRow<T>[] {
  if (previous.length === values.length && previous.every((row, index) =>
    row.present && row.value === values[index] && row.key === keyOf(row.value) && (animate || !row.entering))) return previous;
  if (!animate) return values.map(value => ({ key: keyOf(value), value, present: true, entering: false }));

  const removed = new Map(previous.map(row => [row.key, row]));
  const current = values.map(value => {
    const key = keyOf(value);
    const row = removed.get(key);
    removed.delete(key);
    if (row?.present && row.value === value) return row;
    return { key, value, present: true, entering: row ? row.entering : true };
  });
  if (!removed.size) return current;
  const before = new Map<string, ListRow<T>[]>();
  let next = '';
  for (let index = previous.length - 1; index >= 0; index--) {
    const row = previous[index]!;
    if (!removed.has(row.key)) next = row.key;
    else {
      const group = before.get(next) ?? [];
      group.push(row.present ? { ...row, present: false, entering: false } : row);
      before.set(next, group);
    }
  }
  return current.flatMap(row => [...(before.get(row.key) ?? []).reverse(), row])
    .concat((before.get('') ?? []).reverse());
}

/** Owned by a list component; Fold supplies geometry/ink transitions.
 * One frame and one fallback timer per list, never one timer per row. */
export class ListPresence<T> {
  readonly rows: WritableSignal<readonly ListRow<T>[]>;
  private readonly media = matchMedia('(prefers-reduced-motion: reduce)');
  private frame?: number;
  private cleanup?: ReturnType<typeof setTimeout>;
  private cleanupAt = Infinity;
  private readonly deadlines = new Map<string, number>();

  constructor(source: () => readonly T[], keyOf: (value: T) => string, host: HTMLElement, destroy: DestroyRef) {
    this.rows = linkedSignal<readonly T[], readonly ListRow<T>[]>({
      source,
      computation: (values, previous) => retainListRows(values, previous?.value ?? [], keyOf, !!previous && !this.media.matches),
    });
    const finish = () => {
      if (!this.media.matches) return;
      if (this.frame !== undefined) cancelAnimationFrame(this.frame);
      this.frame = undefined;
      this.scheduleCleanup(Infinity);
      this.deadlines.clear();
      this.rows.update(rows => rows.filter(row => row.present).map(row => ({ ...row, entering: false })));
    };
    this.media.addEventListener('change', finish);
    afterRenderEffect(() => {
      const rows = this.rows();
      if (rows.some(row => row.entering) && this.frame === undefined) {
        // Establish the closed track before opening it on the next frame.
        // The initial list already starts open, so history never animates.
        this.frame = requestAnimationFrame(() => {
          this.frame = undefined;
          this.rows.update(current => current.map(row => row.entering ? { ...row, entering: false } : row));
        });
      }
      let next = Infinity;
      let fallback: number | undefined;
      for (const row of rows) {
        if (row.present) {
          this.deadlines.delete(row.key);
          continue;
        }
        let deadline = this.deadlines.get(row.key);
        if (deadline === undefined) {
          // Hidden and zero-height rows can finish without a transition event.
          fallback ??= performance.now() + (parseFloat(getComputedStyle(host).getPropertyValue('--dur-base')) || 200) + 64;
          deadline = fallback;
          this.deadlines.set(row.key, deadline);
        }
        next = Math.min(next, deadline);
      }
      this.scheduleCleanup(next);
    });
    destroy.onDestroy(() => {
      if (this.frame !== undefined) cancelAnimationFrame(this.frame);
      clearTimeout(this.cleanup);
      this.media.removeEventListener('change', finish);
    });
  }

  settled(key: string, event: TransitionEvent): void {
    if (event.target !== event.currentTarget || event.propertyName !== 'grid-template-rows' || !this.deadlines.has(key)) return;
    // Chromium dispatches one transitionend per fold. Share one removal pass
    // across the batch and ignore ordinary opens/closes of rows still present.
    this.deadlines.set(key, 0);
    this.scheduleCleanup(0);
  }

  private scheduleCleanup(next: number): void {
    if (this.cleanupAt === next) return;
    clearTimeout(this.cleanup);
    this.cleanupAt = next;
    if (!Number.isFinite(next)) return;
    this.cleanup = setTimeout(() => {
      this.cleanupAt = Infinity;
      const now = performance.now();
      let remaining = Infinity;
      const expired = new Set<string>();
      for (const [key, deadline] of this.deadlines) {
        if (deadline > now) remaining = Math.min(remaining, deadline);
        else {
          this.deadlines.delete(key);
          expired.add(key);
        }
      }
      if (expired.size) this.rows.update(rows => rows.filter(row => row.present || !expired.has(row.key)));
      this.scheduleCleanup(remaining);
    }, Math.max(0, next - performance.now()));
  }
}
