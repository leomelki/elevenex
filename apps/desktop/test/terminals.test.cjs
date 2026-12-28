const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { mkdtemp, readFile, rm, stat, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { clearInterval, setInterval } = require('node:timers');
const { URL } = require('node:url');
const vm = require('node:vm');
const { WebSocketServer } = require('ws');
const { taskTerminal, taskTerminalFrame, taskTerminalList, taskTerminalService } = require('@elevenex/shared');
const { BackendClient } = require('../dist/backend-client/client');
const { TerminalLifetime } = require('../dist/backend-client/terminal-lifetime');
const { TerminalPreferences } = require('../dist/backend-client/terminal-preferences');
const { terminalProfile } = require('../dist/backend-client/terminal-launch-validation');
const { connectTerminalView } = require('../dist/backend-client/terminal-view');

const generation = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const service = { port: 4200, host: '127.0.0.1', protocol: 'http', path: '/app/' };
const row = { id: 2, taskId: 1, generation, title: 'bash', activity: null, status: 'idle', alive: true, cwd: '/task', currentCwd: null, command: null,
  exitCode: null, services: [], canRerun: false, integration: 'active', unread: false, agent: null };
const agent = { handle: generation, sessionId: 7, state: 'asking', keyboard: 'agent', shared: false, proposal: 'rm -rf build', detail: null };

async function listen(t, server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  return `http://127.0.0.1:${server.address().port}`;
}
/** The compiled modules with `electron` replaced by the few functions they use. */
async function main(...names) {
  const handlers = new Map(), ipc = {};
  const electron = { ipcMain: {
    handle: (channel, fn) => handlers.set(channel, fn), removeHandler: channel => handlers.delete(channel),
    on: (channel, fn) => handlers.set(channel, fn), removeListener: channel => handlers.delete(channel),
  } };
  const load = async (path, require) => {
    const exports = {};
    vm.runInNewContext(await readFile(path, 'utf8'), { exports, require, URL, Buffer, setTimeout, clearTimeout, setInterval, clearInterval });
    return exports;
  };
  Object.assign(ipc, await load(require.resolve('../dist/ipc'), () => electron));
  const inside = name => name === '../ipc' ? ipc : name.startsWith('./') ? require('../dist/backend-client/' + name) : require(name);
  const modules = {};
  for (const name of names) Object.assign(modules, await load(require.resolve('../dist/backend-client/' + name), inside));
  return { handlers, ...modules };
}
const event = { senderFrame: 'main', sender: { id: 11 } };
const trusted = (frame, sender) => frame === 'main' && sender.id === 11;

test('requests about terminals keep the key in main, check what a window says and never run twice', async t => {
  const { handlers, registerTerminals } = await main('terminals'), requests = [];
  let answer = () => ({ status: 200, body: { accepted: true } });
  const url = await listen(t, createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ method: req.method, url: req.url, key: req.headers['x-elevenex-key'], body: chunks.length ? JSON.parse(Buffer.concat(chunks)) : null });
    const reply = answer(req);
    if (!reply) return res.destroy();
    res.writeHead(reply.status, { 'content-type': 'application/json' }).end(JSON.stringify(reply.body));
  }));
  let target = { identity: 'one', url, version: 'a'.repeat(40), headers: { 'X-Elevenex-Key': 'private' }, environment: { kind: 'local' } };
  const client = new BackendClient(() => target, () => {});
  client.attach(11); client.attach(12);
  t.after(() => client.dispose());
  const lifetime = new TerminalLifetime(), stop = registerTerminals(client, trusted, () => lifetime);
  const scope = client.state(11).scope.id, terminal = { taskId: 1, terminalId: 2 }, program = { ...terminal, generation };
  const call = (name, ...args) => handlers.get('task-terminal:' + name)(event, scope, ...args);

  assert.throws(() => handlers.get('task-terminal:list')({ ...event, senderFrame: 'editor' }, scope, 1), /Untrusted/);
  for (const task of [0, -1, 1.5, '1']) assert.throws(() => call('list', task));
  for (const input of [{ taskId: 1, owner: 'mine' }, { taskId: 1, integration: 'off' }, { taskId: 1, size: { cols: 1, rows: 1 } }, { taskId: 1, profile: { executable: '' } }])
    assert.throws(() => call('create', input), undefined, JSON.stringify(input));
  for (const input of [{ type: 'approve' }, { type: 'share', sessionId: 0, typing: true }, { type: 'share', sessionId: 1 }, { type: 'decide' }, { type: 'interrupt', path: '/x' }])
    assert.throws(() => call('action', { ...program, ...input }), undefined, JSON.stringify(input));
  assert.equal((await handlers.get('task-terminal:list')(event, client.state(12).scope.id, 1)).error.code, 'stale-scope');
  assert.equal(requests.length, 0);

  answer = () => ({ status: 200, body: { terminals: [row], limit: 16, windowsBuild: 26300, scripts: [{ name: 'dev', command: 'pnpm run dev' }] } });
  const [list, same] = await Promise.all([call('list', 1), call('list', 1)]);
  assert.equal(list.value.terminals[0].cwd, '/task');
  assert.deepEqual(same, list);
  assert.equal(requests.length, 1, 'reads at the same time are one read');
  answer = () => ({ status: 200, body: row });
  assert.equal((await call('create', { taskId: 1, script: 'dev', size: { cols: 100, rows: 30 } })).value.terminalId, 2);
  assert.deepEqual(requests.at(-1).body, { owner: lifetime.owner, script: 'dev', size: { cols: 100, rows: 30 } });
  assert.equal((await call('action', { ...program, type: 'decide', allow: true })).ok, true);
  assert.deepEqual(requests.at(-1), { method: 'POST', url: '/api/desktop-workspace/tasks/1/terminals/2', key: 'private', body: { type: 'decide', allow: true, generation } });
  answer = () => ({ status: 409, body: { code: 'terminal-ended', message: 'The terminal has ended.', trace: 'secret' } });
  assert.deepEqual((await call('close', terminal)).error, { code: 'http', status: 409, reason: 'terminal-ended', message: 'The terminal has ended.' });
  answer = () => ({ status: 200, body: { text: 'the last lines' } });
  assert.equal((await call('context', program)).value, 'the last lines');

  const before = requests.length;
  answer = () => undefined;
  assert.equal((await call('create', { taskId: 1 })).error.code, 'outcome-unknown');
  assert.equal(requests.length, before + 1);
  assert(requests.every(request => request.key === 'private'));
  target = { ...target, identity: 'two' };
  client.refresh(11);
  assert.equal((await call('list', 1)).error.code, 'stale-scope');
  stop();
  assert.equal(handlers.size, 0);
});

