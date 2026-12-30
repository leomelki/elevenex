import { Injectable, inject } from '@angular/core';
import type { BackendResult, CodeTarget, SessionChatChangesPage, SessionChatChangeSource, TaskReviewComparison,
  TaskReviewContextRead, TaskReviewFile, TaskReviewFilePage } from '@elevenex/shared';
import { BACKEND_API, ELEVENEX_BRIDGE } from '../backend/backend-client.service';
import { SessionChatClient } from '../backend/session-chat-client.service';

export interface ChatReviewTarget extends CodeTarget {
  readonly sessionId: number;
  readonly turnId: string;
  readonly path?: string;
}
export type ReviewTarget = CodeTarget | ChatReviewTarget;
export type ReviewComparison = TaskReviewComparison | 'turn';
export interface ReviewPage extends Omit<SessionChatChangesPage, 'turnId' | 'files'> {
  readonly head?: string | null;
  readonly turnId?: string;
  readonly files: readonly TaskReviewFile[];
  readonly description?: string;
  /** The first answer was quick: ask for the whole one, see `TaskReviewPage`. */
  readonly unsettled?: boolean;
  readonly tooMany?: number;
}
export interface ReviewSource {
  readonly target: ReviewTarget;
  readonly comparison: ReviewComparison;
  readonly evidence: SessionChatChangeSource;
}
type ReviewContent = NonNullable<SessionChatChangesPage['content']> & Partial<Pick<TaskReviewFilePage, 'notice' | 'fileRevision' | 'gaps'>>;

const disconnected = { ok: false, error: { code: 'transport', message: 'Could not load changes from the task machine.' } } as const;

@Injectable()
export class ReviewReader {
  private readonly chat = inject(SessionChatClient);
  readonly bridge = inject(ELEVENEX_BRIDGE);
  private readonly api = inject(BACKEND_API);

  async list(source: ReviewSource, requestId: string, offset: number, query?: string, path?: string, revision?: string, exact = false): Promise<BackendResult<ReviewPage>> {
    const { target, comparison } = source;
    if (comparison === 'turn') {
      if (!('turnId' in target)) return disconnected;
      return this.chat.changes(target.scopeId, { ...target, requestId, offset, source: source.evidence, path, query, revision });
    }
    try {
      const result = await this.api.taskReviewList(target.scopeId, {
        taskId: target.taskId, comparison, requestId, offset, query, revision, exact,
      });
      if (!result?.ok) return result ?? disconnected;
      const page = result.value;
      const branch = page.branch || 'Detached HEAD';
      const base = page.base && /^[a-f0-9]{40,64}$/.test(page.base) ? 'Task start ' + page.base.slice(0, 8) : page.base ?? 'HEAD';
      const description = comparison === 'branch' ? `${base} → ${branch} (working tree)` : comparison === 'last-commit'
        ? [branch, page.head?.slice(0, 8)].filter(Boolean).join(' · ') : branch;
      return { ok: true, value: { ...page, content: null, description, unsettled: page.settling || !!page.uncounted } };
    } catch { return disconnected; }
  }

  async file(source: ReviewSource, requestId: string, page: ReviewPage, path: string, offset: number, forceFileLoad: boolean, fileRevision?: string, context?: TaskReviewContextRead): Promise<BackendResult<ReviewContent>> {
    const { target, comparison } = source;
    if (comparison === 'turn') {
      if (context || !('turnId' in target)) return disconnected;
      const result = await this.chat.changes(target.scopeId, { ...target, requestId, offset: page.offset,
        path, lineOffset: offset, revision: page.revision, source: source.evidence });
      if (!result.ok) return result;
      const { content, revision } = result.value;
      if (!content || content.path !== path || revision !== page.revision) return disconnected;
      return { ok: true, value: content };
    }
    try {
      return await this.api.taskReviewFile(target.scopeId, { taskId: target.taskId, comparison, requestId, path,
        offset, revision: page.revision, forceFileLoad, fileRevision, context }) ?? disconnected;
    } catch { return disconnected; }
  }

  cancel(source: ReviewSource, id: string): void {
    if (source.comparison === 'turn') this.chat.cancel(source.target.scopeId, id);
    else void this.api.taskReviewCancel(source.target.scopeId, id).catch(() => undefined);
  }
}
