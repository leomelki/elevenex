import { signal } from '@angular/core';
import { TASK_REVIEW_CONTEXT_LINES, type TaskReviewFilePage } from '@elevenex/shared';
import { MAX_EXPANDED_CONTEXT_LINES, type DiffContextGap, type DiffFileContent, type DiffFileRequest, type DiffGapRequest } from '../views';
import { remainingSpans, reviewHunks } from './review-content';
import type { ReviewPage, ReviewReader, ReviewSource } from './review-reader';
import { ReviewSyntax, type ReviewTokenizer } from './review-syntax';

interface FileCursor {
  offset: number;
  next: number | null;
  previous: number[];
  forced: boolean;
  fileRevision?: string;
  retry?: number;
}

/** A comparison owns its file reads across metadata page boundaries. */
export class ReviewFileWindows {
  readonly contents = signal<readonly DiffFileContent[]>([]);
  // Hold a slot until the grammar is ready, but cancel only outstanding backend reads.
  private readonly pending = new Map<string, { id: string; reading: boolean }>();
  private readonly speculative = new Set<string>();
  private readonly cursors = new Map<string, FileCursor>();
  private queue: Array<DiffFileRequest | DiffGapRequest> = [];
  private source?: ReviewSource;
  private page?: ReviewPage;
  private pageFor?: (path: string) => ReviewPage | undefined;
  private visible = new Set<string>();
  private generation = 0;

  constructor(private readonly reader: Pick<ReviewReader, 'file' | 'cancel'>, private readonly reveal: (path: string) => void,
    private readonly syntax = new ReviewSyntax()) {}

  stop(): void {
    this.generation++;
    if (this.source) for (const request of this.pending.values()) {
      if (request.reading) this.reader.cancel(this.source, request.id);
    }
    this.pending.clear();
    this.speculative.clear();
    this.queue = [];
  }

  reset(): void {
    this.stop();
    this.source = undefined;
    this.page = undefined;
    this.pageFor = undefined;
    this.visible.clear();
    this.cursors.clear();
    this.syntax.clear();
    this.contents.set([]);
  }

  open(source: ReviewSource, page: ReviewPage, pageFor?: (path: string) => ReviewPage | undefined): void {
    this.reset();
    this.source = source;
    this.page = page;
    this.pageFor = pageFor ?? (path => page.files.some(file => file.path === path) ? page : undefined);
    if (page.content) {
      this.cursors.set(page.content.path, { offset: 0, next: page.content.nextOffset, previous: [], forced: false });
      void this.openTurn(page.content, page.revision);
    }
  }

  /** A recorded reply can include the first file before the viewport requests it. */
  private async openTurn(content: NonNullable<ReviewPage['content']>, revision: string): Promise<void> {
    const tokenizer = content.error ? undefined : this.syntax.forFile(content.path, content.lines);
    if (tokenizer instanceof Promise) {
      const generation = this.generation;
      const loading: DiffFileContent = { fileId: content.path, rev: revision, mode: 'changes', state: 'loading' };
      this.put(loading);
      const ready = await tokenizer;
      if (generation === this.generation && this.contents().includes(loading)) this.apply(content, revision, 0, ready);
    } else this.apply(content, revision, 0, tokenizer);
  }

  retain(paths: readonly string[]): void {
    this.visible = new Set(paths);
    this.queue = this.queue.filter(item => !('reason' in item) || item.reason !== 'visible' || this.visible.has(item.fileId));
    for (const path of this.speculative) {
      if (this.visible.has(path)) continue;
      const request = this.pending.get(path);
      if (request?.reading && this.source) this.reader.cancel(this.source, request.id);
      this.pending.delete(path);
      this.speculative.delete(path);
      this.contents.update(items => items.filter(item => item.fileId !== path));
    }
    this.pump();
  }

  request(request: DiffFileRequest): void {
    if (request.mode !== 'changes' || !this.page || this.page.revision !== request.rev ||
        !this.pageFor?.(request.fileId) || this.pending.has(request.fileId) ||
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
      const page = this.pageFor?.(request.fileId);
      if (!page) continue;
      if ('row' in request) void this.readGap(request, this.source, page);
      else void this.read(request, this.source, page);
    }
  }

