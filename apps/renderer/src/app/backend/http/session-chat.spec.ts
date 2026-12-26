import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { HttpClient } from './client';
import { createSessionChatApi } from './session-chat';

const scope = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const deliveryId = '12345678-1234-4234-8234-123456789abc';
const target = { taskId: 1, sessionId: 2 };
const request = { ...target, requestId: 'read' };
const url = 'https://example.test/api/desktop-workspace/tasks/1/sessions/2/chat';
const invalid = { ok: false, error: { code: 'invalid-response' } };
const revision = 'a'.repeat(64);
const page = {
  ...target, cursor: 'cursor', reset: true, items: [], events: [], before: null, next: null,
  state: {
    provider: 'codex', phase: 'running', canInterrupt: true, error: null, model: null, models: [],
    reasoning: null, plan: false, permissionMode: null, permissionModes: [], context: null,
    queue: [], queuePaused: false, permission: null, question: null, activity: [],
  },
};
const record = (id: string, kind: string) => ({
  id, kind, text: 'text', timestamp: '2026-11-19T10:00:00Z', toolId: null, toolKind: null,
  toolName: null, input: '', error: false, truncated: false,
});
const tool = { ...record('call', 'tool_use'), toolId: 'operation', text: '' };
const heading = { ...tool, toolDetails: { revision, summary: 'pnpm test', private: 'discard' } };

function setup() {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const client = new HttpClient({ baseUrl: () => 'https://example.test', fetch });
  client.select({ id: scope, environment: { kind: 'local' } });
  onTestFinished(() => client.dispose());
  const api = createSessionChatApi(client, () => 'dark');
  const reply = (value: unknown, status = 200) => fetch.mockResolvedValueOnce(Response.json(value, { status }));
  return { api, fetch, reply };
}

