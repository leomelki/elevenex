const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const vm = require('node:vm');
const shared = require('@elevenex/shared');

test('every lead operation verifies its input, uses a scoped lease and removes its handler', async () => {
  const handlers = new Map(),
    exports = {};
  let calls = 0,
    response = { items: [], nextCursor: null };
  const source = await readFile(
    require.resolve('../dist/backend-client/orchestrators'),
    'utf8',
  );
  const scope = '10000000-0000-4000-8000-000000000001';
  const client = {
    execute: async (windowId, id, key, mutation, run) => {
      calls++;
      assert.equal(windowId, 42);
      if (id !== scope) return { ok: false, error: { code: 'stale-scope' } };
      assert.equal(mutation, false);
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
            return response;
          },
          invalidResponse: () => new Error('invalid-response'),
        };
      throw Error(name);
    },
  });
  const stop = exports.registerOrchestratorIpc(client, trusted);
  for (const name of Object.keys(shared.leadOperations)) {
    const handler = handlers.get('orchestrators:' + name);
    assert.equal(typeof handler, 'function');
    assert.throws(() => handler(42, 'invalid', {}));
    assert.throws(() => handler(42, scope, null));
    assert.throws(() => handler(42, scope, {}, 'extra'));
  }
  assert.equal(calls, 0);
  const list = handlers.get('orchestrators:leadsList');
  assert.equal((await list(42, scope, { limit: 6 })).value.items.length, 0);
  assert.throws(() => list(42, scope, { limit: 101 }));
  assert.equal(
    (await list(42, '20000000-0000-4000-8000-000000000002', {})).error.code,
    'stale-scope',
  );
  response = { items: Array(101).fill({}), nextCursor: null };
  await assert.rejects(list(42, scope, {}), /invalid-response/);
  const catalog = handlers.get('orchestrators:workStartAgentCatalog');
  response = {
    provider: 'claude', models: [], model: null, reasoning: null, fast: false,
    reasoningAvailable: true, fastAvailable: true, error: null,
  };
  assert.throws(() => catalog(42, scope, { provider: '../settings' }));
  assert.equal((await catalog(42, scope, { provider: 'claude' })).value.provider, 'claude');
  await assert.rejects(catalog(42, scope, { provider: 'codex' }), /invalid-response/);
  stop();
  assert.equal(handlers.size, 0);
});
