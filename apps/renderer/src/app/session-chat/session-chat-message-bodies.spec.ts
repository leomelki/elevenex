import { describe, expect, it, vi } from 'vitest';
import type { BackendResult, SessionChatContent, SessionChatContentRead, SessionChatRecord } from '@elevenex/shared';
import { SessionChatMessageBodies } from './session-chat-message-bodies';

const selection = { scopeId: 'scope', taskId: 1, sessionId: 2 };
const prefix = 'x'.repeat(16_000);
const answer = (suffix: string, version: string): SessionChatRecord => ({
  id: 'answer', kind: 'assistant', text: prefix, timestamp: '', toolId: null, toolKind: null,
  toolName: null, input: '', error: false, truncated: true,
  textSource: { total: prefix.length + suffix.length, revision: version.repeat(64) },
});

function setup() {
  const pending: {
    input: SessionChatContentRead;
    resolve: (value: BackendResult<SessionChatContent>) => void;
  }[] = [];
  const client = {
    content: vi.fn((_scope: string, input: SessionChatContentRead) =>
      new Promise<BackendResult<SessionChatContent>>(resolve => pending.push({ input, resolve }))),
    cancel: vi.fn(),
  };
  const bodies = new SessionChatMessageBodies(client);
  bodies.select(selection);
  function page(text: string, nextOffset: number | null = null) {
    const { input, resolve } = pending.shift()!;
    resolve({ ok: true, value: {
      itemId: input.itemId, part: input.part, offset: input.offset, text,
      revision: input.textSource?.revision,
      total: input.textSource?.total ?? text.length, nextOffset,
    } });
  }
  async function settle() {
    for (let n = 0; n < 5; n++) await Promise.resolve();
  }
  return { bodies, pending, page, client, settle };
}

describe('inline message bodies', () => {
  it('finishes a revision while live appends arrive and catches up to the latest reference', async () => {
    const { bodies, pending, page, client, settle } = setup();
    const first = answer('First revision', 'a');
    const second = answer('First revision and second', 'b');
    const latest = answer('First revision and second and final', 'c');
    bodies.sync([first], true);
    page('First ', prefix.length + 6);
    await settle();
    bodies.sync([second], true);
    bodies.sync([latest], true);
    expect(client.cancel).not.toHaveBeenCalled();
    expect(pending[0]?.input.textSource).toBe(first.textSource);
    page('revision');
    await settle();
    expect(bodies.text(latest).text).toBe(prefix + 'First revision');
    expect(pending[0]?.input.textSource).toBe(latest.textSource);
    page('First revision and second and final');
    await settle();
    expect(bodies.text(latest).text).toBe(prefix + 'First revision and second and final');
  });

  it('replaces a same-prefix rewrite and discards late results after navigation', async () => {
    const { bodies, pending, page, client, settle } = setup();
    const first = answer('Initial', 'a');
    const rewrite = answer('Different and longer', 'b');
    bodies.sync([first], true);
    page('Initial');
    await settle();
    bodies.sync([rewrite], true);
    page('Different and longer');
    await settle();
    expect(bodies.text(rewrite).text).toBe(prefix + 'Different and longer');
    const later = answer('Different and longer still', 'c');
    bodies.sync([later], true);
    const requestId = pending[0]?.input.requestId;
    bodies.select({ ...selection, sessionId: 3 });
    expect(client.cancel).toHaveBeenCalledWith(selection.scopeId, requestId);
    page('Different and longer still');
    await settle();
    expect(bodies.text(later).text).toBe(prefix);
  });

  it('uses the original content reader for saved records from older engines', async () => {
    const { bodies, pending, page, settle } = setup();
    const legacy = { ...answer('Full reply.', 'a'), text: 'Full\n… [display shortened]', textSource: undefined };
    bodies.sync([legacy], true);
    expect(pending[0]?.input).toMatchObject({ itemId: 'answer', offset: 0 });
    expect(bodies.text(legacy).text).toBe('Full');
    page('Full reply.');
    await settle();
    expect(bodies.text(legacy).text).toBe('Full reply.');
  });
});
