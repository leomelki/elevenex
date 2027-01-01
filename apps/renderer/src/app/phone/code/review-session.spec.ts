import type { BackendResult, TaskReviewFilePage } from '@elevenex/shared';
import { describe, expect, it, vi } from 'vitest';
import type { ReviewPage, ReviewSource } from '../../task-review/review-reader';
import { ReviewHistory, ReviewSession, type ChangesRoute } from './review-session';

const target = { scopeId: 'original-lease', taskId: 11 };
const route: ChangesRoute = { taskId: 11, screen: 'changes', comparison: 'uncommitted' };
const revision = 'a'.repeat(64), fileRevision = 'e'.repeat(64);
const file = { path: 'one.ts', status: 'M' as const, add: 2, del: 1 };
const start: ReviewPage = { revision, offset: 0, total: 2, files: [file], nextOffset: 1, content: null };
const second: ReviewPage = { ...start, offset: 1, files: [{ ...file, path: 'two.ts' }], nextOffset: null };
function ok<T>(value: T): BackendResult<T> { return { ok: true, value }; }

function setup() {
  const list = vi.fn(async (_source: ReviewSource, _request: string, offset: number): Promise<BackendResult<ReviewPage>> =>
    ok(offset === 0 ? start : second));
  const read = vi.fn(async (_source: ReviewSource, _request: string, page: ReviewPage, path: string, offset: number): Promise<BackendResult<TaskReviewFilePage>> =>
    ok({ ...target, revision: page.revision, path, comparison: 'uncommitted', offset, fileRevision,
      lines: [{ id: String(offset), kind: 'add', newNumber: offset + 1, text: 'const updated = 1;' }], nextOffset: offset ? null : 1 }));
  const cancel = vi.fn(), open = vi.fn(), history = new ReviewHistory();
  const review = new ReviewSession({ list, file: read, cancel }, history, open, vi.fn());
  return { review, read, list, cancel, open };
}

