import type { BackendResult, TaskReviewContextRead, TaskReviewFilePage } from '@elevenex/shared';
import { ReviewFileWindows } from './review-file-windows';
import type { ReviewPage, ReviewSource } from './review-reader';

it('loads consecutive context from either edge, keeps the changed lines, and hides context again', async () => {
  const path = 'task.ts', revision = 'r', fileRevision = 'f';
  const page: ReviewPage = { revision, offset: 0, total: 1, nextOffset: null, files: [{ path, status: 'M', add: 1, del: 1 }], content: null };
  const source: ReviewSource = { target: { scopeId: 'scope', taskId: 1 }, comparison: 'branch', evidence: 'net', forceLoad: false };
  const file = vi.fn(async (_source: ReviewSource, _request: string, _page: ReviewPage, _path: string, offset: number,
    _force: boolean, _patch?: string, context?: TaskReviewContextRead): Promise<BackendResult<TaskReviewFilePage>> => {
    const identity = { taskId: 1, comparison: 'branch' as const, path, revision, fileRevision, offset, nextOffset: null };
    if (!context) return { ok: true, value: { ...identity, gaps: [{ row: 1, count: 45, placement: 'between' }], lines: [
      { id: '0', kind: 'add', newNumber: 1, text: 'first' }, { id: '2', kind: 'del', oldNumber: 47, text: 'last' },
    ] } };
    const start = context.edge === 'start' ? 2 + context.skip : 47 - context.skip - context.count;
    return { ok: true, value: { ...identity, lines: Array.from({ length: context.count }, (_, i) => ({
      id: 'context:' + (start + i), kind: 'context', oldNumber: start + i, newNumber: start + i, text: 'line',
    })) } };
  });
  const reader = { file, cancel: vi.fn() };
  const windows = new ReviewFileWindows(reader, vi.fn());
  windows.open(source, page);
  windows.request({ fileId: path, rev: revision, mode: 'changes', reason: 'selected' });
  const hunks = () => windows.contents()[0]?.hunks ?? [];
  const gap = () => hunks()[1]?.gap;
  await vi.waitFor(() => expect(gap()?.remaining).toBe(45));

  const address = { fileId: path, rev: revision, row: 1 };
  windows.gap({ ...address, action: 'end' });
  await vi.waitFor(() => expect(gap()?.remaining).toBe(25));
  windows.gap({ ...address, action: 'end' });
  await vi.waitFor(() => expect(gap()?.remaining).toBe(5));
  windows.gap({ ...address, action: 'start' });
  await vi.waitFor(() => expect(gap()?.remaining).toBe(0));
  expect(file.mock.calls.slice(1).map(call => call[7])).toEqual([
    { edge: 'end', skip: 0, count: 20 }, { edge: 'end', skip: 20, count: 20 }, { edge: 'start', skip: 0, count: 5 },
  ]);
  expect([...gap()!.start, ...gap()!.end].map(line => line.newNumber)).toEqual(Array.from({ length: 45 }, (_, i) => i + 2));
  expect(hunks().map(hunk => hunk.lines[0]?.text)).toEqual(['first', undefined, 'last']);
  windows.gap({ ...address, action: 'hide' });
  expect(gap()).toMatchObject({ remaining: 45, start: [], end: [] });
});
