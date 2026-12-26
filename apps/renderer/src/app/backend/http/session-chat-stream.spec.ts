import { SESSION_CHAT_STREAM_FRAME_BYTES, type SessionChatStreamEvent, type SessionChatWatch } from '@elevenex/shared';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createBackendApi } from './api';
import { HttpClient } from './client';
import { parseChatStreamPage, readChatEventFrames } from './session-chat-stream-reader';

const scope = crypto.randomUUID();
const watch: SessionChatWatch = { taskId: 1, sessionId: 2, watchId: 'reader', loadingMode: 'progressive' };
const proof = '1_1.0.' + 'a'.repeat(64);
const path = '/api/desktop-workspace/tasks/1/sessions/2/chat/events?loadingMode=progressive';
const cursor = (sequence: number) => 'a'.repeat(36) + `:${sequence}:0`;
const packet = (sequence: number, patch: object = {}) => ({
  taskId: 1, sessionId: 2, cursor: cursor(sequence), reset: sequence === 1,
  items: [], events: [], before: null, next: null,
  state: {
    provider: 'codex', phase: 'running', canInterrupt: true, error: null, model: null, models: [],
    reasoning: null, plan: false, permissionMode: null, permissionModes: [], context: null,
    queue: [], queuePaused: false, permission: null, question: null, activity: [],
  },
  ...patch,
});
const frame = (sequence: number, patch?: object) => {
  const page = packet(sequence, patch);
  const after = sequence === 1 ? null : cursor(sequence - 1);
  return `id: ${page.cursor}\nevent: chat\ndata: ${JSON.stringify({ after, page })}\n\n`;
};
const headers = { 'content-type': 'text/event-stream; charset=utf-8' };
const encoder = new TextEncoder();
const response = (...chunks: Uint8Array[]) => new Response(new ReadableStream({
  start(controller) {
    for (const chunk of chunks) controller.enqueue(chunk);
    controller.close();
  },
}), { headers });

function setup() {
  vi.useFakeTimers();
  const fetch = vi.fn<typeof globalThis.fetch>();
  const baseUrl = vi.fn<(scope: string, request: string) => string>(() => '');
  const client = new HttpClient({ baseUrl, fetch });
  client.select({ id: scope, environment: { kind: 'local' } });
  onTestFinished(() => { client.dispose(); vi.useRealTimers(); });
  const receive = vi.fn<(event: SessionChatStreamEvent) => boolean | Promise<boolean>>(() => true);
  return { client, api: createBackendApi(client), fetch, baseUrl, receive };
}

