import { createHash } from 'node:crypto';
import type { ChangeReviewScope, ChangeReviewSummary } from './change-review.types.js';

type ComparisonRefs = Pick<ChangeReviewSummary, 'branch' | 'headSha' | 'baseRef' | 'baseSha' | 'mergeBaseSha'>;

/** Match paged desktop reads to the same comparison, including the observed index/worktree. */
export function changeReviewRevision(scope: ChangeReviewScope, base: ComparisonRefs, fingerprint: string): string {
  return createHash('sha256').update(JSON.stringify([
    scope, base.branch, base.headSha, base.baseRef, base.baseSha, base.mergeBaseSha, fingerprint,
  ])).digest('hex');
}
