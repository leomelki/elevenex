import { describe, expect, it, vi } from 'vitest';
import type { BackendResult, SessionChatContent, SessionChatContentRead, SessionChatRecord } from '@elevenex/shared';
import { SessionChatMessageBodies } from './session-chat-message-bodies';
import { chatBodyRevision, SessionChatBodyCache } from './session-chat-body-cache';

const selection = { scopeId: 'scope', taskId: 1, sessionId: 2 };
const prefix = 'x'.repeat(16_000);
const answer = (suffix: string, version: string): SessionChatRecord => ({
  id: 'answer', kind: 'assistant', text: prefix, timestamp: '', toolId: null, toolKind: null,
  toolName: null, input: '', error: false, truncated: true,
  textSource: { total: prefix.length + suffix.length, revision: version.repeat(64) },
});

function setup(cache?: SessionChatBodyCache) {
  const pending: {
    input: SessionChatContentRead;
    resolve: (value: BackendResult<SessionChatContent>) => void;
  }[] = [];
  const client = {
    content: vi.fn((_scope: string, input: SessionChatContentRead) =>
      new Promise<BackendResult<SessionChatContent>>(resolve => pending.push({ input, resolve }))),
    cancel: vi.fn(),
  };
  const bodies = new SessionChatMessageBodies(client, cache);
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
  it('restores a verified long body and fetches only its new suffix, including UTF-16 surrogate pairs', async () => {
    const { bodies, pending, page, client, settle } = setup(new SessionChatBodyCache(() => selection.scopeId));
    const before = prefix + 'First result 🌍', after = before + ' and more.';
    const old = { ...answer('', 'a'), textSource: { total: before.length, revision: await chatBodyRevision(before) } };
    const next = { ...old, textSource: { total: after.length, revision: await chatBodyRevision(after) } };
    bodies.sync([old], true); page(before.slice(prefix.length)); await settle();
    bodies.select({ ...selection, sessionId: 3 });
    bodies.select(selection);
    bodies.sync([old], false);
    expect(bodies.text(old).text).toBe(before);
    bodies.sync([old], true);
    expect(client.content).toHaveBeenCalledTimes(1);
    bodies.sync([next], true);
    expect(pending[0]?.input.offset).toBe(before.length);
    page(after.slice(before.length));
    await vi.waitFor(() => expect(bodies.text(next).text).toBe(after));
    expect(client.content).toHaveBeenCalledTimes(2);
    bodies.select({ ...selection, sessionId: 3 }); bodies.sync([next], true);
    expect(pending[0]?.input.offset).toBe(prefix.length);
  });

  it('re-reads a changed long prefix before publishing a rewritten body', async () => {
    const { bodies, pending, page, settle } = setup(new SessionChatBodyCache(() => selection.scopeId));
    const before = prefix + 'Old work', after = prefix + 'New work with a conclusion.';
    const old = { ...answer('', 'a'), textSource: { total: before.length, revision: await chatBodyRevision(before) } };
    const next = { ...old, textSource: { total: after.length, revision: await chatBodyRevision(after) } };
    bodies.sync([old], true); page(before.slice(prefix.length)); await settle();
    bodies.select(selection); bodies.sync([next], true);
    expect(pending[0]?.input.offset).toBe(before.length);
    page(after.slice(before.length));
    await vi.waitFor(() => expect(pending[0]?.input.offset).toBe(prefix.length));
    expect(bodies.text(next).text).toBe(prefix);
    page(after.slice(prefix.length)); await settle();
    expect(bodies.text(next).text).toBe(after);
  });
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