describe('live chat HTTP', () => {
  it('awaits store application before reading ahead or resuming after partial EOF', async () => {
    const { api, fetch, baseUrl, receive } = setup();
    fetch.mockResolvedValueOnce(response(encoder.encode(': connected\r\n\r\n' + frame(1) + frame(2).slice(0, -2))));
    const delta = { type: 'delta', id: 'item', text: ' \u{1f30d}' };
    const bytes = encoder.encode(frame(2, { events: [delta] }) + frame(3, { state: undefined }));
    const split = bytes.indexOf(0xf0) + 2;
    fetch.mockResolvedValueOnce(response(bytes.subarray(0, split), bytes.subarray(split)));
    let accept!: (accepted: boolean) => void;
    const pending = () => new Promise<boolean>(resolve => { accept = resolve; });
    receive.mockImplementationOnce(pending).mockReturnValueOnce(true).mockImplementationOnce(pending);
    const stream = api.sessionChatStream(scope, { ...watch, opening: true, known: proof }, receive);
    expect(await stream.started).toEqual({ ok: true, value: { accepted: true } });
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(path + '&opening=1&known=' + proof, expect.objectContaining({
      method: 'GET', headers: { Accept: 'text/event-stream' }, redirect: 'error', credentials: 'omit', cache: 'no-store',
    }));
    expect(receive).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      type: 'page', taskId: 1, sessionId: 2, watchId: 'reader', scopeId: scope, delivery: 1,
    }));
    accept(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(baseUrl.mock.calls.map(([id]) => id)).toEqual([scope, scope]);
    expect(baseUrl.mock.calls[0]![1]).not.toBe(baseUrl.mock.calls[1]![1]);
    expect(fetch).toHaveBeenLastCalledWith(path, expect.objectContaining({
      headers: { Accept: 'text/event-stream', 'Last-Event-ID': cursor(1) },
    }));
    expect(receive.mock.calls.map(([event]) => event.type)).toEqual(['page', 'reconnecting', 'page']);
    expect(receive.mock.lastCall?.[0]).toMatchObject({ delivery: 2, page: { events: [delta] } });
    accept(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(receive.mock.calls[3]?.[0]).toMatchObject({ delivery: 3, page: { cursor: cursor(3) } });
    stream.close();
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('cancels replacement, scope changes and disposal even during store application', async () => {
    const { api, client, fetch, receive } = setup();
    fetch.mockImplementation(async () => response(encoder.encode(frame(1) + frame(2))));
    receive.mockImplementation(() => new Promise(() => {}));
    const first = api.sessionChatStream(scope, watch, receive);
    await vi.advanceTimersByTimeAsync(0);
    const signal = (index: number) => fetch.mock.calls[index]![1]!.signal!;
    expect(signal(0).aborted).toBe(false);
    api.sessionChatStream(scope, { ...watch, watchId: 'next' }, receive);
    first.close();
    expect(signal(0).aborted).toBe(true);
    expect(signal(1).aborted).toBe(false);
    client.select(null);
    expect(signal(1).aborted).toBe(true);
    expect(await api.sessionChatStream(scope, watch, receive).started).toMatchObject({ error: { code: 'stale-scope' } });
    client.select({ id: scope, environment: { kind: 'local' } });
    api.sessionChatStream(scope, watch, receive);
    client.dispose();
    expect(signal(2).aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(receive).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it.each(['declined', 'rejected', 'stalled'])('never replays a %s application', async kind => {
    const { api, fetch, receive } = setup();
    fetch.mockResolvedValueOnce(response(encoder.encode(frame(1) + frame(2))));
    receive.mockImplementationOnce(() => {
      if (kind === 'stalled') return new Promise(() => {});
      if (kind === 'rejected') return Promise.reject(new Error('store failed'));
      return false;
    });
    api.sessionChatStream(scope, watch, receive);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(receive).toHaveBeenCalledTimes(2);
    expect(receive.mock.lastCall?.[0]).toMatchObject({ type: 'closed', error: { code: 'unavailable' } });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('keeps a progressing remote opening past 45 seconds and aborts a later idle socket', async () => {
    const { api, client, fetch, receive } = setup();
    const remote = crypto.randomUUID();
    client.select({ id: remote, environment: { kind: 'remote', hostId: 'host' } });
    let body!: ReadableStreamDefaultController<Uint8Array>;
    fetch.mockImplementationOnce(async (_, init) => new Response(new ReadableStream({
      start(controller) {
        body = controller;
        init!.signal!.addEventListener('abort', () => controller.error(new Error('idle')));
      },
    }), { headers })).mockResolvedValueOnce(new Response(null, { status: 403 }));
    api.sessionChatStream(remote, watch, receive);
    await vi.advanceTimersByTimeAsync(24_000);
    body.enqueue(encoder.encode(frame(1).slice(0, 50)));
    await vi.advanceTimersByTimeAsync(27_000);
    body.enqueue(encoder.encode(frame(1).slice(50)));
    await vi.advanceTimersByTimeAsync(100);
    expect(receive.mock.calls.map(([event]) => event.type)).toEqual(['page']);
    await vi.advanceTimersByTimeAsync(42_000);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1]?.[1]?.headers).toMatchObject({ 'Last-Event-ID': cursor(1) });
    expect(receive.mock.lastCall?.[0]).toMatchObject({ error: { status: 403 } });
  });

  it('reconnects an idle stream and stops on revoked access', async () => {
    const { api, fetch, receive } = setup();
    fetch.mockImplementationOnce(async (_url, init) => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(frame(1)));
        init!.signal!.addEventListener('abort', () => controller.error(new Error('idle')));
      },
    }), { headers }));
    fetch.mockResolvedValueOnce(new Response(null, { status: 401 }));
    api.sessionChatStream(scope, watch, receive);
    await vi.advanceTimersByTimeAsync(39_999);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(receive.mock.calls.map(([event]) => event.type)).toEqual(['page', 'reconnecting', 'closed']);
    expect(receive.mock.lastCall?.[0]).toMatchObject({ error: { code: 'http', status: 401 } });
  });

  it('rejects invalid watches before fetching', async () => {
    const { api, fetch, receive } = setup();
    for (const patch of [{ after: 'bad' }, { after: cursor(1), opening: true as const }, { known: proof }]) {
      expect(await api.sessionChatStream(scope, { ...watch, ...patch }, receive).started).toMatchObject({ ok: false });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects oversized partial frames and inconsistent pages', async () => {
    const parse = (after: string | null, page: ReturnType<typeof packet>, expected = after) => parseChatStreamPage({
      id: page.cursor, json: JSON.stringify({ after, page }),
    }, watch, expected ?? undefined);
    expect(() => parse(cursor(1), packet(2), cursor(4))).toThrow();
    expect(() => parse(cursor(4), packet(2))).toThrow();
    expect(() => parse(cursor(1), packet(1))).toThrow();
    expect(() => parse(null, packet(1, { sessionId: 3 }))).toThrow();
    expect(() => parse(cursor(1), packet(2, { events: [
      { type: 'delta', id: 'duplicate', text: 'one' }, { type: 'delta', id: 'duplicate', text: 'two' },
    ] }))).toThrow();
    const body = response(new Uint8Array(SESSION_CHAT_STREAM_FRAME_BYTES).fill(65), encoder.encode('x')).body!;
    await expect(readChatEventFrames(body, () => undefined).next()).rejects.toMatchObject({ detail: { code: 'invalid-response' } });
    expect(body.locked).toBe(false);
  });

  it('accepts negotiated conditional opening ranges only with a proof', () => {
    const page = packet(1, { cacheVersion: 1, reuse: [{ at: 0, from: 0, count: 1 }] });
    const data = { id: page.cursor, json: JSON.stringify({ after: null, page }) };
    expect(parseChatStreamPage(data, { ...watch, opening: true, known: proof }).reuse).toEqual([{ at: 0, from: 0, count: 1 }]);
    expect(() => parseChatStreamPage(data, watch)).toThrow();
  });
});