/** The end of a channel that main holds. */
class Port extends EventEmitter {
  sent = [];
  closed = false;
  start() { this.started = true; }
  postMessage(value) { if (!this.closed) this.sent.push(value); }
  close() { this.closed = true; }
  say(message) { this.emit('message', { data: JSON.stringify(message) }); }
}
const until = async (what, holds) => {
  for (const end = Date.now() + 5000; !holds();) {
    assert(Date.now() < end, 'never happened: ' + what);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
};
async function engine(t) {
  const server = createServer(), sockets = new WebSocketServer({ server }), peers = [];
  sockets.on('connection', (socket, request) => {
    const peer = { socket, request, heard: [], left: false };
    socket.on('message', data => peer.heard.push(JSON.parse(data)));
    socket.on('close', () => { peer.left = true; });
    peers.push(peer);
  });
  t.after(() => { for (const { socket } of peers) socket.terminate(); });
  return { url: await listen(t, server), peers };
}
function lease(url) {
  const controller = new AbortController();
  let released = 0;
  return { endpoint: { url, headers: { 'X-Elevenex-Key': 'private' } }, signal: controller.signal, release: () => { released++; },
    end: () => controller.abort(), released: () => released };
}
const shown = { taskId: 1, terminalId: 2, generation, after: 12 };

test('a view passes on what the window and the engine say to each other', async t => {
  const { url, peers } = await engine(t), port = new Port(), held = lease(url), reasons = [];
  connectTerminalView(port, held, shown, reason => reasons.push(reason));
  // What the window wants at once waits for the connection.
  port.say({ type: 'resize', size: { cols: 90, rows: 20 } });
  port.say({ type: 'focus' });
  await until('the first words', () => peers[0]?.heard.length === 2);
  assert.equal(peers[0].request.url, `/api/desktop-workspace/tasks/1/terminals/2/view?after=12&generation=${generation}`);
  assert.equal(peers[0].request.headers['x-elevenex-key'], 'private');
  assert.deepEqual(peers[0].heard.map(message => message.type), ['resize', 'focus']);
  const large = Buffer.alloc(4 * 1024 * 1024 + 64, 7);
  peers[0].socket.send(Buffer.from([1, 2, 3]));
  peers[0].socket.send(large);
  await until('both frames', () => port.sent.length === 2);
  assert.deepEqual([...port.sent[0]], [1, 2, 3]);
  assert.equal(port.sent[0].buffer.byteLength, 3, 'nothing around it is sent along');
  assert.equal(port.sent[1].length, large.length);
  // A window that reloads takes its port along. What was typed last still arrives.
  port.say({ type: 'input', sequence: 1, data: 'exit\r' });
  port.emit('close');
  await until('the end', () => peers[0].left);
  assert.deepEqual(peers[0].heard.at(-1), { type: 'input', sequence: 1, data: 'exit\r' });
  assert.equal(held.released(), 1);
  assert(!JSON.stringify(reasons).includes('private'));
});

test('a view ends with its engine, its window scope and with nonsense', async t => {
  const { url, peers } = await engine(t);
  const open = async () => {
    const port = new Port(), held = lease(url), count = peers.length;
    connectTerminalView(port, held, { ...shown, generation: null, after: 0 });
    await until('a connection', () => peers.length > count);
    return { port, held, peer: peers.at(-1) };
  };
  const ended = async ({ port, held, peer }) => {
    await until('the end', () => port.closed && peer.left);
    assert.equal(port.sent.at(-1), null);
    assert.equal(held.released(), 1);
  };
  const crashed = await open();
  assert.equal(crashed.peer.request.url, '/api/desktop-workspace/tasks/1/terminals/2/view?after=0');
  crashed.peer.socket.terminate();
  await ended(crashed);
  const switched = await open();
  switched.held.end();
  await ended(switched);
  const confused = await open();
  confused.peer.socket.send('text is no frame');
  await ended(confused);
  const forged = await open();
  forged.port.emit('message', { data: { type: 'input' } });
  await ended(forged);

  // Nobody is there, or refuses.
  const refusing = await listen(t, createServer((_req, res) => res.writeHead(404).end())), port = new Port(), held = lease(refusing);
  connectTerminalView(port, held, shown);
  await until('the end', () => port.closed);
  assert.deepEqual(port.sent, [null]);
});

test('only a trusted window gets a view, and only of its own machine', async t => {
  const { url, peers } = await engine(t), { handlers, registerTerminals } = await main('terminals');
  const client = new BackendClient(() => ({ identity: 'one', url, version: 'a'.repeat(40), headers: {}, environment: { kind: 'local' } }), () => {});
  client.attach(11);
  t.after(() => client.dispose());
  const stop = registerTerminals(client, trusted, () => new TerminalLifetime()), scope = client.state(11).scope.id;
  const open = (args, sender = event) => {
    const port = new Port();
    handlers.get('task-terminal:view')({ ...sender, ports: [port] }, args);
    return port;
  };
  for (const [args, sender] of [
    [[scope, shown], { ...event, senderFrame: 'editor' }], [[generation, shown]], [[scope, { ...shown, path: '/x' }]],
    [[scope, { ...shown, generation: '../x' }]], [[scope, { ...shown, after: -1 }]], ['nonsense'],
  ]) assert.equal(open(args, sender).closed, true, JSON.stringify(args));
  assert.equal(peers.length, 0);
  assert.equal(open([scope, shown]).closed, false);
  await until('a connection', () => peers.length === 1);
  stop();
  assert.equal(handlers.size, 0);
});

test('a port is opened where the engine says, on this machine or through a forward', async t => {
  const { handlers, registerTerminalPorts } = await main('terminal-ports'), opened = [], copied = [];
  let answers = [], asked = 0;
  const url = await listen(t, createServer((req, res) => {
    asked++;
    assert.equal(req.url, '/api/desktop-workspace/tasks/1/terminals/2/service?port=4200');
    const answer = answers.length > 1 ? answers.shift() : answers[0];
    res.writeHead(answer ? 200 : 409, { 'content-type': 'application/json' }).end(JSON.stringify(answer ?? { code: 'port-closed', message: 'Nothing listens there.' }));
  }));
  let environment = { kind: 'local' }, forwards = [], watching = 0, retried = 0;
  const target = () => ({ identity: JSON.stringify(environment), url, version: 'a'.repeat(40), headers: {}, environment });
  const client = new BackendClient(target, () => {});
  client.attach(11);
  t.after(() => client.dispose());
  const remote = {
    snapshot: () => ({ forwards }), subscribe: () => { watching++; return () => { watching--; }; }, targetForward: async () => false,
    addForward: async (_window, input, host) => { assert.equal(host, '127.0.0.1'); forwards = [{ id: 'saved', remotePort: input.remotePort, phase: 'listening', boundPort: 49321 }]; },
    retryForward: async () => { retried++; forwards = [{ ...forwards[0], phase: 'listening', boundPort: 49322 }]; },
  };
  const stop = registerTerminalPorts(client, remote, trusted, async url => { opened.push(url); }, url => { copied.push(url); });
  const ask = (name, input = {}) => handlers.get(`task-terminal:${name}-port`)(event, client.state(11).scope.id, { taskId: 1, terminalId: 2, port: 4200, ...input });
  for (const input of [{ port: 0 }, { port: 65536 }, { url: 'https://example.com' }, { terminalId: '2' }]) assert.throws(() => ask('open', input));
  answers = [service];
  assert.equal((await ask('open')).value.url, 'http://127.0.0.1:4200/app/');
  answers = [{ ...service, host: '::1', protocol: 'https' }];
  assert.equal((await ask('copy')).value.url, 'https://[::1]:4200/app/');
  assert.deepEqual([opened, copied], [['http://127.0.0.1:4200/app/'], ['https://[::1]:4200/app/']]);
  answers = [];
  assert.equal((await ask('open')).error.message, 'Nothing listens there.');
  for (const bad of [{ host: 'example.com' }, { host: '192.168.1.2' }, { host: '127.0.0.999' }, { path: '//example.com' }, { path: '/?x' }, { path: '/\\x' }, { protocol: 'file' }]) {
    answers = [{ ...service, ...bad }];
    assert.equal((await ask('open')).ok, false, JSON.stringify(bad));
  }
  environment = { kind: 'remote', hostId: 'server' };
  client.refresh(11);
  answers = [service];
  asked = 0;
  assert.equal((await ask('open')).value.url, 'http://127.0.0.1:49321/app/');
  assert.equal(asked, 2, 'it is checked again after the forward was made');
  forwards = [{ ...forwards[0], phase: 'unavailable', boundPort: null }];
  assert.equal((await ask('open')).value.url, 'http://127.0.0.1:49322/app/');
  assert.equal(retried, 1);
  answers = [service, { ...service, host: '127.0.0.2' }];
  assert.equal((await ask('open')).ok, false, 'another service has taken its place');
  assert.equal(watching, 0);
  assert.equal(opened.length, 3);
  stop();
  assert.equal(handlers.size, 0);
});

test('the terminals of this app end with it, once, on the engine as it is now', async t => {
  const requests = [];
  const url = await listen(t, createServer((req, res) => {
    requests.push(`${req.method} ${req.url} ${req.headers['x-elevenex-key']}`);
    res.setHeader('content-type', 'application/json').end('{"accepted":true}');
  }));
  const lifetime = new TerminalLifetime(), endpoint = { url, version: 'a'.repeat(40), headers: { 'X-Elevenex-Key': 'private' } };
  lifetime.track({ ...endpoint, url: 'http://127.0.0.1:1' }, 'local');
  lifetime.track(endpoint, 'local');
  const closing = lifetime.close();
  assert.equal(lifetime.close(), closing);
  assert.throws(() => lifetime.track(endpoint, 'local'), /closing/);
  await closing;
  assert.deepEqual(requests, [`DELETE /api/desktop-workspace/terminal-owners/${lifetime.owner} private`]);
  assert.notEqual(new TerminalLifetime().owner, lifetime.owner);
});

test('what an engine says about terminals is checked before anybody shows it', () => {
  assert.equal(taskTerminal(row).terminalId, 2);
  assert.deepEqual(taskTerminal({ ...row, services: [service], agent }).agent, agent);
  assert.equal(taskTerminal({ ...row, activity: 'vim\u202e\u0007 notes' }).activity, 'vim notes');
  for (const bad of [{ generation: 'x' }, { status: 'gone' }, { taskId: 0 }, { unread: undefined }, { exitCode: 1.5 }, { services: Array(17).fill(service) },
    { agent: { ...agent, keyboard: 'both' } }, { title: 7 }]) assert.throws(() => taskTerminal({ ...row, ...bad }), undefined, JSON.stringify(bad));
  assert.throws(() => taskTerminalList({ terminals: [row], limit: 16, scripts: [{ name: 'x' }] }));
  assert.equal(taskTerminalList({ terminals: [], limit: 16, windowsBuild: null, scripts: [] }).windowsBuild, null);
  assert.deepEqual(taskTerminalService({ ...service, path: '/a~b/[x]?'.slice(0, 8) }).path, '/a~b/[x]');

  const decode = json => Buffer.from(json).toString('utf8');
  const frame = (header, data = '') => {
    const json = Buffer.from(typeof header === 'string' ? header : JSON.stringify(header)), length = Buffer.alloc(4);
    length.writeUInt32LE(json.length);
    // At an odd place in a larger buffer, as they arrive.
    return Uint8Array.from(Buffer.concat([Buffer.from([9]), length, json, Buffer.from(data)])).subarray(1);
  };
  const size = { cols: 80, rows: 24 };
  const output = taskTerminalFrame(frame({ type: 'output', at: 10, size, commands: [[3, 12]], prompt: 14 }, 'h\u00e9y'), decode);
  assert.deepEqual({ ...output, data: decode(output.data) }, { type: 'output', at: 10, size, commands: [[3, 12]], prompt: 14, data: 'h\u00e9y' });
  assert.equal(taskTerminalFrame(frame({ type: 'row', row }), decode).row.title, 'bash');
  assert.deepEqual(taskTerminalFrame(frame({ type: 'closed' }), decode), { type: 'closed' });
  for (const bad of [new Uint8Array(3), frame('{'), frame({ type: 'dance' }), frame({ type: 'output', at: -1, size, commands: [], prompt: null }),
    frame({ type: 'output', at: 0, size: { cols: 0, rows: 1 }, commands: [], prompt: null }), frame({ type: 'output', at: 5, size, commands: [[1, 9]], prompt: null }, 'abc'),
    frame({ type: 'closed' }).subarray(0, 8)]) assert.throws(() => taskTerminalFrame(bad, decode));
});

test('profiles preserve literal arguments/removals and reject malformed or capability environment data', () => {
  const profile = { executable: '/bin/zsh', args: ['-f', 'literal $(text)'], login: false, env: { PATH: '/tools', REMOVE_ME: null } };
  assert.deepEqual(terminalProfile(profile), profile);
  for (const change of [{ args: 'shell command' }, { executable: '' }, { executable: 'bad\0shell' }, { login: 'yes' },
    { args: ['x'.repeat(4097)] }, { env: { ELEVENEX_CODE_ACCESS: 'secret' } }, { env: { 'BAD=NAME': 'value' } }])
    assert.throws(() => terminalProfile({ ...profile, ...change }));
});

test('per-machine terminal preferences save privately/atomically and preserve corrupt files', async context => {
  const directory = await mkdtemp(join(tmpdir(), 'terminal-preferences-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'preferences.json'), store = new TerminalPreferences(file);
  const value = { prediction: 'off', profile: { executable: 'pwsh', args: [], env: { EMPTY: '' }, login: false } };
  await store.save('machine-one', value);
  assert.deepEqual(await new TerminalPreferences(file).get('machine-one'), value);
  assert.deepEqual(await store.get('machine-two'), { profile: null, prediction: 'auto' });
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await readFile(file, 'utf8')).includes('machine-one'), false);
  await writeFile(file, 'broken');
  await assert.rejects(new TerminalPreferences(file).save('machine-one', value));
  assert.equal(await readFile(file, 'utf8'), 'broken');
});

