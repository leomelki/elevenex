import type { InboxCommand } from '@elevenex/shared';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { previewInbox } from '../../../../preview/inbox-fixture';
import { createBackendApi } from './api';
import { HttpClient } from './client';
import type { RequestSample } from './transport';

const scope = crypto.randomUUID(), requestId = crypto.randomUUID();
const decision = previewInbox()[0]!, result = previewInbox()[1]!;
const row = decision.outcome;
const command: InboxCommand = { kind: 'answer', requestId, outcomeId: row.id, generation: row.generation, revision: row.revision, decisionId: 48, text: 'Keep it optional.' };
const receipt = { requestId, outcomeId: row.id, eventId: 49, generation: row.generation, revision: row.revision + 1 };
const invalid = { ok: false, error: { code: 'invalid-response' } };
const base = '/api/desktop-workspace/inbox';

function setup() {
  const fetch = vi.fn<typeof globalThis.fetch>(), samples: RequestSample[] = [];
  const client = new HttpClient({ baseUrl: () => '', fetch, observe: sample => samples.push(sample) });
  client.select({ id: scope, environment: { kind: 'remote', hostId: 'host' } });
  onTestFinished(() => client.dispose());
  return { client, fetch, api: createBackendApi(client), samples, reply: (value: unknown) => fetch.mockResolvedValueOnce(Response.json(value)) };
}

describe('scoped Inbox HTTP', () => {
  it('coalesces only matching windows and validates bounded, ordered rows and project membership', async () => {
    const { api, fetch, reply } = setup();
    const page = { items: [row], attention: 1, ready: 0, before: row.id, lead: row, mainReady: true };
    const query = { projectId: 1, before: 9, limit: 1, attentionOnly: true };
    reply(page);
    const first = api.inbox(scope, query);
    expect(api.inbox(scope, query)).toBe(first);
    expect(await first).toEqual({ ok: true, value: page });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(base + '?limit=1&before=9&projectId=1&attentionOnly=true', expect.objectContaining({ method: 'GET' }));
    for (const bad of [{ items: [row, row] }, { items: [{ ...row, projectId: 2 }] }, { before: 500 }, { mainReady: 'yes' }, { lead: { ...row, role: 'main' } },
      { items: [{ ...row, state: 'published' }] }, { items: [{ ...row, revision: 0 }] }, { items: [{ ...row, ownerId: 2.5 }] }]) {
      reply({ ...page, ...bad });
      expect(await api.inbox(scope, query)).toMatchObject(invalid);
    }
  });

  it('checks detail IDs, result provenance and event boundaries before painting', async () => {
    const { api, fetch, reply } = setup();
    reply(result);
    expect(await api.inboxDetail(scope, result.outcome.id, 38)).toEqual({ ok: true, value: result });
    expect(fetch.mock.calls[0]?.[0]).toBe(base + '/4?before=38');
    for (const patch of [{ outcome: row }, { result: { ...result.result, id: 8 } }, { result: { ...result.result, kind: 'activity' } },
      { events: [...result.events, ...result.events] }, { decisions: [{ ...decision.decisions[0], choices: Array(9).fill('x') }] }]) {
      reply({ ...result, ...patch });
      expect(await api.inboxDetail(scope, result.outcome.id)).toMatchObject(invalid);
    }
    reply(result);
    expect(await api.inboxDetail(scope, result.outcome.id, 37)).toMatchObject(invalid);
  });

  it('refuses bad destinations and ambiguous commands before network access', () => {
    const { api, fetch } = setup();
    for (const patch of [{ generation: 0 }, { revision: NaN }, { kind: 'publish' }, { requestId: '../receipts' }, { decisionId: null },
      { text: '  ' }, { text: 'x'.repeat(16_385) }, { kind: 'new', projectId: -1 }, { kind: 'accept', resultId: '5' }]) {
      expect(() => Reflect.apply(api.inboxCommand, api, [scope, { ...command, ...patch }])).toThrow();
    }
    expect(() => api.inbox(scope, { limit: 81 })).toThrow();
    expect(() => api.inbox(scope, { before: -1 })).toThrow();
    expect(() => api.inboxReceipt(scope, 'not-an-id')).toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('preserves the verbatim goal, never replays a command and redacts receipt ids from diagnostics', async () => {
    const { api, fetch, samples, reply } = setup();
    reply(receipt);
    const newGoal = { kind: 'new', text: '  Preserve the original.\n', requestId, projectId: 1 } as const;
    expect(await api.inboxCommand(scope, newGoal)).toEqual({ ok: true, value: receipt });
    expect(fetch.mock.calls[0]?.[0]).toBe(base + '/commands');
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({ method: 'POST', body: JSON.stringify({ requestId, kind: 'new', projectId: 1, text: newGoal.text }) });
    fetch.mockRejectedValueOnce(new TypeError('connection lost'));
    expect(await api.inboxCommand(scope, command)).toMatchObject({ ok: false, error: { code: 'outcome-unknown' } });
    expect(fetch).toHaveBeenCalledTimes(2);
    reply(receipt);
    expect(await api.inboxReceipt(scope, requestId)).toEqual({ ok: true, value: receipt });
    expect(samples.at(-1)?.route).toBe(base + '/receipts/:id');
    expect(JSON.stringify(samples)).not.toContain(requestId);
    reply({ ...receipt, outcomeId: 45 });
    expect(await api.inboxCommand(scope, command)).toMatchObject({ ok: false, error: { code: 'outcome-unknown' } });
    reply({ ...receipt, requestId: crypto.randomUUID() });
    expect(await api.inboxReceipt(scope, requestId)).toMatchObject(invalid);
    reply(null);
    expect(await api.inboxReceipt(scope, requestId)).toEqual({ ok: true, value: null });
  });

  it('discards same-id results from a previous machine', async () => {
    const { api, client, reply } = setup();
    reply(result);
    const pending = api.inboxDetail(scope, result.outcome.id);
    client.select({ id: crypto.randomUUID(), environment: { kind: 'local' } });
    expect(await pending).toMatchObject({ ok: false, error: { code: 'stale-scope' } });
  });
});
