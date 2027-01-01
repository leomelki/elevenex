import { describe, expect, it, vi } from 'vitest';
import { HttpClient } from '../../backend/http/client';
import { PhoneEngine } from '../host/phone-engine';
import { checkout, childPath, encodeFile, maxFileBytes, readCode, safePath, type TextFile } from './code-read';
import { inspectOperation, performFileOperation } from './file-operations';
import { FileSearch } from './file-search';

const scope = { id: 'tab', environment: { kind: 'local' as const } };
const target = { scopeId: scope.id, taskId: 7, identity: 'c'.repeat(64) };
const revision = '2'.repeat(64), searchId = crypto.randomUUID();
const controller = new AbortController();
const file: TextFile = { kind: 'file', path: 'test', readOnly: '', bom: false, eol: '\n', content: 'draft', revision };
function connect(request: typeof fetch) {
  const client = new HttpClient({ baseUrl: () => '/phone/tab', fetch: request });
  client.select(scope);
  const engine = new PhoneEngine(client);
  engine.select(scope.id);
  return engine;
}

describe('phone checkout', () => {
  it('refuses other tasks, paths outside the checkout, control characters and Git internals', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ taskId: 8, identity: 'other' }));
    const engine = connect(fetch);
    expect((await checkout(engine, target, controller.signal)).ok).toBe(false);
    for (const path of ['../test', '/etc', 'a//b', '.git/config', '.GIT./x', 'src\\test', 'bad:stream', 'a\nb', 'a\u202eb']) {
      expect(safePath(path)).toBe(false);
      expect((await readCode(engine, target, path, controller.signal)).ok).toBe(false);
    }
    expect(childPath('src', '../a')).toBeUndefined();
    expect(childPath('src', 'sub/a')).toBeUndefined();
    expect(childPath('src', 'λ.ts')).toBe('src/λ.ts');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('pages folders by the supplied cursor and rejects duplicate entries and non-progressing replies', async () => {
    const entry = { type: 1, name: 'hello.ts' };
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ entries: [entry], next: 'page' }))
      .mockResolvedValueOnce(Response.json({ entries: [entry], next: 'page' }))
      .mockResolvedValueOnce(Response.json({ entries: [entry, entry], next: null }))
      .mockResolvedValueOnce(Response.json({ entries: Array(201).fill(entry), next: null }));
    const engine = connect(fetch);
    expect(await readCode(engine, target, '', controller.signal)).toMatchObject({ ok: true, value: { next: 'page', entries: [{ path: 'hello.ts' }] } });
    for (let i = 0; i < 3; i++) expect((await readCode(engine, target, '', controller.signal, 'page')).ok).toBe(false);
    expect(JSON.parse(String(fetch.mock.calls[1]![1]?.body))).toEqual({ path: '/', identity: target.identity, after: 'page' });
  });

  it('never requests sensitive contents implicitly or large files at all', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ type: 1, size: 128 }))
      .mockResolvedValueOnce(Response.json({ type: 1, size: maxFileBytes + 1 }));
    const engine = connect(fetch);
    expect(await readCode(engine, target, '.env.local', controller.signal)).toMatchObject({ value: { kind: 'sensitive' } });
    expect(await readCode(engine, target, 'huge', controller.signal)).toMatchObject({ value: { kind: 'blocked' } });
    expect(fetch.mock.calls.every(([url]) => String(url).endsWith('/stat'))).toBe(true);
  });

  it('round-trips UTF-8, BOM and Windows line endings, and protects mixed, malformed and binary data', async () => {
    const content = btoa(String.fromCharCode(...new TextEncoder().encode('\uFEFFπ\r\nnext\r\n')));
    const documents = [content, btoa('a\nb\r\n'), btoa('a\0b'), '/w==', 'bad!', btoa('abc')];
    const engine = connect(async url => Response.json(String(url).endsWith('/stat') ? { type: 1, size: 24 } :
      { content: documents.shift(), revision: documents.length ? revision : 'bad' }));
    const read = () => readCode(engine, target, 'source', controller.signal);
    const first = await read();
    if (!first.ok || first.value.kind !== 'file') throw new Error('Expected a UTF-8 file');
    expect(first.value).toMatchObject({ content: 'π\nnext\n', eol: '\r\n', bom: true });
    expect(encodeFile(first.value, first.value.content)).toBe(content);
    expect(await read()).toMatchObject({ value: { readOnly: expect.stringContaining('line endings') } });
    expect(await read()).toMatchObject({ value: { kind: 'blocked' } });
    expect(await read()).toMatchObject({ value: { kind: 'blocked' } });
    expect((await read()).ok).toBe(false);
    expect((await read()).ok).toBe(false);
    expect(encodeFile(file, 'a\0b')).toBeNull();
    expect(encodeFile(file, '\ud800')).toBeNull();
    expect(encodeFile(file, 'é'.repeat(maxFileBytes))).toBeNull();
    expect(encodeFile(file, '🪐')).not.toBeNull();
  });

  it('only uses null on creation and empty folder removal and checks unknown moves without another write', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async url => Response.json(String(url).endsWith('/write') ? { revision } :
      String(url).endsWith('/stat') ? { type: 1, size: 32 } : { accepted: true }));
    const engine = connect(fetch), folder = { kind: 'folder' as const, path: 'src', entries: [], next: null };
    await performFileOperation(engine, target, folder, 'create', 'src/a', '');
    await performFileOperation(engine, target, folder, 'mkdir', 'src/b', '');
    await performFileOperation(engine, target, file, 'copy', 'copy', 'draft');
    await performFileOperation(engine, target, file, 'rename', 'new', '');
    await performFileOperation(engine, target, file, 'delete', '', '');
    await performFileOperation(engine, target, folder, 'delete', '', '');
    const { identity } = target;
    expect(fetch.mock.calls.map(([, options]) => JSON.parse(String(options?.body)))).toEqual([
      { identity, path: '/src/a', revision: null, content: '' }, { identity, path: '/src/b' },
      { identity, path: '/copy', revision: null, content: btoa('draft') }, { identity, path: '/test', target: '/new' },
      { identity, path: '/test', revision }, { identity, path: '/src', revision: null },
    ]);
    const result = await inspectOperation(engine, target, { identity, path: 'test', target: 'new', action: 'rename' }, controller.signal);
    expect(result.checked).toBe(true);
    expect(fetch.mock.calls.slice(6).map(([url]) => url)).toEqual(Array(2).fill('/phone/tab/api/code-workspaces/7/stat'));
  });

  it('refuses mismatched file actions and moving outside the chosen folder before contacting the engine', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(), engine = connect(fetch);
    const folder = { kind: 'folder' as const, path: 'src', entries: [{ path: 'src/a', name: 'a', folder: false }], next: null };
    for (const result of await Promise.all([
      performFileOperation(engine, target, folder, 'create', 'elsewhere', ''),
      performFileOperation(engine, target, folder, 'copy', 'copy', ''),
      performFileOperation(engine, target, folder, 'delete', '', ''),
      performFileOperation(engine, target, file, 'mkdir', 'a', ''),
      performFileOperation(engine, target, file, 'rename', 'bad/a', ''),
      performFileOperation(engine, target, { ...file, readOnly: 'Mixed' }, 'copy', 'copy', 'draft'),
    ])) expect(result.ok).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('bounded search in a task folder', () => {
  const options = { query: 'hello', mode: 'text' as const, word: false, matchCase: false };
  const path = '/src/code.ts';
  const page = { id: searchId, done: false, limited: false, rows: [{ path, text: 'hello', line: 2, start: 4, end: 9 }] };

  it('checks cursor and folder, converts coordinates and hides sensitive snippets', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ ...page, rows: [] }))
      .mockResolvedValueOnce(Response.json({ ...page, rows: [...page.rows, { ...page.rows[0], path: '/src/.env', text: 'private' }] }))
      .mockResolvedValueOnce(Response.json({ ...page, id: crypto.randomUUID(), done: true }))
      .mockResolvedValueOnce(Response.json({ accepted: true }));
    const search = new FileSearch(connect(fetch), target, 'src');
    search.run(options, 0);
    await vi.waitFor(() => expect(search.more()).toBe(true));
    expect(search.rows()[0]).toEqual({ path: 'src/code.ts', line: 3, column: 5, snippet: 'hello' });
    expect(JSON.stringify(search.rows())).not.toContain('private');
    search.next();
    search.next();
    await vi.waitFor(() => expect(search.error()).toBeTruthy());
    expect(search.rows()).toHaveLength(2);
    expect(fetch.mock.calls.filter(([url]) => String(url).endsWith('/search-cancel'))).toHaveLength(1);
    search.cancel();
  });

  it('cancels the previous session on a new query and rejects files from another folder', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(page)).mockResolvedValueOnce(Response.json({ accepted: true }))
      .mockResolvedValueOnce(Response.json({ paths: ['/src2/test.ts'], limited: false }));
    const search = new FileSearch(connect(fetch), target, 'src');
    search.run(options, 0);
    await vi.waitFor(() => expect(search.more()).toBe(true));
    search.run({ ...options, mode: 'names' }, 0);
    await vi.waitFor(() => expect(search.error()).toBeTruthy());
    expect(JSON.parse(String(fetch.mock.calls[1]![1]?.body))).toEqual({ identity: target.identity, id: searchId });
    expect(search.rows()).toEqual([]);
    search.cancel();
  });

  it('aborts an in-flight read and ignores its late page', async () => {
    let finish!: (value: Response) => void;
    const fetch = vi.fn<typeof globalThis.fetch>(() => new Promise(resolve => finish = resolve));
    const search = new FileSearch(connect(fetch), target, '');
    search.run(options, 0);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    search.cancel();
    expect(fetch.mock.calls[0]![1]?.signal?.aborted).toBe(true);
    finish(Response.json(page));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(search.rows()).toEqual([]);
    expect(search.loading()).toBe(false);
  });

  it('caps an open cursor at 300 matches, releases it once and leaves the partial result visible', async () => {
    let offset = 0;
    const fetch = vi.fn<typeof globalThis.fetch>(async url => {
      if (String(url).endsWith('/search-cancel')) return Response.json({ accepted: true });
      return Response.json({ ...page, rows: Array.from({ length: 100 }, () => ({ ...page.rows[0], line: offset++ })) });
    });
    const search = new FileSearch(connect(fetch), target, '');
    search.run(options, 0);
    for (const count of [100, 200, 300]) {
      await vi.waitFor(() => expect(search.rows()).toHaveLength(count));
      expect(search.more()).toBe(count < 300);
      search.next();
    }
    expect(search.rows().at(-1)?.line).toBe(300);
    expect(search.limited()).toBe(true);
    search.cancel();
    expect(fetch.mock.calls.filter(([url]) => String(url).endsWith('/search-cancel'))).toHaveLength(1);
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it('stops automatic scanning on quiet or repeated pages and distinguishes them from an empty result', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ ...page, rows: [] }));
    const search = new FileSearch(connect(fetch), target, '');
    search.run(options, 0);
    await vi.waitFor(() => expect(search.more()).toBe(true));
    expect(fetch).toHaveBeenCalledTimes(8);
    fetch.mockResolvedValueOnce(Response.json(page)).mockResolvedValueOnce(Response.json(page))
      .mockResolvedValueOnce(Response.json({ accepted: true }));
    search.next();
    await vi.waitFor(() => expect(search.rows()).toHaveLength(1));
    search.next();
    await vi.waitFor(() => expect(search.error()).toContain('repeated result'));
    expect(search.more()).toBe(false);
    expect(search.rows()).toHaveLength(1);
    search.cancel();
  });
});
