import { ConflictException } from '@nestjs/common';
import type { ChangeReviewService } from '../git/change-review.service.js';
import type { ChangeReviewScope, ChangeReviewSummary } from '../git/change-review.types.js';
import { changeReviewRevision } from '../git/change-review-revision.js';
import { GitByteLru, GitCacheBudget } from '../git/git-cache.js';

interface Snapshot { readonly revision: string; readonly summary: ChangeReviewSummary }

/** Filter and page an open comparison without issuing another repository status scan. */
export class ReviewSnapshots {
  private readonly cache = new GitByteLru<Snapshot>(new GitCacheBudget(12 * 1024 * 1024));
  private readonly pending = new Map<string, Promise<Snapshot>>();
  private closed = false;

  constructor(private readonly review: ChangeReviewService) {}

  async read(id: number, path: string, comparison: ChangeReviewScope, forceLoad: boolean, startingCommit?: string | null, expected?: string): Promise<Snapshot> {
    const key = JSON.stringify([id, path, comparison, forceLoad, startingCommit]);
    const cached = expected ? this.cache.get(key) : undefined;
    if (cached && cached.revision === expected) return cached;
    let pending = this.pending.get(key);
    if (!pending) {
      pending = this.review.getSummary(path, comparison, false, forceLoad, startingCommit).then(summary => {
        const revision = changeReviewRevision(comparison, summary, summary.worktreeFingerprint);
        const snapshot = { revision, summary };
        if (!this.closed) this.cache.set(key, snapshot);
        return snapshot;
      }).finally(() => this.pending.delete(key));
      this.pending.set(key, pending);
    }
    const snapshot = await pending;
    if (expected && expected !== snapshot.revision) throw new ConflictException('Refresh the changes review.');
    return snapshot;
  }

  close(): void { this.closed = true; this.cache.clear(); this.pending.clear(); }
}
