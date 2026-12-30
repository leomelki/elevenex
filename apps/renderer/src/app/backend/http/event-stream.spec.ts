import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { StreamLease } from './client';
import { followEvents, readEventFrames, type EventFrame } from './event-stream';

const encoder = new TextEncoder();
function body(...chunks: readonly (string | Uint8Array)[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk);
      controller.close();
    },
  });
}
async function frames(stream: ReadableStream<Uint8Array>, limit = 1000): Promise<EventFrame[]> {
  const found: EventFrame[] = [];
  for await (const frame of readEventFrames(stream, limit, () => undefined)) found.push(frame);
  return found;
}

describe('events of a stream', () => {
  it('reads events across chunks, line endings and heartbeats, and forgets one that was cut off', async () => {
    const bytes = encoder.encode(': hello\r\n\r\nid: 1\r\nevent: change\r\ndata: {"text":"🌍"}\r\n\r\nid: 2\nevent: change\ndata: {}\n\nid: 3\nevent: change\n');
    const each = [...bytes].map(byte => new Uint8Array([byte]));
    expect(await frames(body(...each))).toEqual([{ id: '1', event: 'change', data: '{"text":"🌍"}' }, { id: '2', event: 'change', data: '{}' }]);
  });

  it('refuses what is not such an event, and what is too large, and lets go of the connection', async () => {
    const invalid = { detail: { code: 'invalid-response' } };
    for (const text of ['data: {}\n\n', 'id: 1\nevent: a\ndata: {}\ndata: {}\n\n', 'event: a\nid: 1\ndata: {}\n\n'])
      await expect(frames(body(text))).rejects.toMatchObject(invalid);
    await expect(frames(body(new Uint8Array([0xff, 10, 10])))).rejects.toMatchObject(invalid);
    const large = body('x'.repeat(600), 'x'.repeat(600));
    await expect(frames(large)).rejects.toMatchObject(invalid);
    expect(large.locked).toBe(false);
  });
});

describe('following a stream', () => {
  const answer = (...chunks: readonly string[]) => new Response(body(...chunks), { headers: { 'Content-Type': 'text/event-stream' } });
  const event = (id: number) => `id: ${id}\nevent: change\ndata: {}\n\n`;
  function setup() {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(1);
    const owner = new AbortController(), fetch = vi.fn<typeof globalThis.fetch>(), interrupted = vi.fn(), received = vi.fn(() => true);
    onTestFinished(() => { owner.abort(); vi.restoreAllMocks(); vi.useRealTimers(); });
    const lease: StreamLease = { transport: { baseUrl: () => '', fetch }, scopeId: 'scope', remote: false, signal: owner.signal, close: () => owner.abort() };
    let after: string | undefined;
    const start = () => followEvents(lease, {
      limit: 1000, interrupted, refusal: status => `Refused: ${status}`, request: () => ({ path: '/events', after }),
      received: frame => { after = frame.id; return received(); },
    });
    return { owner, fetch, interrupted, received, start };
  }

  it('goes on after the last event, says once that it lost the connection, and tries less and less often', async () => {
    const { owner, fetch, interrupted, received, start } = setup();
    fetch.mockResolvedValueOnce(answer(event(1)));
    fetch.mockRejectedValue(new TypeError('offline'));
    const over = start();
    await vi.advanceTimersByTimeAsync(0);
    expect(received).toHaveBeenCalledTimes(1);
    const waits: number[] = [];
    for (let round = 0; round < 5; round++) {
      const before = Date.now(), calls = fetch.mock.calls.length;
      while (fetch.mock.calls.length === calls) await vi.advanceTimersByTimeAsync(100);
      waits.push(Date.now() - before);
    }
    expect(waits).toEqual([400, 800, 1600, 3200, 6400]);
    expect(interrupted).toHaveBeenCalledTimes(1);
    expect(fetch.mock.lastCall?.[1]?.headers).toMatchObject({ 'Last-Event-ID': '1' });
    owner.abort();
    expect(await over).toBeUndefined();
  });

  it('ends with the reason when trying again would not help', async () => {
    const { fetch, start, interrupted } = setup();
    fetch.mockResolvedValueOnce(new Response(null, { status: 401 }));
    fetch.mockResolvedValueOnce(new Response(null, { status: 404 }));
    const over = start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await over).toEqual({ code: 'http', status: 404, message: 'Refused: 404' });
    expect(interrupted).toHaveBeenCalledTimes(1);
  });

  it('gives up a silent connection, but not while heartbeats arrive', async () => {
    const { fetch, start } = setup();
    let source!: ReadableStreamDefaultController<Uint8Array>;
    fetch.mockImplementation(async (_url, init) => new Response(new ReadableStream({
      start(controller) { source = controller; init!.signal!.addEventListener('abort', () => controller.error(new Error('gone'))); },
    }), { headers: { 'Content-Type': 'text/event-stream' } }));
    void start();
    await vi.advanceTimersByTimeAsync(0);
    source.enqueue(encoder.encode(event(1)));
    for (let beat = 0; beat < 4; beat++) { await vi.advanceTimersByTimeAsync(20_000); source.enqueue(encoder.encode(': beat\n\n')); }
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(41_000);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