describe('chat HTTP requests', () => {
  it('coalesces matching openings, validates session identity and rejects an invalid cursor before dispatch', async () => {
    const { api, fetch, reply } = setup();
    const input = {
      ...request, loadingMode: 'progressive', summarizeCompleted: true, summarizeRecent: true,
      deferToolDetails: true, opening: true,
    } as const;
    reply(page);
    const first = api.sessionChatRead(scope, input);
    const duplicate = api.sessionChatRead(scope, input);
    expect(await first).toMatchObject({ ok: true, value: target });
    expect(await duplicate).toEqual(await first);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[0]).toBe(url + '?loadingMode=progressive&summarizeCompleted=1&summarizeRecent=1&deferToolDetails=1&opening=1');
    expect(() => api.sessionChatRead(scope, { ...input, after: 'cursor' })).toThrow();
    expect(() => api.sessionChatRead(scope, { ...request, following: 'next', before: 'older' })).toThrow();
    reply({ ...page, sessionId: 3 });
    expect(await api.sessionChatRead(scope, input)).toMatchObject(invalid);
    expect(fetch).toHaveBeenCalledTimes(2);
    const proof = '1_1.0.' + revision;
    reply(page);
    expect((await api.sessionChatRead(scope, { ...input, known: proof })).ok).toBe(true);
    expect(new URL(String(fetch.mock.calls.at(-1)?.[0])).searchParams.get('known')).toBe(proof);
    for (const patch of [{ known: 'invalid' }, { before: 'edge' }, { following: 'edge' }, { deferToolDetails: undefined },
      { summarizeCompleted: undefined }, { opening: undefined, known: proof }]) {
      expect(() => api.sessionChatRead(scope, { ...input, ...patch })).toThrow();
    }
    for (const loadingMode of ['window', 'progressive', undefined] as const) {
      reply(page);
      expect((await api.sessionChatRead(scope, { ...request, loadingMode })).ok).toBe(true);
      expect(new URL(String(fetch.mock.calls.at(-1)?.[0])).searchParams.get('loadingMode')).toBe(loadingMode ?? null);
    }
  });

  it('pins edits to a validated saved prompt and bounds the original text', async () => {
    const { api, fetch, reply } = setup();
    const edit = { ...target, itemId: 'saved:prompt', text: 'Original', revision, laterPrompts: 1, keepsContext: true };
    const read = () => api.sessionChatPromptEdit(scope, { ...request, itemId: edit.itemId });
    expect(() => api.sessionChatPromptEdit(scope, { ...request, itemId: '' })).toThrow();
    reply(edit);
    expect(await read()).toEqual({ ok: true, value: edit });
    expect(fetch.mock.calls[0]?.[0]).toBe(url + '/prompt-edit?itemId=saved%3Aprompt');
    for (const patch of [{ sessionId: 3 }, { revision: '' }, { itemId: 'another' }, { keepsContext: 1 },
      { laterPrompts: -1 }, { text: 'x'.repeat(64001) }]) {
      reply({ ...edit, ...patch });
      expect(await read()).toMatchObject(invalid);
    }
  });

  it('only cancels the named read on its own scope and permits an immediate replacement', async () => {
    const { api, fetch, reply } = setup();
    const input = { ...request, deliveryId };
    expect(() => api.sessionChatDelivery(scope, { ...input, deliveryId: '../other' })).toThrow();
    fetch.mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }));
    const first = api.sessionChatDelivery(scope, input);
    const signal = fetch.mock.calls[0]?.[1]?.signal;
    await api.sessionChatCancel('other', request.requestId);
    await api.sessionChatCancel(scope, 'rea');
    expect(signal?.aborted).toBe(false);
    await api.sessionChatCancel(scope, request.requestId);
    expect(signal?.aborted).toBe(true);
    reply({ ...target, deliveryId, status: 'accepted', private: 'discard' });
    const replacement = api.sessionChatDelivery(scope, input);
    expect((await first).ok).toBe(false);
    expect(await replacement).toEqual({ ok: true, value: { ...target, deliveryId, status: 'accepted' } });
    expect(fetch.mock.calls[1]?.[0]).toBe(url + '/delivery/' + deliveryId);
    reply({ ...target, deliveryId: 'another-id', status: 'accepted' });
    expect(await api.sessionChatDelivery(scope, input)).toMatchObject(invalid);
    reply({ ...target, deliveryId, sessionId: 10, status: 'accepted' });
    expect(await api.sessionChatDelivery(scope, input)).toMatchObject(invalid);
  });

  it('sends a sanitized command and delivery ID, preserves uncertainty and never replays a lost prompt', async () => {
    const { api, fetch, reply } = setup();
    const action = { type: 'send', text: 'Hello', queue: false, injected: 'discard' } as const;
    const send = () => api.sessionChatCommand(scope, { ...target, deliveryId, action });
    fetch.mockRejectedValueOnce(new Error('private transport error'));
    expect(await send()).toMatchObject({ ok: false, error: { code: 'outcome-unknown' } });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(url, expect.objectContaining({ method: 'POST' }));
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
      type: 'send', text: 'Hello', queue: false, deliveryId, artefactTheme: 'dark',
    });
    for (const [code, message] of [
      ['chat_agent_failed', 'The agent could not start.'],
      ['chat_agent_stopped', 'The agent stopped before it was sent.'],
      ['chat_message_rejected', 'The agent did not accept it.'],
      ['unknown', 'The operation conflicts with the current workspace state.'],
    ]) {
      reply({ code, message: 'private backend text' }, 409);
      expect(await send()).toEqual({ ok: false, error: { code: 'http', status: 409, message } });
    }
    reply({ accepted: true });
    expect(await send()).toEqual({ ok: true, value: { accepted: true } });
  });

  it('validates media identities and MIME types without exposing file references', async () => {
    const { api, fetch, reply } = setup();
    const input = { ...request, itemId: 'image', mediaId: '0' };
    const media = { itemId: 'image', mediaId: '0', source: 'data:image/png;base64,iVBORw0KGgo=' };
    reply(media);
    expect(await api.sessionChatMedia(scope, input)).toEqual({ ok: true, value: media });
    expect(fetch.mock.calls[0]?.[0]).toBe(url + '/media?itemId=image&mediaId=0');
    expect(() => api.sessionChatMedia(scope, { ...input, mediaId: '../private.png' })).toThrow();
    for (const bad of [{ itemId: 'other' }, { mediaId: '1' }, { source: 'file:///private/secret.png' },
      { source: 'data:image/svg+xml;base64,PHN2Zz4=' }]) {
      reply({ ...media, ...bad });
      expect(await api.sessionChatMedia(scope, input)).toMatchObject(invalid);
    }
  });

  it('counts padded upload bytes, checks limits and validates each receipt', async () => {
    const { api, fetch, reply } = setup();
    const input = { ...request, id: deliveryId, name: 'notes.txt', size: 2, offset: 0, data: 'YWI=' };
    for (const bad of [{ size: 21 * 1024 * 1024 }, { offset: -1 }, { size: 1 }, { data: '!' }, { data: 'A'.repeat(700000) }])
      expect(() => api.sessionChatUpload(scope, { ...input, ...bad })).toThrow();
    expect(fetch).not.toHaveBeenCalled();
    const receipt = { id: input.id, offset: 2, path: '/private/notes.txt' };
    reply(receipt);
    expect(await api.sessionChatUpload(scope, input)).toEqual({ ok: true, value: receipt });
    expect(fetch).toHaveBeenCalledWith(url + '/attachments', expect.objectContaining({ method: 'POST' }));
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
      id: input.id, name: input.name, size: 2, offset: 0, data: 'YWI=',
    });
    reply({ ...receipt, offset: 1 });
    expect(await api.sessionChatUpload(scope, input)).toMatchObject(invalid);
  });

  it('confines child reads to a valid agent, cursor and matching backend scope', async () => {
    const { api, fetch, reply } = setup();
    const input = { ...request, agentId: 'child' };
    reply({ agentId: 'child', label: 'Reviewer', status: 'running', prompt: '', model: null, context: null,
      items: [], before: null, availability: 'starting', message: '' });
    expect((await api.sessionChatAgent(scope, input)).ok).toBe(true);
    expect(fetch.mock.calls[0]?.[0]).toBe(url + '/agent?agentId=child');
    expect(() => api.sessionChatAgent(scope, { ...input, agentId: '../other' })).toThrow();
    expect(() => api.sessionChatAgent(scope, { ...input, before: '../path' })).toThrow();
    expect(await api.sessionChatAgent('other', input)).toMatchObject({ ok: false, error: { code: 'stale-scope' } });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('chat history and activity', () => {
  const prompt = record('prompt', 'user');
  const work = { ...request, turnId: 'prompt', revision, offset: 0 };
  const batch = { ...work, deferToolDetails: true, limit: 512 } as const;
  const ordinary = { ...target, turnId: 'prompt', revision, offset: 0, total: 2, nextOffset: 1,
    items: [{ ...record('call', 'tool_use'), receipt: { id: 'result', error: false } }] };

  it('only accepts opted-in summaries and checks event counts and change totals', async () => {
    const { api, reply } = setup();
    const summary = { revision, endId: 'reply', beforeReply: 1, total: 1, counts: { run: 1 },
      failures: 0, reply: [record('reply', 'assistant')] };
    const compact = { ...request, loadingMode: 'progressive', summarizeCompleted: true } as const;
    const read = (completedTurn: unknown) => {
      reply({ ...page, items: [{ ...prompt, completedTurn }] });
      return api.sessionChatRead(scope, compact);
    };
    expect(await read(summary)).toMatchObject({ ok: true, value: { items: [{ completedTurn: { revision } }] } });
    reply({ ...page, items: [{ ...prompt, completedTurn: summary }] });
    expect(await api.sessionChatRead(scope, { ...request, loadingMode: 'progressive' })).toMatchObject(invalid);
    expect(await read({ ...summary, total: 2, events: 1 })).toMatchObject({
      ok: true, value: { items: [{ completedTurn: { events: 1 } }] },
    });
    for (const patch of [{ events: 1 }, { events: -1 }, { events: 0.5 }, { total: 0 }, { beforeReply: 2 },
      { counts: { run: 2 } }, { reply: [record('tool', 'tool_use')] }]) {
      expect(await read({ ...summary, ...patch })).toMatchObject(invalid);
    }
    const changes = { total: 14, files: [{ path: 'retry.ts', status: 'M', add: 2, del: 1 }], lineTotals: { add: 216, del: 339 } };
    expect(await read({ ...summary, changes })).toMatchObject({ ok: true, value: { items: [{ completedTurn: { changes } }] } });
    const full = (turnChanges: unknown) => {
      reply({ ...page, items: [{ ...prompt, turnChanges }] });
      return api.sessionChatRead(scope, { ...request, loadingMode: 'window' });
    };
    expect(await full(changes)).toMatchObject({ ok: true, value: { items: [{ turnChanges: changes }] } });
    for (const patch of [{ lineTotals: { add: 1, del: 10 } }, { total: 1 }, { lineTotals: { add: 5, del: -1 } }])
      expect(await full({ ...changes, ...patch })).toMatchObject(invalid);
  });

  it('retains paired tool references on both history and event rows only when requested', async () => {
    const { api, reply } = setup();
    const call = { ...heading, receipt: { id: 'result', error: true, toolDetails: { revision, meta: 'Exit 1' } } };
    const result = { ...record('result', 'tool_result'), text: '', toolId: 'operation', error: true,
      toolDetails: { revision, meta: 'Exit 1' }, invocation: { id: 'call', toolKind: 'bash', toolDetails: heading.toolDetails } };
    const compact = { ...page, items: [call, result], events: [{ type: 'item', item: call }] };
    const input = { ...request, loadingMode: 'window', deferToolDetails: true } as const;
    reply(compact);
    const toolDetails = { revision, summary: 'pnpm test' };
    const parsed = await api.sessionChatRead(scope, input);
    expect(parsed).toMatchObject({
      ok: true, value: {
        items: [{ toolDetails }, { invocation: { id: 'call', toolKind: 'bash', toolDetails } }],
        events: [{ item: { toolDetails, receipt: call.receipt } }],
      },
    });
    expect(JSON.stringify(parsed)).not.toContain('discard');
    reply(compact);
    expect(await api.sessionChatRead(scope, { ...request, loadingMode: 'window' })).toMatchObject(invalid);
    for (const bad of [
      { ...heading, input: 'unexpected' }, { ...heading, kind: 'assistant' }, { ...heading, toolDetails: { revision: 'invalid' } },
      { ...result, invocation: { ...result.invocation, id: 'result' } }, { ...result, toolDetails: undefined },
      { ...heading, receipt: { ...call.receipt, id: 'call' } },
    ]) {
      reply({ ...compact, items: [bad] });
      expect(await api.sessionChatRead(scope, input)).toMatchObject(invalid);
    }
  });

  it('checks activity identities and pagination against negotiated batch limits', async () => {
    const { api, fetch, reply } = setup();
    for (const patch of [{ offset: 0.5 }, { revision: 'old' }, { limit: 512 }])
      expect(() => api.sessionChatTurnWork(scope, { ...work, ...patch })).toThrow();
    for (const limit of [0, 513]) expect(() => api.sessionChatTurnWork(scope, { ...batch, limit })).toThrow();
    expect(await api.sessionChatTurnWork('other', work)).toMatchObject({ ok: false, error: { code: 'stale-scope' } });
    expect(fetch).not.toHaveBeenCalled();
    reply({ ...ordinary, private: 'discard' });
    expect(await api.sessionChatTurnWork(scope, work)).toEqual({ ok: true, value: ordinary });
    expect(fetch.mock.calls[0]?.[0]).toBe(url + '/turn-work?turnId=prompt&revision=' + revision + '&offset=0');
    for (const patch of [{ sessionId: 10 }, { turnId: 'another' }, { offset: 1 }, { nextOffset: 2 },
      { items: [record('person', 'user')] }, { items: Array(41).fill(record('call', 'tool_use')) }]) {
      reply({ ...ordinary, ...patch });
      expect(await api.sessionChatTurnWork(scope, work)).toMatchObject(invalid);
    }
    const receipt = { id: 'result', error: false, toolDetails: { revision, meta: 'Exit 0' } };
    reply({ ...ordinary, items: [{ ...heading, receipt }] });
    expect(await api.sessionChatTurnWork(scope, { ...work, deferToolDetails: true })).toMatchObject({
      ok: true, value: { items: [{ receipt }] },
    });
    expect(fetch.mock.calls.at(-1)?.[0]).toMatch(/deferToolDetails=1$/);
    const large = { ...ordinary, total: 105, nextOffset: null,
      items: Array.from({ length: 105 }, (_, index) => record('activity-' + index, 'assistant')) };
    reply(large);
    expect(await api.sessionChatTurnWork(scope, batch)).toMatchObject({ ok: true, value: { items: large.items } });
    expect(fetch.mock.calls.at(-1)?.[0]).toMatch(/deferToolDetails=1&limit=512$/);
    reply(large);
    expect(await api.sessionChatTurnWork(scope, { ...work, deferToolDetails: true })).toMatchObject(invalid);
  });

  it('requests a complete first timeline, validates continuations and accepts legacy rows', async () => {
    const { api, fetch, reply } = setup();
    const input = { ...batch, timeline: true } as const;
    expect(() => api.sessionChatTurnWork(scope, { ...work, timeline: true })).toThrow();
    const call = { kind: 'call', id: 'call', toolKind: 'bash', label: 'pnpm test', resultId: 'result' };
    const timeline = { ...ordinary, items: undefined, nextOffset: null, timeline: [{ ...call, input: 'discard' }, null] };
    reply(timeline);
    expect(await api.sessionChatTurnWork(scope, input)).toMatchObject({ ok: true, value: { timeline: [call, null] } });
    expect(fetch.mock.calls.at(-1)?.[0]).toMatch(/limit=512&timeline=1&complete=1$/);
    reply({ ...timeline, total: 8193, timeline: [call, ...Array(8192).fill(null)] });
    const large = await api.sessionChatTurnWork(scope, input);
    expect(large.ok && 'timeline' in large.value && large.value.timeline.length).toBe(8193);
    reply({ ...timeline, offset: 1, timeline: [null] });
    expect(await api.sessionChatTurnWork(scope, { ...input, offset: 1 })).toMatchObject({ ok: true, value: { timeline: [null] } });
    expect(fetch.mock.calls.at(-1)?.[0]).toMatch(/offset=1&deferToolDetails=1&limit=512&timeline=1$/);
    reply(timeline);
    expect(await api.sessionChatTurnWork(scope, batch)).toMatchObject(invalid);
    for (const patch of [
      { timeline: [{ ...call, label: 'x'.repeat(121) }, null] }, { timeline: [{ ...call, fullLabel: 'x'.repeat(501) }, null] },
      { timeline: [{ ...call, resultId: 'prompt' }, null] }, { timeline: [call, call] }, { nextOffset: 2 },
    ]) {
      reply({ ...timeline, ...patch });
      expect(await api.sessionChatTurnWork(scope, input)).toMatchObject(invalid);
    }
    const fullLabel = 'src/' + 'long-directory/'.repeat(12) + 'index.ts';
    const fullMeta = 'long-connection-name-'.repeat(3);
    reply({ ...timeline, timeline: [{ ...call, fullLabel, meta: fullMeta.slice(0, 40), fullMeta }, null] });
    expect(await api.sessionChatTurnWork(scope, input)).toMatchObject({
      ok: true, value: { timeline: [{ ...call, label: fullLabel, meta: fullMeta }, null] },
    });
    reply(ordinary);
    expect(await api.sessionChatTurnWork(scope, input)).toEqual({ ok: true, value: ordinary });
  });

  it('matches review evidence to the requested source and revision, including older replies', async () => {
    const { api, fetch, reply } = setup();
    const review = { ...request, turnId: 'prompt', offset: 0 };
    const response = { turnId: 'prompt', revision, offset: 0, nextOffset: null, files: [], total: 0, content: null };
    reply(response);
    expect((await api.sessionChatChanges(scope, review)).ok).toBe(true);
    const provider = { ...response, source: 'provider', sources: ['provider', 'command'], total: 1,
      files: [{ path: 'file.txt', status: 'A', add: 1, del: 0 }],
      content: { path: 'file.txt', nextOffset: null, lines: [{ id: '1', kind: 'add', text: 'new', evidence: 'Apply patch · patch' }] } };
    const input = { ...review, source: 'provider', path: 'file.txt', revision } as const;
    reply(provider);
    expect(await api.sessionChatChanges(scope, input)).toMatchObject({ ok: true, value: { content: provider.content } });
    expect(fetch.mock.calls.at(-1)?.[0]).toMatch(/source=provider/);
    for (const patch of [{ source: 'command' }, { revision: 'b'.repeat(64) }]) {
      reply({ ...provider, ...patch });
      expect(await api.sessionChatChanges(scope, input)).toMatchObject(invalid);
    }
  });

  it('confines tool details to matching evidence references, paired records and the requested turn', async () => {
    const { api, fetch, reply } = setup();
    const item = { id: 'call', revision }, receipt = { id: 'result', revision };
    const input = { ...request, item, result: receipt };
    const body = { ...item, record: { ...tool, input: 'bounded command' } };
    const output = { ...receipt, record: { ...record('result', 'tool_result'), toolId: 'operation' } };
    const complete = { ...target, item: body, result: output };
    expect(() => api.sessionChatToolDetails(scope, { ...input, result: item })).toThrow();
    expect(() => api.sessionChatToolDetails(scope, { ...input, item: { ...item, revision: 'short' } })).toThrow();
    expect(await api.sessionChatToolDetails('other', input)).toMatchObject({ ok: false, error: { code: 'stale-scope' } });
    reply(complete);
    expect(await api.sessionChatToolDetails(scope, input)).toEqual({ ok: true, value: complete });
    expect(fetch.mock.calls.at(-1)?.[0]).toBe(url + '/tool-details?itemId=call&revision=' + revision + '&resultId=result&resultRevision=' + revision);
    const saved = { ...input, turnId: 'prompt' };
    reply({ ...complete, turnId: 'prompt' });
    expect(await api.sessionChatToolDetails(scope, saved)).toMatchObject({ ok: true, value: { turnId: 'prompt' } });
    expect(fetch.mock.calls.at(-1)?.[0]).toMatch(/turnId=prompt/);
    expect(() => api.sessionChatToolDetails(scope, { ...saved, result: { ...receipt, revision: 'b'.repeat(64) } })).toThrow();
    reply({ ...complete, turnId: 'other' });
    expect(await api.sessionChatToolDetails(scope, saved)).toMatchObject(invalid);
    for (const patch of [
      { taskId: 6 }, { result: undefined }, { item: { ...body, revision: 'b'.repeat(64) } },
      { result: { ...output, record: { ...output.record, toolId: 'different-tool' } } },
      { item: { ...body, record: { ...body.record, input: 'x'.repeat(16001) } } },
    ]) {
      reply({ ...complete, ...patch });
      expect(await api.sessionChatToolDetails(scope, input)).toMatchObject(invalid);
    }
  });
});
