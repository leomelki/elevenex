// Run by tests/api/desktop.rs in a disposable engine with Echo. The handset
// reaches it only over HTTPS/WSS. No password, agent profile or LAN needed.
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { createRequire } = require('node:module');
const { dirname, join } = require('node:path');
const { Duplex, Readable } = require('node:stream');
const { setTimeout: delay } = require('node:timers/promises');
const { taskTerminalFrame, taskAppShown } = require('@elevenex/shared');
const { openDesktop } = require('../dist/connect/transport');
const { RemoteManager } = require('../dist/remote/manager');
const { createBackendClient } = require('../dist/backend-client/application');
const { host } = require('./phone-fixture.cjs');

const repoId = Number(process.env.PHONE_TEST_REPO), existing = Number(process.env.PHONE_TEST_TASK);
const workspace = '/api/desktop-workspace';
const base = workspace + '/tasks/' + existing;
const timeout = () => ({ signal: AbortSignal.timeout(15_000) });

async function until(description, check) {
  for (const end = Date.now() + 15_000; Date.now() < end;) {
    const found = await check();
    if (found) return found;
    await delay(25);
  }
  assert.fail('Timed out waiting for ' + description);
}

/** Run the production portable client and its parsers with a same-origin
 * transport. Node's HTTPS client trusts only this run's test certificate. */
async function portable(f, scope) {
  const renderer = createRequire(require.resolve('../../renderer/package.json'));
  const { build } = createRequire(renderer.resolve('@angular/build/package.json'))('esbuild');
  const outfile = join(f.folder, 'portable.cjs');
  await build({
    bundle: true, outfile, platform: 'node', format: 'cjs',
    stdin: {
      resolveDir: dirname(renderer.resolve('./src/app/backend/http/api.ts')),
      contents: "export { HttpClient } from './client'; export { createBackendApi } from './api';",
    },
  });
  const { HttpClient, createBackendApi } = require(outfile);
  const client = new HttpClient({
    baseUrl: id => '/phone/' + id,
    async fetch(path, options) {
      const incoming = await f.send(path, options);
      return new globalThis.Response(Readable.toWeb(incoming), { status: incoming.statusCode, headers: incoming.headers });
    },
  });
  client.select(scope);
  const api = createBackendApi(client);
  const request = async (method, ...args) => {
    const result = await api[method](scope.id, ...args);
    if (!result.ok) assert.fail(method + ' failed: ' + JSON.stringify(result.error));
    return result.value;
  };
  return { api, request, client };
}

async function native(f, path, body) {
  const reply = await f.call(path, body === undefined ? {} : { json: body });
  if (reply.status !== 200) assert.fail(path + ' returned ' + reply.status + ': ' + reply.json?.code);
  return reply.json;
}

