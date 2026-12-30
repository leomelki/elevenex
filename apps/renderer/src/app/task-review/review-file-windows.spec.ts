import type { BackendResult, TaskReviewContextRead, TaskReviewFilePage } from '@elevenex/shared';
import { ReviewFileWindows } from './review-file-windows';
import type { ReviewPage, ReviewSource } from './review-reader';
import { ReviewSyntax, type ReviewTokenizer } from './review-syntax';

it('loads consecutive context from either edge, keeps the changed lines, and hides context again', async () => {
  const path = 'task.rs', revision = 'r', fileRevision = 'f';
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
      id: 'context:' + (start + i), kind: 'context', oldNumber: start + i, newNumber: start + i, text: '    let limit = 3;',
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
  expect(gap()!.start[0]!.spans).toContainEqual({ text: 'let', token: 'keyword' });
  expect(gap()!.end[0]!.spans).toContainEqual({ text: '3', token: 'number' });
  expect(hunks().map(hunk => hunk.lines[0]?.text)).toEqual(['first', undefined, 'last']);
  windows.gap({ ...address, action: 'hide' });
  expect(gap()).toMatchObject({ remaining: 45, start: [], end: [] });
});

it('drops recycled cards and stale recorded turns while a shared grammar is loading', async () => {
  const source: ReviewSource = { target: { scopeId: 'scope', taskId: 1 }, comparison: 'branch', evidence: 'net', forceLoad: false };
  const path = 'main.go';
  const page: ReviewPage = { revision: 'r', offset: 0, total: 1, nextOffset: null, content: null,
    files: [{ path, status: 'M', add: 1, del: 0 }] };
  const content = (text: string) => ({ path, nextOffset: null, lines: [{ id: '0', kind: 'add' as const, newNumber: 1, text }] });
  const file = vi.fn(async () => ({ ok: true as const, value: { ...content('stale card'), fileRevision: 'f' } }));
  let release!: (tokenize: ReviewTokenizer) => void;
  const load = vi.fn(() => new Promise<ReviewTokenizer>(resolve => { release = resolve; }));
  const tokenize = vi.fn<ReviewTokenizer>(text => [{ text, token: 'keyword' }]);
  const cancel = vi.fn();
  const windows = new ReviewFileWindows({ file, cancel }, vi.fn(), new ReviewSyntax(load));
  windows.open(source, page);
  expect(load).not.toHaveBeenCalled();
  windows.retain([path]);
  windows.request({ fileId: path, rev: 'r', mode: 'changes', reason: 'visible' });
  await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));
  windows.retain([]);
  expect(windows.contents()).toEqual([]);
  expect(cancel).not.toHaveBeenCalled();
  const turn = { ...source, comparison: 'turn' as const };
  windows.open(turn, { ...page, content: content('stale turn') });
  windows.open(turn, { ...page, revision: 'new', content: content('return') });
  expect(windows.contents()[0]?.state).toBe('loading');
  release(tokenize);
  await vi.waitFor(() => expect(windows.contents()[0]?.state).toBe('ready'));
  expect(windows.contents()[0]?.hunks?.[0]?.lines[0]?.spans).toEqual([{ text: 'return', token: 'keyword' }]);
  expect(tokenize.mock.calls).toEqual([['return']]);
  expect(load).toHaveBeenCalledTimes(1);
  expect(file).toHaveBeenCalledTimes(1);
});

it('drops queued and in-flight prefetches on a distant jump and ignores their late replies', async () => {
  const paths = ['a', 'b', 'c', 'd', 'destination'];
  const page: ReviewPage = { revision: 'r', offset: 0, total: paths.length, nextOffset: null, content: null,
    files: paths.map(path => ({ path, status: 'M', add: 1, del: 1 })) };
  const source: ReviewSource = { target: { scopeId: 'scope', taskId: 1 }, comparison: 'branch', evidence: 'net', forceLoad: false };
  const reads: { id: string; path: string; finish: () => void }[] = [];
  const file = (_source: ReviewSource, id: string, _page: ReviewPage, path: string) =>
    new Promise<BackendResult<TaskReviewFilePage>>(resolve => reads.push({ id, path, finish: () => resolve({
      ok: true, value: { taskId: 1, comparison: 'branch', path, revision: 'r', fileRevision: 'f', offset: 0, nextOffset: null, lines: [] },
    }) }));
  const reader = { file, cancel: vi.fn() };
  const windows = new ReviewFileWindows(reader, vi.fn());
  windows.open(source, page);
  windows.retain(paths.slice(0, 4));
  const request = (path: string) => windows.request({ fileId: path, rev: 'r', mode: 'changes', reason: 'visible' });
  paths.slice(0, 4).forEach(request);
  expect(reads.map(read => read.path)).toEqual(['a', 'b', 'c']);
  windows.retain(['destination']);
  expect(reader.cancel.mock.calls.map(call => call[1])).toEqual(reads.map(read => read.id));
  request('destination');
  reads.forEach(read => read.finish());
  await Promise.resolve();
  expect(reads.map(read => read.path)).toEqual(['a', 'b', 'c', 'destination']);
  expect(windows.contents().map(content => [content.fileId, content.state])).toEqual([['destination', 'ready']]);
});