  private async read({ fileId, reason }: DiffFileRequest, source: ReviewSource, page: ReviewPage): Promise<void> {
    const request = { id: crypto.randomUUID(), reading: true };
    this.pending.set(fileId, request);
    if (reason === 'visible') this.speculative.add(fileId);
    const cursor: FileCursor = this.cursors.get(fileId) ?? { offset: 0, next: null, previous: [], forced: false };
    this.cursors.set(fileId, cursor);
    cursor.forced ||= reason === 'large' || reason === 'deleted';
    const offset = reason === 'previous' ? cursor.previous.at(-1) ?? 0 : reason === 'more' ? cursor.next ?? cursor.offset
      : reason === 'retry' ? cursor.retry ?? cursor.offset : cursor.offset;
    this.put({ fileId, rev: page.revision, mode: 'changes', state: 'loading' });
    const result = await this.reader.file(source, request.id, page, fileId, offset, cursor.forced, cursor.fileRevision);
    if (this.pending.get(fileId) !== request) return;
    request.reading = false;
    const tokenizer = result.ok && !result.value.error ? this.syntax.forFile(fileId, result.value.lines) : undefined;
    const ready = tokenizer instanceof Promise ? await tokenizer : tokenizer;
    if (this.pending.get(fileId) !== request) return;
    this.speculative.delete(fileId);
    this.pending.delete(fileId);
    if (result.ok) {
      if (offset > cursor.offset) cursor.previous.push(cursor.offset);
      else if (offset < cursor.offset) cursor.previous.pop();
      cursor.fileRevision = result.value.fileRevision;
      cursor.offset = offset;
      cursor.next = result.value.nextOffset;
      cursor.retry = undefined;
      this.apply(result.value, page.revision, offset, ready);
      if (reason === 'more' || reason === 'previous' || (reason === 'retry' && offset > 0)) this.reveal(fileId);
    } else {
      cursor.retry = offset;
      this.put({ fileId, rev: page.revision, mode: 'changes', state: 'error',
        error: result.error.status === 409 ? 'The comparison changed. Refresh the review to load the latest version.' : result.error.message });
    }
    this.pump();
  }

  private apply(content: NonNullable<ReviewPage['content']> & Pick<TaskReviewFilePage, 'notice' | 'gaps'>,
    revision: string, offset: number, tokenize: ReviewTokenizer | undefined): void {
    const fallback = offset ? 'Continued diff' : this.source?.comparison === 'turn' ? 'Changes in this reply' : 'File changes';
    this.put({ fileId: content.path, rev: revision, mode: 'changes', state: content.error ? 'error' : 'ready', error: content.error,
      notice: content.notice, hunks: reviewHunks(content.path, content.lines, fallback, tokenize, content.gaps),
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
    const request = { id: crypto.randomUUID(), reading: true };
    this.pending.set(fileId, request);
    this.updateGap(content, { ...gap, pending: action, error: undefined });
    const result = await this.reader.file(source, request.id, page, fileId, row, cursor.forced, cursor.fileRevision,
      { edge: action, skip: gap[action].length, count });
    if (this.pending.get(fileId) !== request) return;
    request.reading = false;
    const budget = remainingSpans(content.hunks ?? []);
    const tokenizer = result.ok && budget > 0 ? this.syntax.forFile(fileId, result.value.lines) : undefined;
    const ready = tokenizer instanceof Promise ? await tokenizer : tokenizer;
    if (this.pending.get(fileId) !== request) return;
    this.pending.delete(fileId);
    const current = this.contents().find(item => item.fileId === fileId);
    if (current) {
      if (result.ok) {
        const lines = reviewHunks(fileId, result.value.lines, '', ready, [], budget).flatMap(hunk => hunk.lines);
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
    this.contents.update(items => {
      const next = [...items.filter(item => item.fileId !== content.fileId), content];
      // Keep every mounted file on tall displays. Evicting a visible diff would
      // turn it back into a skeleton and immediately request the same file.
      while (next.length > 16) {
        const index = next.findIndex(item => !this.visible.has(item.fileId) && !this.pending.has(item.fileId));
        if (index < 0) break;
        const evicted = next.splice(index, 1)[0]!;
        const cursor = this.cursors.get(evicted.fileId);
        if (!cursor?.offset && !cursor?.forced && cursor?.retry === undefined) this.cursors.delete(evicted.fileId);
      }
      return next;
    });
  }
}
