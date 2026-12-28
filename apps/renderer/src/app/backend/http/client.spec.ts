import type { BackendScope } from '@elevenex/shared';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createBackendApi } from './api';
import { HttpClient } from './client';
import type { RequestSample } from './transport';

const scope: BackendScope = { id: crypto.randomUUID(), environment: { kind: 'local' } };
const backendSha = 'a'.repeat(40);

function setup() {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const observe = vi.fn<(sample: RequestSample) => void>();
  const client = new HttpClient({ baseUrl: () => '', fetch, observe });
  client.select(scope);
  onTestFinished(() => client.dispose());
  return { client, api: createBackendApi(client), fetch, observe };
}

describe('scoped HTTP client', () => {
  it('can use an ordinary same-origin host, shares reads and drops extra fields', async () => {
    const { api, fetch, observe } = setup();
    fetch.mockImplementation(async () => Response.json({ backendSha, private: 'secret' }));
    const first = api.backendInfo(scope.id);
    expect(api.backendInfo(scope.id)).toBe(first);
    expect(await first).toEqual({ ok: true, value: { backendSha } });
    expect(fetch).toHaveBeenCalledExactlyOnceWith('/api/info', expect.objectContaining({
      method: 'GET', cache: 'no-store', credentials: 'omit', redirect: 'error',
    }));
    expect(observe).toHaveBeenCalledWith(expect.objectContaining({ status: 200, outcome: 'ok', bytes: expect.any(Number) }));
    expect(JSON.stringify(observe.mock.calls)).not.toContain('secret');
    expect(JSON.stringify(observe.mock.calls)).not.toContain(scope.id);
    observe.mockImplementation(() => { throw new Error('broken observer'); });
    expect((await api.backendInfo(scope.id)).ok).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('invalidates pending reads and ignores late replies without disturbing a replacement', async () => {
    const { api, client, fetch } = setup();
    let finish!: (response: Response) => void;
    fetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const previous = api.backendInfo(scope.id);
    const next = { ...scope, id: crypto.randomUUID() };
    client.select(next);
    expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    fetch.mockImplementationOnce(() => new Promise((_, reject) => {
      fetch.mock.calls[1]?.[1]?.signal?.addEventListener('abort', () => reject(new Error()));
    }));
    const current = api.backendInfo(next.id);
    finish(Response.json({ backendSha }));
    expect(await previous).toMatchObject({ error: { code: 'stale-scope' } });
    expect(await api.backendInfo(scope.id)).toMatchObject({ error: { code: 'stale-scope' } });
    expect(api.backendInfo(next.id)).toBe(current);
    client.dispose();
    expect(await current).toMatchObject({ error: { code: 'stale-scope' } });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('limits both declared and streamed JSON and cancels oversized bodies', async () => {
    const { api, fetch } = setup();
    const cancelled = vi.fn();
    fetch.mockResolvedValueOnce(Response.json({ backendSha }, { headers: { 'Content-Length': '16385' } }));
    fetch.mockResolvedValueOnce(new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(16385)); },
      cancel: cancelled,
    }), { headers: { 'Content-Type': 'application/json' } }));
    for (let i = 0; i < 2; i++)
      expect(await api.backendInfo(scope.id)).toMatchObject({ error: { code: 'invalid-response' } });
    expect(cancelled).toHaveBeenCalledOnce();
  });

  it('never retries or shares writes, and treats a timeout as an unknown outcome', async () => {
    const { api, fetch } = setup();
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    fetch.mockImplementation((_url, options) => new Promise((_, reject) =>
      options?.signal?.addEventListener('abort', () => reject(new Error()))));
    const a = api.workspaceKeepTaskOpen(scope.id, 1);
    const b = api.workspaceKeepTaskOpen(scope.id, 1);
    await vi.advanceTimersByTimeAsync(30_001);
    for (const result of await Promise.all([a, b]))
      expect(result).toMatchObject({ error: { code: 'outcome-unknown' } });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

describe('remote connection interruptions', () => {
  function remote() {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const fixture = setup();
    const id = crypto.randomUUID();
    fixture.client.select({ id, environment: { kind: 'remote', hostId: 'host' } });
    return { ...fixture, id };
  }

  it('lets cold checkout reads wait for Git, with cancellation and a hard deadline', async () => {
    const { api, fetch, id } = remote();
    fetch.mockImplementation((_url, options) => new Promise((_, reject) =>
      options?.signal?.addEventListener('abort', () => reject(new Error()))));
    const input = { taskId: 1, comparison: 'uncommitted' as const, offset: 0 };
    const requestId = crypto.randomUUID();
    const list = api.taskReviewList(id, { ...input, requestId });
    const pending = [
      api.workspaceGit(id, 1),
      api.workspaceClosePreview(id, 1),
      api.workspaceCommitPreview(id, { taskId: 1, includeUnstaged: true, excluded: [], includedSecrets: [] }),
      api.taskReviewFile(id, { ...input, requestId: crypto.randomUUID(), revision: 'a'.repeat(64), path: 'a.txt' }),
    ];
    await vi.advanceTimersByTimeAsync(120_001);
    expect(fetch.mock.calls.every(([, options]) => options?.signal?.aborted === false)).toBe(true);
    await api.taskReviewCancel(id, requestId);
    expect((await list).ok).toBe(false);
    expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    for (const result of await Promise.all(pending))
      expect(result).toMatchObject({ error: { code: 'timeout' } });
    expect(fetch).toHaveBeenCalledTimes(5);
  });

  it('returns an engine Git timeout without replaying the expensive scan', async () => {
    const { api, fetch, id } = remote();
    fetch.mockResolvedValue(Response.json({ code: 'git-timeout', message: 'Git did not finish in time.' }, { status: 504 }));
    const read = api.workspaceGit(id, 1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await read).toMatchObject({ error: { reason: 'git-timeout', status: 504 } });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('coalesces a dropped read through one jittered retry with a new transport identity', async () => {
    const { api, fetch, id, observe } = remote();
    fetch.mockRejectedValueOnce(new TypeError('network lost')).mockResolvedValueOnce(Response.json({ backendSha }));
    const first = api.backendInfo(id);
    expect(api.backendInfo(id)).toBe(first);
    await vi.advanceTimersByTimeAsync(299);
    expect(fetch).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(500);
    expect(await first).toEqual({ ok: true, value: { backendSha } });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(new Set(observe.mock.calls.map(([sample]) => sample.id)).size).toBe(2);
  });

  it('bounds extra traffic across simultaneous reads and aborts retry waits on switch', async () => {
    const { api, client, fetch, id } = remote();
    fetch.mockImplementation(async () => new Response(null, { status: 503 }));
    const burst = Array.from({ length: 12 }, (_, i) => api.workspaceTask(id, i + 1));
    await vi.advanceTimersByTimeAsync(1000);
    expect((await Promise.all(burst)).every(reply => !reply.ok)).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(16);
    await vi.advanceTimersByTimeAsync(5_000);
    const switching = api.backendInfo(id);
    await vi.advanceTimersByTimeAsync(100);
    client.select(scope);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await switching).toMatchObject({ error: { code: 'stale-scope' } });
    expect(fetch).toHaveBeenCalledTimes(17);
  });

  it('does not retry unauthorized reads, throttling, malformed JSON or interrupted writes', async () => {
    const { api, fetch, id } = remote();
    for (const status of [401, 403, 429]) {
      fetch.mockResolvedValueOnce(new Response(null, { status }));
      expect(await api.backendInfo(id)).toMatchObject({ error: { status } });
    }
    fetch.mockResolvedValueOnce(new Response('{', { headers: { 'Content-Type': 'application/json' } }));
    expect(await api.backendInfo(id)).toMatchObject({ error: { code: 'invalid-response' } });
    fetch.mockRejectedValueOnce(new TypeError('network lost'));
    expect(await api.workspaceKeepTaskOpen(id, 1)).toMatchObject({ error: { code: 'outcome-unknown' } });
    expect(fetch).toHaveBeenCalledTimes(5);
  });

  it('lets a slow download progress but bounds both a stalled and a trickling response', async () => {
    const { api, fetch, id } = remote();
    const encoder = new TextEncoder();
    let body!: ReadableStreamDefaultController<Uint8Array>;
    fetch.mockImplementation(async (_, init) => new Response(new ReadableStream({
      start(controller) {
        body = controller;
        init!.signal!.addEventListener('abort', () => controller.error(new Error('aborted')));
      },
    }), { headers: { 'Content-Type': 'application/json' } }));
    const slow = api.workspaceProjectNameAvailability(id, 'Name');
    await vi.advanceTimersByTimeAsync(22_000);
    body.enqueue(encoder.encode('{"available":'));
    await vi.advanceTimersByTimeAsync(22_000);
    body.enqueue(encoder.encode('true}'));
    body.close();
    expect(await slow).toEqual({ ok: true, value: { available: true } });
    const stalled = api.workspaceProjectNameAvailability(id, 'Name');
    await vi.advanceTimersByTimeAsync(30_001);
    expect(await stalled).toMatchObject({ error: { code: 'timeout' } });
    const trickle = api.workspaceProjectNameAvailability(id, 'Name');
    for (let i = 1; i < 9; i++) {
      await vi.advanceTimersByTimeAsync(20_000);
      body.enqueue(encoder.encode(' '));
    }
    await vi.advanceTimersByTimeAsync(20_001);
    expect(await trickle).toMatchObject({ error: { code: 'timeout' } });
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});