async function checkWorkspace(f, scope) {
  const { api, request, client } = await portable(f, scope);
  try {
    assert.equal((await request('backendInfo')).backendSha, scope.backendSha);
    const page = await request('workspaceTasks', { projectId: null });
    assert.ok(page.items.some(task => task.id === existing));
    const changes = [];
    const live = api.workspaceEvents(scope.id, { after: page.changes }, event => {
      if (event.type === 'change') changes.push(event.change);
    });
    const create = { repoId, name: 'Created from phone', requestId: randomUUID() };
    const task = await request('workspaceCreateTask', create);
    const taskId = task.id;
    await until('the new task on the workspace stream', () =>
      changes.some(event => event.tasks.some(row => row.id === taskId && row.state === 'ready')));
    live.close();
    assert.equal((await request('workspaceTaskRequest', { repoId, requestId: create.requestId })).task.id, taskId);
    const list = await request('workspaceTasks', { task: taskId, projectId: null });
    const sessionId = list.items.find(row => row.id === taskId).sessions.items[0].id;
    const second = await request('workspaceCreateSession', { taskId, name: 'Another conversation' });
    assert.notEqual(second.id, sessionId);
    const pages = [];
    const stream = api.sessionChatStream(scope.id, { taskId, sessionId: second.id, watchId: randomUUID() }, event => {
      if (event.type === 'page') pages.push(event.page);
      return true;
    });
    assert.ok((await stream.started).ok);
    await until('the first chat page', () => pages.length);
    const deliveryId = randomUUID();
    await request('sessionChatCommand', { taskId, sessionId: second.id, action: { type: 'send', text: 'Hello from the phone.', queue: false }, deliveryId });
    await until('a chat update', () => pages.length > 1);
    const delivery = await request('sessionChatDelivery', { taskId, sessionId: second.id, requestId: randomUUID(), deliveryId });
    assert.equal(delivery.status, 'accepted');
    stream.close();

    const code = '/api/code-workspaces/' + taskId;
    const { identity } = await native(f, code);
    const operate = (op, body) => native(f, code + '/' + op, { identity, ...body });
    const directory = await operate('directory', { path: '/' });
    assert.ok(directory.entries.some(entry => entry.name === 'README.md'));
    const path = '/README.md';
    const old = await operate('read', { path });
    const content = Buffer.from('# From the phone\n').toString('base64');
    const changed = await operate('write', { path, revision: old.revision, content });
    assert.notEqual(changed.revision, old.revision);
    assert.equal((await operate('read', { path })).content, content);
    const refused = await f.call(code + '/write', { json: { identity, path, revision: old.revision, content: old.content } });
    assert.equal(refused.status, 409);
    assert.equal(refused.json.code, 'file-conflict');
    assert.equal((await operate('read', { path })).content, content);
    const read = { taskId, comparison: 'uncommitted', offset: 0 };
    const review = await request('taskReviewList', { ...read, requestId: randomUUID(), exact: true });
    assert.deepEqual(review.files.map(file => file.path), ['README.md']);
    await request('taskReviewFile', { ...read, requestId: randomUUID(), revision: review.revision, path: 'README.md' });
    const selection = { includeUnstaged: true, excluded: [], includedSecrets: [] };
    const preview = await request('workspaceCommitPreview', { taskId, ...selection, query: '' });
    const git = await request('workspaceGitAction', { taskId, type: 'commit', message: 'docs: phone trial', selection, revision: preview.revision });
    assert.equal(git.files, 0);

    const change = (revision, command) => request('workspaceChangeLead', { task: taskId, revision, requestId: randomUUID(), command });
    const start = await change(0, { action: 'start', session: sessionId, brief: 'Check the example', limits: { integrate: true } });
    const desk = await request('workspaceLeads', undefined, taskId);
    assert.ok(desk.items.some(card => card.task === taskId));
    const tell = await change(start.revision, { action: 'tell', mode: 'queue', text: 'Please continue.' });
    const detail = await request('workspaceLead', taskId);
    assert.equal(detail.goal.revision, tell.revision);
    assert.ok(detail.talks.some(talk => talk.id === tell.prompt));
  } finally { client.dispose(); }
}

async function checkAppsAndBrowser(f) {
  const saved = await native(f, base + '/artefacts');
  assert.equal(saved.items[0].id, 'plan');
  assert.equal((await native(f, base + '/artefacts/plan?revision=1')).content, 'On the phone');
  const { apps } = await native(f, base + '/apps');
  const run = base + '/apps/' + apps[0].id;
  const app = f.socket(run + '/view');
  let picture;
  app.on('message', (message, binary) => {
    const next = taskAppShown(binary ? message : message.toString());
    if (next.type === 'picture' && !picture) picture = next.picture;
  });
  await once(app, 'open', timeout());
  await until('a picture from the test app helper', () => picture);
  assert.equal(picture.width, 640);
  app.send(JSON.stringify({ seen: picture.number }));
  app.send(JSON.stringify({ scene: picture.scene, input: { kind: 'text', text: 'hi' } }));
  await until('app input in the test helper output', async () => (await native(f, run + '/output?after=0')).text.includes('00680069'));
  const ended = once(app, 'close', timeout());
  await native(f, run, { type: 'stop' });
  await ended;

  // A real browser host, blank tab only. It never needs a Chromium download
  // or a website. Exercise handoff across two separate WSS connections.
  const browser = '/api/desktop-browser/runtime/tasks/' + existing;
  assert.equal((await native(f, browser + '/initial')).taskId, existing);
  const first = f.socket(browser + '/stream'), messages = [];
  first.on('message', message => messages.push(JSON.parse(message)));
  await once(first, 'open', timeout());
  await until('browser state', () => messages.some(value => value.event === 'state'));
  first.send(JSON.stringify({ id: 1, method: 'command', body: { kind: 'new-tab' } }));
  const withTab = await until('a blank tab', () => messages.find(value => value.id === 1));
  assert.equal(withTab.result.tabs.length, 1);
  first.send(JSON.stringify({ id: 2, method: 'layout', body: {
    width: 390, height: 760, visible: true, interactive: true, pixelRatio: 2, colorScheme: 'dark', sequence: 1,
  } }));
  assert.equal((await until('browser layout', () => messages.find(value => value.id === 2))).result.taskId, existing);
  const taken = once(first, 'close', timeout());
  const second = f.socket(browser + '/stream');
  await once(second, 'open', timeout());
  assert.equal((await taken)[0], 4001);
  second.close();
}

