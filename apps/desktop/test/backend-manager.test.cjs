const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { BackendManager } = require('../dist/backend/manager');
const { version } = require('./backend-fixtures.cjs');

function setup(t, launch) {
  const exits = [];
  let launches = 0, stops = 0;
  const manager = new BackendManager(async signal => {
    launches++;
    await launch?.(signal, launches);
    const exited = Promise.withResolvers();
    exits.push(exited);
    return { url: 'http://127.0.0.1:12345', version, key: 'k'.repeat(63) + launches, exited: exited.promise,
      stop: async () => { stops++; exited.resolve(); } };
  });
  t.after(() => manager.dispose());
  return { manager, exits, launches: () => launches, stops: () => stops };
}
const settled = manager => new Promise(resolve => {
  const stop = manager.subscribe(status => {
    if (status.phase === 'ready' || status.phase === 'failed') { stop(); resolve(status); }
  });
});

test('startup is shared across windows, status is replayable and listeners unsubscribe', async t => {
  const { manager, launches, stops } = setup(t);
  const phases = [];
  const unsubscribe = manager.subscribe(status => phases.push(status.phase));
  assert.equal(manager.key(), undefined);
  const first = manager.start();
  assert.equal(first, manager.start());
  assert.equal((await first).phase, 'ready');
  assert.deepEqual(phases, ['starting', 'ready']);
  assert.equal((await manager.start()).phase, 'ready');
  assert.equal(launches(), 1);
  const key = manager.key(), snapshot = manager.snapshot();
  snapshot.phase = 'failed';
  assert.equal(manager.snapshot().phase, 'ready');
  unsubscribe();
  await manager.restart();
  assert.notEqual(manager.key(), key);
  assert.equal(launches(), 2);
  assert.equal(stops(), 1);
  assert.equal(phases.length, 2);
});

test('a failed start can be tried again and its message is bounded', async t => {
  const { manager } = setup(t, async (_signal, attempt) => { if (attempt === 1) throw new Error('no disk'.repeat(3000)); });
  const failed = await manager.start();
  assert.equal(failed.phase, 'failed');
  assert.equal(failed.message.length, 12_288);
  assert.equal((await manager.start()).phase, 'ready');
});

test('quitting during a start ends it', async t => {
  const entered = Promise.withResolvers();
  const { manager, exits } = setup(t, async signal => { entered.resolve(); await delay(30_000, undefined, { signal }); });
  void manager.start();
  await entered.promise;
  const first = manager.dispose();
  assert.equal(first, manager.dispose());
  await first;
  assert.equal(manager.snapshot().phase, 'stopped');
  assert.equal(exits.length, 0);
  assert.equal((await manager.start()).phase, 'stopped');
});

test('a crashed engine is started again until it crashes too often', async t => {
  const { manager, exits, launches } = setup(t);
  await manager.start();
  for (let index = 0; index < 4; index++) {
    const changed = settled(manager);
    exits[index].resolve();
    assert.equal((await changed).phase, index === 3 ? 'failed' : 'ready');
  }
  assert.equal(launches(), 4);
  assert.equal(manager.key(), undefined);
  assert.equal((await manager.start()).phase, 'ready');
});
