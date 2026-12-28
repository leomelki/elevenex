const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { WebSocketServer } = require('ws');
const { taskAppPrinted, taskAppRuns, taskAppShown } = require('@elevenex/shared');
const { connectAppView } = require('../dist/task-apps/view');

const id = '79899b23-e16c-435d-9a57-22b0c5b407ce';
const row = {
  id, taskId: 2, sessionId: 5, name: 'Viewer', command: ['pnpm', 'dev'], folder: null, display: null, state: 'running', problem: null,
  detail: null, exitCode: null, window: true, createdAt: '2026-12-28T10:00:00.000Z', endedAt: null,
};

test('what an engine says about apps is read with care', () => {
  const [run] = taskAppRuns({ apps: [row] }, 2);
  assert.equal(run.id, id);
  assert.ok(!('display' in run), 'only what is known is passed on');
  assert.equal(taskAppRuns({ apps: [{ ...row, problem: 'something-new' }] }, 2)[0].problem, null);
  for (const change of [{ id: '../2' }, { taskId: 3 }, { command: [] }, { command: 'pnpm' }, { state: 'dancing' }, { exitCode: 1.5 }, { window: 'yes' }])
    assert.throws(() => taskAppRuns({ apps: [{ ...row, ...change }] }, 2), JSON.stringify(change));
  assert.throws(() => taskAppPrinted({ text: 'x', next: -1, more: false, gap: false }));

  assert.deepEqual(taskAppShown('{"sight":"failed","detail":"why"}'), { type: 'sight', sight: 'failed', detail: 'why' });
  assert.deepEqual(taskAppShown('{"refused":"window"}'), { type: 'refused', why: 'window' });
  const bytes = Buffer.alloc(15);
  bytes.writeUInt32BE(9); bytes.writeUInt32BE(3, 4); bytes.writeUInt16BE(640, 8); bytes.writeUInt16BE(480, 10); bytes[12] = 1; bytes[14] = 7;
  const { picture } = taskAppShown(Uint8Array.from(bytes));
  assert.deepEqual({ ...picture, data: [...picture.data] }, { number: 9, scene: 3, width: 640, height: 480, key: true, data: [0, 7] });
  bytes.writeUInt16BE(9000, 8);
  for (const bad of [bytes, bytes.subarray(0, 13), '{"sight":"new"}', '{"refused":1}', '[]', 'x']) assert.throws(() => taskAppShown(bad));
});

class Port extends EventEmitter {
  sent = [];
  closed = false;
  postMessage(value) { this.sent.push(value); this.emit('sent'); }
  start() { /* An emitter always runs. */ }
  close() { this.closed = true; }
  say(data) { this.emit('message', { data }); }
}

async function connection() {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const scope = new AbortController(), port = new Port();
  let released = 0;
  const connected = once(server, 'connection');
  const endpoint = { url: `http://127.0.0.1:${server.address().port}`, headers: { 'X-Elevenex-Key': 'k' } };
  connectAppView(port, { endpoint, signal: scope.signal, release: () => { released++; } }, `/api/desktop-workspace/tasks/2/apps/${id}`);
  const [peer, request] = await connected;
  return { server, peer, request, port, scope, released: () => released };
}

test('a view passes both sides on and ends once', async () => {
  const { server, peer, request, port, released } = await connection();
  try {
    assert.equal(request.url, `/api/desktop-workspace/tasks/2/apps/${id}/view`);
    assert.equal(request.headers['x-elevenex-key'], 'k');
    peer.send('{"sight":"live"}'); await once(port, 'sent');
    peer.send(Buffer.from([1, 2, 3])); await once(port, 'sent');
    assert.equal(port.sent[0], '{"sight":"live"}');
    assert.deepEqual([...port.sent[1]], [1, 2, 3]);
    assert.equal(port.sent[1].buffer.byteLength, 3, 'nothing else of a shared buffer goes along');
    port.say('{"seen":1}');
    assert.equal(String((await once(peer, 'message'))[0]), '{"seen":1}');
    // The app has ended.
    peer.close(); await once(port, 'sent');
    assert.deepEqual([port.sent.at(-1), port.closed, released()], [null, true, 1]);
    port.emit('close');
    assert.equal(released(), 1);
  } finally { server.close(); }
});

test('leaving the machine, and nonsense from a window, end a view', async () => {
  for (const leave of [({ scope }) => scope.abort(), ({ port }) => port.say({ seen: 1 }), ({ port }) => port.say('x'.repeat(9000)), ({ port }) => port.emit('close')]) {
    const view = await connection();
    try {
      const gone = once(view.peer, 'close');
      leave(view); await gone;
      assert.deepEqual([view.port.closed, view.released()], [true, 1]);
    } finally { view.server.close(); }
  }
});
