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
