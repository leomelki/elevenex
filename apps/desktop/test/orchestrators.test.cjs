const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const vm = require('node:vm');
const shared = require('@elevenex/shared');

const scope = '10000000-0000-4000-8000-000000000001';

async function setup(t) {
  const handlers = new Map(),
    exports = {};
  const fixture = { handlers, calls: [], requests: [], response: { items: [], nextCursor: null } };
  const source = await readFile(
    require.resolve('../dist/backend-client/orchestrators'),
    'utf8',
  );
  const client = {
    execute: async (windowId, id, key, mutation, run) => {
      fixture.calls.push({ key, mutation });
      assert.equal(windowId, 42);
      if (id !== scope) return { ok: false, error: { code: 'stale-scope' } };
      return { ok: true, value: await run({}, new AbortController().signal) };
    },
  };
  const trusted = () => true;
  vm.runInNewContext(source, {
    exports,
    require: (name) => {
      if (name === '@elevenex/shared') return shared;
      if (name === '../ipc')
        return {
          handleForWindow(channel, check, fn) {
            assert.equal(check, trusted);
            handlers.set(channel, fn);
            return () => handlers.delete(channel);
          },
        };
      if (name === './transport')
        return {
          requestBackendJson: async (_, q) => {
            assert.match(
              q.path,
              /^\/api\/desktop-workspace\/orchestrators\/[A-Za-z]+$/,
            );
            assert.equal(q.method, 'POST');
            fixture.requests.push(q);
            return fixture.response;
          },
          invalidResponse: () => new Error('invalid-response'),
        };
      throw Error(name);
    },
  });
  const stop = exports.registerOrchestratorIpc(client, trusted);
  t.after(() => {
    stop();
    assert.equal(handlers.size, 0);
  });
  return fixture;
}

test('every lead operation verifies its input, uses a scoped lease and removes its handler', async t => {
  const fixture = await setup(t);
  const { handlers, calls } = fixture;
  for (const name of Object.keys(shared.leadOperations)) {
    const handler = handlers.get('orchestrators:' + name);
    assert.equal(typeof handler, 'function');
    assert.throws(() => handler(42, 'invalid', {}));
    assert.throws(() => handler(42, scope, null));
    assert.throws(() => handler(42, scope, {}, 'extra'));
  }
  assert.equal(calls.length, 0);
  const list = handlers.get('orchestrators:leadsList');
  assert.equal((await list(42, scope, { limit: 6 })).value.items.length, 0);
  assert.throws(() => list(42, scope, { limit: 101 }));
  assert.equal(
    (await list(42, '20000000-0000-4000-8000-000000000002', {})).error.code,
    'stale-scope',
  );
  fixture.response = { items: Array(101).fill({}), nextCursor: null };
  await assert.rejects(list(42, scope, {}), /invalid-response/);
  const catalog = handlers.get('orchestrators:workStartAgentCatalog');
  fixture.response = {
    provider: 'claude', models: [], model: null, reasoning: null, fast: false,
    reasoningAvailable: true, fastAvailable: true, error: null,
  };
  assert.throws(() => catalog(42, scope, { provider: '../settings' }));
  assert.equal((await catalog(42, scope, { provider: 'claude' })).value.provider, 'claude');
  await assert.rejects(catalog(42, scope, { provider: 'codex' }), /invalid-response/);
  assert.ok(calls.every(call => !call.mutation));
});

const root = {
  id: 5, leadId: 7, rootId: null, side: false, author: 'user',
  text: 'Start here', createdAt: '2026-03-01T10:00:00Z',
};
const page = {
  messages: [root], unreadThreads: 1, unreadSide: 0, pendingCount: 1, sideAvailable: true,
};

