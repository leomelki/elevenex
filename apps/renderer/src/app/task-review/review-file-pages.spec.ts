import type { BackendResult } from '@elevenex/shared';
import { ReviewFilePages } from './review-file-pages';
import { ReviewViewedFiles } from './review-viewed-files';
import type { ReviewPage, ReviewSource } from './review-reader';

const source: ReviewSource = { target: { scopeId: 'scope', taskId: 1 }, comparison: 'branch', evidence: 'net', forceLoad: false };
function page(offset: number, total = 1026): ReviewPage {
  const end = Math.min(total, offset + 100);
  return { revision: 'r', offset, total, nextOffset: end < total ? end : null, content: null,
    files: Array.from({ length: end - offset }, (_, i) => ({ path: `file-${offset + i}`, status: 'M', add: 2, del: 1 })) };
}
const range = (start: number) => ({ start, end: start + 5 });

it('retains reviewed files when a tool is reopened, isolated by task, scope and revision', () => {
  const memory = new ReviewViewedFiles(), reader = { list: vi.fn(), cancel: vi.fn() };
  const first = new ReviewFilePages(reader, memory);
  first.open(source, page(0), '');
  first.mark('file-0', true);
  first.reset();
  const next = new ReviewFilePages(reader, memory);
  next.open(source, page(0), '');
  expect(next.files()[0]?.viewed).toBe(true);
  next.open({ ...source, target: { scopeId: 'other', taskId: 1 } }, page(0), '');
  expect(next.viewedCount()).toBe(0);
  next.open({ ...source, target: { scopeId: 'scope', taskId: 2 } }, page(0), '');
  expect(next.viewedCount()).toBe(0);
  next.open(source, { ...page(0), revision: 'new' }, '');
  expect(next.viewedCount()).toBe(0);
});

it('seeks directly into a comparison, coalesces the two viewports and preserves Viewed across cache eviction', async () => {
  const reader = { list: vi.fn(async (_: ReviewSource, _id: string, offset: number) => ({ ok: true as const, value: page(offset) })), cancel: vi.fn() };
  const pages = new ReviewFilePages(reader);
  pages.open(source, page(0), '');
  pages.mark('file-0', true);
  pages.ranges(range(1021), range(1000));
  pages.ranges(range(1021), range(1000));
  await vi.waitFor(() => expect(pages.files()[1025]?.id).toBe('file-1025'));
  expect(reader.list).toHaveBeenCalledTimes(1);
  pages.mark('file-1025', true);
  for (let offset = 100; offset < 1000; offset += 100) {
    pages.ranges(range(offset));
    await Promise.resolve();
  }
  expect(pages.files()[0]).toBeUndefined();
  expect(pages.files().filter(Boolean).length).toBeLessThanOrEqual(800);
  expect(pages.viewedCount()).toBe(2);
  pages.ranges(range(0));
  await vi.waitFor(() => expect(pages.files()[0]?.viewed).toBe(true));
});

it('discards abandoned ranges and old query replies, and retries a failed window in place', async () => {
  const requests: { id: string; resolve: (value: BackendResult<ReviewPage>) => void }[] = [];
  const reader = { list: vi.fn((_source: ReviewSource, id: string) => new Promise<BackendResult<ReviewPage>>(resolve => requests.push({ id, resolve }))), cancel: vi.fn() };
  const pages = new ReviewFilePages(reader);
  pages.open(source, page(0), '');
  pages.ranges(range(100));
  pages.ranges(range(200));
  expect(reader.cancel).toHaveBeenCalledWith(source, requests[0]!.id);
  requests[0]!.resolve({ ok: true, value: page(100) });
  requests[1]!.resolve({ ok: false, error: { code: 'transport', message: 'Disconnected' } });
  await Promise.resolve();
  expect(pages.files()[100]).toBeUndefined();
  expect(pages.error()?.message).toBe('Disconnected');
  pages.ranges(range(200));
  expect(requests).toHaveLength(2);
  pages.retry();
  requests[2]!.resolve({ ok: true, value: page(200) });
  await vi.waitFor(() => expect(pages.files()[200]?.id).toBe('file-200'));
  expect(pages.files()[0]?.id).toBe('file-0');
  pages.ranges(range(300));
  pages.open(source, page(0, 1), 'file-0');
  requests[3]!.resolve({ ok: true, value: page(300) });
  await Promise.resolve();
  expect(pages.files()).toHaveLength(1);
  expect(reader.cancel).toHaveBeenCalledWith(source, requests[3]!.id);
});