async function checkTerminal(f) {
  const terminal = base + '/terminals';
  const shell = await native(f, terminal, { size: { rows: 20, cols: 80 } });
  const path = terminal + '/' + shell.id;
  const socket = f.socket(path + '/view?after=0&generation=' + shell.generation);
  const frames = [];
  socket.on('message', bytes => {
    const frame = taskTerminalFrame(bytes, data => Buffer.from(data).toString());
    frames.push(frame);
    if (frame.type === 'output' || frame.type === 'snapshot') socket.send(JSON.stringify({
      type: 'drawn', at: frame.at + (frame.type === 'output' ? frame.data.length : 0),
    }));
  });
  await once(socket, 'open', timeout());
  socket.send('{"type":"focus"}');
  await until('a writable task shell', () => frames.some(frame => frame.type === 'control' && frame.writable));
  socket.send(JSON.stringify({ type: 'input', sequence: 1, data: 'echo phone-terminal-ok\r' }));
  await until('the terminal input receipt', () => frames.some(frame => frame.type === 'accepted' && frame.sequence === 1));
  await until('terminal output', () => Buffer.concat(frames.filter(frame => frame.type === 'output').map(frame => frame.data)).toString().includes('phone-terminal-ok'));
  const context = await native(f, path + '/context?generation=' + shell.generation);
  assert.match(context.text, /phone-terminal-ok/);
  const closed = once(socket, 'close', timeout());
  assert.equal((await f.call(path, { method: 'DELETE' })).status, 200);
  await closed;
  assert.equal(frames.at(-1).type, 'closed');
}

// The same Rust bridge, Link and loopback forward used after a desktop has
// selected SSH or Connect. Only the transport between the two is a pipe.
async function checkRemote(t, local, machineId) {
  const pipe = Duplex.from({ readable: process.stdin, writable: process.stdout });
  const remote = new RemoteManager({ settingsPath: join(local.folder, 'remote.json'), helper: '',
    connect: ({ signal }) => openDesktop(pipe, signal) });
  const backend = createBackendClient({ snapshot: () => ({ phase: 'failed' }), subscribe: () => () => {} }, remote, () => {});
  let f;
  try {
    await remote.load();
    remote.attach(31, null);
    const saved = await remote.saveHost({ name: 'Isolated', host: '127.0.0.1' }, null);
    await remote.select(31, { kind: 'remote', hostId: saved.id });
    const tunnel = await until('the desktop bridge', () => remote.backendAccess(31));
    f = await host(t, undefined, { client: backend.client });
    const detach = remote.beforeBackendDisconnect(31, f.phone.stop);
    void f.phone.closed.then(detach);
    const opened = await f.enroll();
    assert.equal(opened.machineId, machineId);
    assert.deepEqual(opened.scope.environment, { kind: 'remote', hostId: machineId });
    assert.ok(!JSON.stringify(opened).includes(tunnel.headers.Authorization));
    const { request, client } = await portable(f, opened.scope);
    try {
      const tasks = await request('workspaceTasks', { projectId: null });
      assert.ok(tasks.items.some(row => row.id === existing));
    } finally { client.dispose(); }
    assert.equal((await native(f, '/api/code-workspaces/' + existing)).taskId, existing);
    await checkTerminal(f);
    const terminal = base + '/terminals';
    const shell = await native(f, terminal, {});
    await f.open();
    const containsShell = async () => (await native(local, terminal)).terminals.some(row => row.id === shell.id);
    assert.equal(await containsShell(), true);
    await remote.select(31, { kind: 'local' });
    await f.phone.closed;
    assert.equal(await containsShell(), false);
  } finally {
    await f?.phone.stop();
    backend.dispose();
    await remote.dispose();
    pipe.destroy();
  }
}

test('a paired document drives a real local and bridged engine through HTTPS, SSE and WSS', { timeout: 100_000 }, async t => {
  const url = process.env.PHONE_TEST_ENGINE;
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
  const f = await host(t, { url, version: '1234567890'.repeat(4), identity: 'test-engine',
    environment: { kind: 'local' }, headers: { 'X-Elevenex-Key': process.env.PHONE_TEST_KEY } });
  const first = await f.enroll();
  await checkWorkspace(f, first.scope);
  await checkAppsAndBrowser(f);
  await checkTerminal(f);
  await checkRemote(t, f, first.machineId);
  assert.equal((await f.call('/api/mcp', { json: {} })).status, 403);
  const second = await f.open();
  assert.equal(second.machineId, first.machineId);
  assert.notEqual(second.scope.id, first.scope.id);
  assert.equal((await f.ask('/phone/' + first.scope.id + '/api/info')).status, 409);
  assert.equal((await f.ask('/phone/logout', { json: {} })).status, 204);
  assert.equal((await f.ask('/phone/open', { json: {} })).status, 401);
});
