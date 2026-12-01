import { signal } from '@angular/core';
import { TASK_REVIEW_CONTEXT_LINES, type TaskReviewFilePage } from '@elevenex/shared';
import { MAX_EXPANDED_CONTEXT_LINES, type DiffContextGap, type DiffFileContent, type DiffFileRequest, type DiffGapRequest } from '../views';
import { reviewHunks } from './review-content';
import type { ReviewPage, ReviewReader, ReviewSource } from './review-reader';

interface FileCursor {
  offset: number;
  next: number | null;
  previous: number[];
  forced: boolean;
  fileRevision?: string;
  retry?: number;
}

/** One metadata page owns its file reads. Keep at most three in flight and sixteen rendered windows. */
export class ReviewFileWindows {
  readonly contents = signal<readonly DiffFileContent[]>([]);
  private readonly pending = new Map<string, string>();
  private readonly cursors = new Map<string, FileCursor>();
  private queue: Array<DiffFileRequest | DiffGapRequest> = [];
  private source?: ReviewSource;
  private page?: ReviewPage;
  private generation = 0;

  constructor(private readonly reader: Pick<ReviewReader, 'file' | 'cancel'>, private readonly reveal: (path: string) => void) {}

  stop(): void {
    this.generation++;
    if (this.source) for (const id of this.pending.values()) this.reader.cancel(this.source, id);
    this.pending.clear();
    this.queue = [];
  }

  reset(): void {
    this.stop();
    this.source = undefined;
    this.page = undefined;
    this.cursors.clear();
    this.contents.set([]);
  }

  open(source: ReviewSource, page: ReviewPage): void {
    this.source = source;
    this.page = page;
    if (page.content) {
      this.cursors.set(page.content.path, { offset: 0, next: page.content.nextOffset, previous: [], forced: false });
      this.apply(page.content, page.revision, 0);
    }
  }

  request(request: DiffFileRequest): void {
    if (request.mode !== 'changes' || !this.page || this.page.revision !== request.rev ||
        !this.page.files.some(file => file.path === request.fileId) || this.pending.has(request.fileId) ||
        this.queue.some(item => item.fileId === request.fileId)) return;
    if ((request.reason === 'visible' || request.reason === 'selected') && this.contents().some(item => item.fileId === request.fileId)) return;
    if (request.reason === 'visible') this.queue.push(request);
    else this.queue.unshift(request);
    this.pump();
  }

  gap(intent: DiffGapRequest): void {
    const content = this.contents().find(item => item.fileId === intent.fileId && item.rev === intent.rev);
    const gap = content?.hunks?.find(hunk => hunk.gap?.row === intent.row)?.gap;
    if (!content || !gap || gap.pending || !this.cursors.get(intent.fileId)?.fileRevision) return;
    if (intent.action === 'hide') {
      this.updateGap(content, { row: gap.row, placement: gap.placement,
        remaining: gap.remaining + gap.start.length + gap.end.length, start: [], end: [] });
      return;
    }
    if (!gap.remaining || this.pending.has(intent.fileId) || this.queue.some(item => item.fileId === intent.fileId)) return;
    this.queue.unshift(intent);
    this.pump();
  }

  private pump(): void {
    while (this.queue.length && this.pending.size < 3 && this.page && this.source) {
      const request = this.queue.shift()!;
      if ('row' in request) void this.readGap(request, this.source, this.page);
      else void this.read(request, this.source, this.page);
    }
  }