test('message pages check root, lane, cursor, activity order and bounded cards', async t => {
  const fixture = await setup(t);
  const messages = fixture.handlers.get('orchestrators:leadMessages');
  for (const bad of [{ view: 'all' }, { rootId: 0 }, { before: -1 }, { limit: 101 }])
    assert.throws(() => messages(42, scope, { leadId: 7, ...bad }));
  assert.equal(fixture.calls.length, 0);

  const cards = { leadDecisionIds: [9], leadPlan: { proposed: true, entries: [] } };
  const reply = { ...root, id: 12, rootId: 5, author: 'lead', text: '', cards };
  const input = { leadId: 7, rootId: 5, before: 13, limit: 1 };
  const thread = { ...page, root, messages: [reply], nextBefore: 12 };
  fixture.response = { ...thread, messages: [{ ...reply, cards: { ...cards, private: 'omit' } }] };
  assert.deepEqual((await messages(42, scope, input)).value, thread);
  assert.equal(fixture.calls[0].mutation, false);
  assert.ok(fixture.calls[0].key);
  assert.equal(fixture.requests[0].path, '/api/desktop-workspace/orchestrators/leadMessages');
  assert.deepEqual(fixture.requests[0].body.input, input);
  for (const bad of [
    { root: undefined }, { root: { ...root, id: 6 } }, { root: { ...root, leadId: 8 } },
    { nextBefore: 13 }, { messages: [reply, reply] }, { unreadSide: -1 },
    ...[{ side: true }, { rootId: 6 }, { leadId: 8 }, { id: 13 }, { id: 5 }, { cards: {} },
      { cards: { leadDecisionIds: Array(11).fill(1) } }].map(change => ({ messages: [{ ...reply, ...change }] })),
  ]) {
    fixture.response = { ...thread, ...bad };
    await assert.rejects(messages(42, scope, input), /invalid-response/);
  }
  fixture.response = { ...page, messages: [{ ...root, side: true }] };
  await assert.rejects(messages(42, scope, { leadId: 7 }), /invalid-response/);
  assert.equal((await messages(42, scope, { leadId: 7, view: 'side' })).value.messages[0].side, true);
  fixture.response = { ...thread, root: { ...root, side: true }, messages: [{ ...reply, side: true }] };
  assert.equal((await messages(42, scope, input)).value.root.side, true);
  await assert.rejects(messages(42, scope, { ...input, view: 'main' }), /invalid-response/);

  const roots = [{ ...root, replyCount: 1, lastReplyId: 9 }, { ...root, id: 1, replyCount: 2, lastReplyId: 11 }];
  const threads = { leadId: 7, view: 'threads' };
  fixture.response = { ...page, messages: roots, nextBefore: 9 };
  assert.deepEqual((await messages(42, scope, threads)).value.messages, roots);
  fixture.response = { ...page, messages: roots.toReversed() };
  await assert.rejects(messages(42, scope, threads), /invalid-response/);
  fixture.response = page;
  await assert.rejects(messages(42, scope, threads), /invalid-response/);
});

test('sends and read receipts validate their targets and never use a read cache key', async t => {
  const fixture = await setup(t);
  const send = fixture.handlers.get('orchestrators:leadSendMessage');
  const mark = fixture.handlers.get('orchestrators:leadMarkRead');
  const input = { leadId: 7, rootId: 5, requestId: 'send-1', text: 'Follow up', side: true };
  const receipt = { leadId: 7, rootId: 5, throughId: 8 };
  for (const bad of [{ text: ' ' }, { text: 'x'.repeat(16001) }, { requestId: '' }, { side: 1 }])
    assert.throws(() => send(42, scope, { ...input, ...bad }));
  assert.throws(() => mark(42, scope, { ...receipt, throughId: 1.5 }));
  assert.equal(fixture.calls.length, 0);
  const sent = { ...root, ...input, id: 8, delivery: 'queued' };
  fixture.response = sent;
  assert.deepEqual((await send(42, scope, { ...input, author: 'lead' })).value, sent);
  assert.deepEqual(fixture.requests[0].body.input, input);
  for (const bad of [{ leadId: 8 }, { side: false }, { rootId: null }, { requestId: 'other' },
    { author: 'lead' }, { delivery: 'pending' }]) {
    fixture.response = { ...sent, ...bad };
    await assert.rejects(send(42, scope, input), /invalid-response/);
  }
  fixture.response = { accepted: false };
  await assert.rejects(mark(42, scope, receipt), /invalid-response/);
  fixture.response = { accepted: true };
  const result = await mark(42, scope, receipt);
  assert.ok(result.ok);
  assert.equal(result.value, undefined);
  assert.equal(fixture.requests[0].path, '/api/desktop-workspace/orchestrators/leadSendMessage');
  assert.equal(fixture.requests.at(-1).path, '/api/desktop-workspace/orchestrators/leadMarkRead');
  assert.deepEqual(fixture.requests.at(-1).body.input, receipt);
  assert.ok(fixture.calls.every(call => call.mutation && call.key === null));
});

test('Lead text preserves typed artefact links without accepting caller-supplied cards', () => {
  const address = { taskId: 4, id: 'report', revision: 3 };
  const text = shared.taskArtefactMarkdownLink(address, 'Report');
  const input = shared.readLeadSendMessageInput({
    leadId: 7, requestId: 'report-1', text, cards: { leadDecisionIds: [9] },
  });
  assert.equal(input.cards, undefined);
  const post = shared.readLeadMessage({ ...root, ...input });
  const [reference] = shared.splitArtefactReferences(post.text);
  assert.deepEqual(shared.parseTaskArtefactLink(reference.target), address);
});
