import { Injectable } from '@angular/core';
import type { ReviewSource } from './review-reader';

/** Revisit an unchanged comparison without retaining its diff, file contents or request owner. */
@Injectable()
export class ReviewViewedFiles {
  private readonly snapshots = new Map<string, ReadonlyMap<string, string | undefined>>();
  key({ target, comparison, evidence }: ReviewSource, revision: string): string {
    return JSON.stringify([target.scopeId, target.taskId, comparison,
      'turnId' in target && comparison === 'turn' ? [target.sessionId, target.turnId, evidence] : null, revision]);
  }
  read(key: string): ReadonlyMap<string, string | undefined> { return this.snapshots.get(key) ?? new Map(); }
  save(key: string, viewed: ReadonlyMap<string, string | undefined>): void {
    this.snapshots.delete(key);
    if (!viewed.size || viewed.size > 32_768) return;
    this.snapshots.set(key, viewed);
    let paths = 0;
    for (const [id, snapshot] of [...this.snapshots].reverse()) {
      paths += snapshot.size;
      if (paths > 32_768) this.snapshots.delete(id);
    }
    if (this.snapshots.size > 12) this.snapshots.delete(this.snapshots.keys().next().value!);
  }
}