  private async read({ fileId, reason }: DiffFileRequest, source: ReviewSource, page: ReviewPage): Promise<void> {
    const generation = this.generation, id = crypto.randomUUID();
    this.pending.set(fileId, id);
    const cursor: FileCursor = this.cursors.get(fileId) ?? { offset: 0, next: null, previous: [], forced: false };
    this.cursors.set(fileId, cursor);
    cursor.forced ||= reason === 'large' || reason === 'deleted';
    const offset = reason === 'previous' ? cursor.previous.at(-1) ?? 0 : reason === 'more' ? cursor.next ?? cursor.offset
      : reason === 'retry' ? cursor.retry ?? cursor.offset : cursor.offset;
    this.put({ fileId, rev: page.revision, mode: 'changes', state: 'loading' });
    const result = await this.reader.file(source, id, page, fileId, offset, cursor.forced, cursor.fileRevision);
    if (generation !== this.generation) return;
    this.pending.delete(fileId);
    if (result.ok) {
      if (offset > cursor.offset) cursor.previous.push(cursor.offset);
      else if (offset < cursor.offset) cursor.previous.pop();
      cursor.fileRevision = result.value.fileRevision;
      cursor.offset = offset;
      cursor.next = result.value.nextOffset;
      cursor.retry = undefined;
      this.apply(result.value, page.revision, offset);
      if (reason === 'more' || reason === 'previous' || (reason === 'retry' && offset > 0)) this.reveal(fileId);
    } else {
      cursor.retry = offset;
      this.put({ fileId, rev: page.revision, mode: 'changes', state: 'error',
        error: result.error.status === 409 ? 'The comparison changed. Refresh the review to load the latest version.' : result.error.message });
    }
    this.pump();
  }

  private apply(content: NonNullable<ReviewPage['content']> & Pick<TaskReviewFilePage, 'notice' | 'gaps'>, revision: string, offset: number): void {
    const fallback = offset ? 'Continued diff' : this.source?.comparison === 'turn' ? 'Changes in this reply' : 'File changes';
    this.put({ fileId: content.path, rev: revision, mode: 'changes', state: content.error ? 'error' : 'ready', error: content.error,
      notice: content.notice, hunks: reviewHunks(content.path, content.lines, fallback, content.gaps),
      hasMoreLines: content.nextOffset !== null, hasPreviousLines: offset > 0 });
  }

  private async readGap({ fileId, row, action }: DiffGapRequest, source: ReviewSource, page: ReviewPage): Promise<void> {
    const content = this.contents().find(item => item.fileId === fileId);
    const gap = content?.hunks?.find(hunk => hunk.gap?.row === row)?.gap;
    const cursor = this.cursors.get(fileId);
    if (!content || !gap || !cursor?.fileRevision || action === 'hide') return;
    const shown = content.hunks?.reduce((sum, hunk) => sum + (hunk.gap ? hunk.gap.start.length + hunk.gap.end.length : 0), 0) ?? 0;
    const count = Math.min(gap.remaining, TASK_REVIEW_CONTEXT_LINES, MAX_EXPANDED_CONTEXT_LINES - shown);
    if (count < 1) return;
    const generation = this.generation, id = crypto.randomUUID();
    this.pending.set(fileId, id);
    this.updateGap(content, { ...gap, pending: action, error: undefined });
    const result = await this.reader.file(source, id, page, fileId, row, cursor.forced, cursor.fileRevision,
      { edge: action, skip: gap[action].length, count });
    if (generation !== this.generation) return;
    this.pending.delete(fileId);
    const current = this.contents().find(item => item.fileId === fileId);
    if (current) {
      if (result.ok) {
        const lines = reviewHunks(fileId, result.value.lines, '').flatMap(hunk => hunk.lines);
        this.updateGap({ ...current, notice: current.notice ?? result.value.notice },
          { ...gap, remaining: gap.remaining - lines.length,
            start: action === 'start' ? [...gap.start, ...lines] : gap.start,
            end: action === 'end' ? [...lines, ...gap.end] : gap.end, error: undefined });
      } else {
        this.updateGap(current, { ...gap, error: result.error.status === 409
          ? 'The comparison changed. Refresh changes to continue.' : 'Could not load these lines. Try again.' });
      }
    }
    this.pump();
  }

  private updateGap(content: DiffFileContent, gap: DiffContextGap): void {
    this.put({ ...content, hunks: content.hunks?.map(hunk => hunk.gap?.row === gap.row ? { ...hunk, gap } : hunk) });
  }

  private put(content: DiffFileContent): void {
    this.contents.update(items => [...items.filter(item => item.fileId !== content.fileId).slice(-15), content]);
  }
}
