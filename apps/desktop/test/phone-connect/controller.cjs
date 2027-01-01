// Private protocol pipes. Never forward a driver line to the page or console.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { join } = require('node:path');

async function bounded(work, label, ms = 12_000) {
  let timer;
  try {
    return await Promise.race([work, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Timed out waiting for ' + label)), ms);
    })]);
  } finally { clearTimeout(timer); }
}

function peer(program, args, extra, cleanup) {
  const child = spawn(program, args, {
    env: { ...process.env, ...extra }, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const done = new Promise(resolve => {
    child.on('error', () => resolve(-1));
    child.on('close', resolve);
  });
  child.stdin.on('error', () => child.kill());
  const lines = createInterface(child.stdout)[Symbol.asyncIterator]();
  cleanup.push(async () => {
    child.stdin.end();
    try { assert.equal(await bounded(done, 'peer exit', 8000), 0); }
    finally {
      if (child.exitCode === null) {
        child.kill();
        await bounded(done, 'forced peer exit', 2000);
      }
    }
  });
  return {
    send: line => child.stdin.write(line + '\n'),
    async read(label) {
      const row = await bounded(lines.next(), label);
      assert.ok(!row.done, 'Peer exited early waiting for ' + label);
      return row.value;
    },
  };
}

async function connect(cleanup) {
  const { PHONE_TEST_NODE: node, PHONE_TEST_MOBILE: mobile, PHONE_TEST_TICKET: ticket,
    PHONE_TEST_BRIDGE: bridge } = process.env;
  delete process.env.PHONE_TEST_TICKET;
  delete process.env.PHONE_TEST_BRIDGE;
  assert.ok(/^[a-f0-9]{64}$/.test(ticket) && /^\d+$/.test(bridge));
  const desktop = peer(node, [join(process.env.TEMP, 'desktop.mjs')], { PHONE_TEST_TICKET: ticket }, cleanup);
  const port = /^port (\d+)$/.exec(await desktop.read('relay'))?.[1];
  assert.ok(port && Number(port) > 0 && Number(port) <= 65535);
  const driver = peer(mobile, ['--ignored', '--exact', 'tests::local_driver', '--nocapture', '--format', 'terse'],
    { ELEVENEX_TEST_RELAY_PORT: port }, cleanup);
  const send = command => driver.send(JSON.stringify(command));
  async function next(type) {
    let line;
    do { line = await driver.read(type); } while (!line.startsWith('{'));
    let event;
    try { event = JSON.parse(line); } catch { assert.fail('Invalid driver event.'); }
    assert.equal(event.type, type);
    if (type !== 'store') assert.ok(!line.includes('t'.repeat(43)));
    return event;
  }
  async function state(phase) {
    let event = await next('state');
    if (phase === 'pending' && event.phase === 'offline' && !event.error) event = await next('state');
    assert.equal(event.phase, phase);
    return event;
  }
  const ask = command => {
    desktop.send(command);
    return desktop.read(command);
  };
  const command = async value => assert.ok(await ask(value) === 'ok', 'Desktop fixture refused command.');
  const audit = async dials => assert.deepEqual(JSON.parse(await ask('audit')), { claimed: true, dials });
  // This serial in-memory vault belongs to the test's native side only.
  let saved = null, serial = 0;
  function store({ id, value }, erase = false) {
    assert.equal(id, ++serial);
    assert.ok(erase ? value === null : typeof value === 'string' && value.length && value !== saved);
    saved = value;
    send({ type: 'stored', id, ok: true });
  }
  await state('signed-out');
  send({ type: 'sign-in', provider: 'github', name: 'Phone' });
  const first = await state('signing-in');
  const handoff = await next('browser');
  const login = JSON.parse(await ask('login'));
  assert.ok(/^[\w-]{43}$/.test(login.loginId) &&
    handoff.url === 'https://connect.elevenex.app/auth/start/' + login.loginId);
  assert.ok(first.code === login.code && /^(?:[0-9A-F]{4}-){3}[0-9A-F]{4}$/.test(first.code));
  await command('consent');
  const initial = await next('store');
  const id = login.desktop;
  async function closed(failed, target = id) {
    const event = await next('closed');
    assert.ok(event.id === target && !!event.error === failed, 'Unexpected workspace close.');
  }
  async function denied(target = id) {
    send({ type: 'open', id: target });
    await closed(true, target);
  }
  await denied();
  store(initial);
  const code = /^code ((?:[0-9A-F]{4}-){3}[0-9A-F]{4})$/.exec(await ask('code'))?.[1];
  assert.ok(code);
  async function pending(confirmed, error = false) {
    const snapshot = await state('pending');
    assert.equal(snapshot.account, 'github:123');
    assert.equal(snapshot.confirmed, confirmed);
    assert.equal(!!snapshot.error, error);
    assert.equal(snapshot.devices.length, 1);
    const [own] = snapshot.devices;
    assert.ok(own.local && own.pending && own.id === login.id && !own.online && own.host === null);
    assert.ok(snapshot.code === code && own.code === code && code !== first.code);
  }
  await pending(false);
  await denied();
  send({ type: 'confirm', code: first.code });
  await pending(false, true);
  send({ type: 'confirm', code });
  store(await next('store'));
  await pending(true);
  await denied();
  desktop.send('approve');
  await command('another'); // FIFO barrier and a second, unapproved device.
  send({ type: 'refresh' });
  const online = await state('online');
  assert.ok(online.confirmed && online.devices.every(device => !device.online && device.host === null));
  await denied();
  await audit(0);
  await command('bridge ' + bridge);
  send({ type: 'refresh' });
  const shared = await state('online');
  assert.equal(shared.devices.length, 3);
  const visible = shared.devices.filter(device => device.online);
  assert.ok(visible.length === 1 && visible[0].id === id && visible[0].host === 'desktop');
  for (const device of shared.devices.filter(device => device.id !== id)) await denied(device.id);
  await audit(0);
  for (const mismatch of ['wrong host', 'wrong viewer']) {
    await command(mismatch);
    await denied();
  }
  await audit(2);
  await command('correct');
  console.log('Both comparisons matched. Pending, unshared and mismatched TLS peers were refused.');
  let dials = 2;
  return {
    async open() {
      send({ type: 'open', id });
      const workspace = await next('workspace');
      assert.ok(workspace.id === id && workspace.name === 'Desktop' && /^[a-f0-9]{64}$/.test(workspace.launch));
      assert.ok(Number.isInteger(workspace.port) && workspace.port > 0 && workspace.port <= 65535);
      await audit(++dials);
      return workspace;
    },
    async leave() { send({ type: 'disconnect' }); await closed(false); },
    logout: () => closed(false),
    async revoke() {
      desktop.send('remove');
      await closed(false);
      store(await next('store'), true);
      const final = await state('signed-out');
      assert.ok(final.error?.includes('removed') && !final.devices.length && !saved);
      await denied();
      await audit(dials);
    },
  };
}

module.exports = { connect, bounded };