describe('phone comparison navigation', () => {
  it('pins windows across short metadata and patch pages and cancels work on leaving', async () => {
    const { review, read, list, open } = setup();
    review.start(target, route);
    await vi.waitFor(() => expect(review.page()).toEqual(start));
    review.start(target, { ...route, path: file.path, revision });
    expect(list).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(review.content()?.state).toBe('ready'));
    expect(review.content()?.hunks?.[0]?.lines[0]?.spans).toContainEqual({ text: 'const', token: 'keyword' });
    review.read('more');
    await vi.waitFor(() => expect(review.content()?.hasPreviousLines).toBe(true));
    expect(read).toHaveBeenLastCalledWith(expect.anything(), expect.any(String), start, 'one.ts', 1, false, fileRevision);
    review.move(true, true);
    await vi.waitFor(() => expect(open).toHaveBeenCalledWith('two.ts', revision));
    expect(list).toHaveBeenLastCalledWith(expect.anything(), expect.any(String), 1, undefined, undefined, revision, false);
    review.start(target, { ...route, path: 'two.ts', revision });
    review.move(false, true);
    await vi.waitFor(() => expect(open).toHaveBeenLastCalledWith('one.ts', revision));
    review.stop();
    expect(review.content()).toBeUndefined();
  });

  it('returns to the same pinned patch page after chat with the new page owning navigation', async () => {
    const { review, read, list, cancel } = setup();
    const detail = { ...route, path: file.path, revision };
    review.start(target, detail);
    await vi.waitFor(() => expect(review.content()?.state).toBe('ready'));
    review.read('more');
    await vi.waitFor(() => expect(review.content()?.hasPreviousLines).toBe(true));
    review.stop(true);
    const reveal = vi.fn();
    const next = new ReviewSession({ list, file: read, cancel }, review.history, vi.fn(), reveal);
    next.start(target, detail, true);
    expect(next.content()?.hasPreviousLines).toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
    next.read('previous');
    await vi.waitFor(() => expect(reveal).toHaveBeenCalledOnce());
    expect(next.content()?.hasPreviousLines).toBe(false);
    next.stop(true);
    next.start({ ...target, scopeId: 'other' }, detail, true);
    expect(next.content()).toBeUndefined();
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(4));
  });

  it('waits for only one exact count and scopes Viewed to task, comparison, lease and revision', async () => {
    const { review, list } = setup();
    list.mockResolvedValueOnce(ok({ ...start, unsettled: true }));
    review.start(target, route);
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    expect(list).toHaveBeenLastCalledWith(expect.anything(), expect.any(String), 0, undefined, undefined, revision, true);
    review.toggle(file);
    expect(review.viewedCount()).toBe(1);
    review.start(target, { ...route, path: file.path, revision });
    expect(review.viewedCount()).toBe(1);
    for (const [lease, selected] of [
      [target, { ...route, comparison: 'branch' as const }], [{ ...target, scopeId: 'new' }, route],
      [{ ...target, taskId: 12 }, { ...route, taskId: 12 }],
    ] as const) {
      review.start(lease, selected);
      await vi.waitFor(() => expect(review.page()).toBeTruthy());
      expect(review.viewedCount()).toBe(0);
    }
    list.mockResolvedValueOnce(ok({ ...start, revision: 'd'.repeat(64) }));
    review.start(target, route);
    await vi.waitFor(() => expect(review.page()?.revision).toBe('d'.repeat(64)));
    expect(review.viewedCount()).toBe(0);
  });

  it('never displays an obsolete filter response or accepts a late reply after leaving the tool', async () => {
    const { review, list, cancel } = setup();
    let finish!: (value: BackendResult<ReviewPage>) => void;
    list.mockImplementationOnce(() => new Promise(resolve => finish = resolve));
    review.start(target, route);
    review.filter('two');
    expect(cancel).toHaveBeenCalledOnce();
    list.mockResolvedValueOnce(ok(second));
    await vi.waitFor(() => expect(review.page()).toEqual(second));
    finish(ok(start));
    await Promise.resolve();
    expect(review.page()).toEqual(second);
    review.filter('one');
    review.stop();
    expect(review.page()).toBeNull();
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('requires an explicit action before requesting a large or sensitive patch and never loads binary data', async () => {
    for (const row of [{ ...file, large: true }, { ...file, path: '.env' }, { ...file, oldPath: 'data.key' }]) {
      const { review, list, read } = setup();
      list.mockResolvedValueOnce(ok({ ...start, files: [row] }));
      review.start(target, { ...route, path: row.path });
      await vi.waitFor(() => expect(review.selected()).toBeTruthy());
      expect(read).not.toHaveBeenCalled();
      review.read('large');
      expect(read).toHaveBeenCalledOnce();
      review.stop();
    }
    const { review, list, read } = setup();
    list.mockResolvedValueOnce(ok({ ...start, files: [{ ...file, binary: true }] }));
    review.start(target, { ...route, path: file.path });
    await vi.waitFor(() => expect(review.selected()).toBeTruthy());
    review.read('large');
    expect(read).not.toHaveBeenCalled();
  });

  it('surfaces a stale revision without retrying a different comparison', async () => {
    const { review, read } = setup();
    read.mockResolvedValueOnce({ ok: false, error: { code: 'http', status: 409, reason: 'changes-moved', message: 'Moved' } });
    review.start(target, { ...route, path: 'one.ts', revision });
    await vi.waitFor(() => expect(review.content()?.state).toBe('error'));
    expect(review.content()?.error).toContain('Refresh');
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('keeps the first page usable if exact counting fails, then accepts a fresh count', async () => {
    const { review, list } = setup();
    list.mockResolvedValueOnce(ok({ ...start, unsettled: true }))
      .mockResolvedValueOnce({ ok: false, error: { code: 'timeout', message: 'Timed out counting' } });
    review.start(target, route);
    await vi.waitFor(() => expect(review.countError()).toBe('Timed out counting'));
    expect(review.page()?.files).toEqual([file]);
    expect(review.error()).toBe('');
    review.count();
    await vi.waitFor(() => expect(review.page()).toEqual(start));
    expect(review.countError()).toBe('');
  });

  it('waits for explicit disclosure on links without metadata for the previous name', async () => {
    const { review, read } = setup();
    review.start(target, { ...route, path: 'unlisted.ts' });
    await vi.waitFor(() => expect(review.page()).toBeTruthy());
    expect(read).not.toHaveBeenCalled();
    review.read('selected');
    await vi.waitFor(() => expect(review.content()?.state).toBe('ready'));
    expect(read).toHaveBeenCalledOnce();
  });
});
