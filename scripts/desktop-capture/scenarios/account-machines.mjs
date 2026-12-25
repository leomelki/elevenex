import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

// Use --built. Only this disposable capture window receives synthetic replies.
export default async function* (capture) {
  await capture.viewport(960, 680);
  await capture.theme('dark');
  await capture.waitFor(() => document.querySelector('.account'));
  const contents = capture.window.webContents;
  const original = await capture.evaluate(() => window.elevenex.machineState());
  const hosts = [
    { id: 'dev', name: 'Paris dev', user: 'dev', host: 'dev.example.net' },
    { id: 'build', name: 'Build server', user: 'ci', host: 'build.example.net' },
    { id: 'staging', name: 'Staging', user: 'dev', host: 'staging.example.net' },
  ];
  const sample = {
    ...original, revision: 10000, hasOpenedMachine: true, localBackend: { phase: 'ready' }, hosts,
    remoteMachines: hosts.slice(0, 2).map((host, index) => ({
      hostId: host.id, windows: index ? 2 : 0, connection: { phase: 'ready', stage: 'transport', hostId: host.id },
    })),
  };
  const devices = [
    { id: 'a'.repeat(43), name: 'Studio PC', kind: 'computer', online: true, current: true },
    { id: 'b'.repeat(43), name: 'MacBook Pro', kind: 'computer', online: true, current: false },
    { id: 'c'.repeat(43), name: 'Ubuntu Paris', kind: 'server', online: true, current: false },
    { id: 'd'.repeat(43), name: 'Home server', kind: 'server', online: false, current: false },
  ];
  const pending = Promise.withResolvers();
  let directory = pending.promise;
  const opened = [];
  const handlers = {
    'machines:state': () => sample,
    'connect:access': () => 'online',
    'connect:directory': () => directory,
    'connect:open-machine': (_event, id) => { opened.push(id); return 'sample-scope'; },
    'connect:workspace': (_event, scope, request) => {
      assert.equal(scope, 'sample-scope');
      assert.equal(request.op, 'projects');
      return {items:[{id:1,name:'Elevenex'},{id:2,name:'Studio'},{id:3,name:'Website'}], nextCursor:null};
    },
    'connect:close': () => undefined,
  };
  const positions = selector => capture.evaluate(query => Array.from(document.querySelectorAll(query), node => {
    const { x, y, width, height } = node.getBoundingClientRect();
    return [x, y, width, height];
  }), selector);
  const local = 'ex-machine-home header, ex-machine-card, ex-machine-home footer, .directory-title';
  for (const [channel, handler] of Object.entries(handlers)) contents.ipc.handle(channel, handler);
  try {
    const loaded = once(contents, 'did-finish-load');
    contents.reload();
    await loaded;
    await capture.waitFor(() => document.querySelector('.directory .placeholder') && document.querySelectorAll('ex-machine-card').length === 4);
    await delay(550);
    const before = await positions(local);
    yield 'loading';
    pending.resolve(devices);
    await capture.waitFor(() => document.querySelectorAll('.directory .device').length === 3);
    assert.deepEqual(await positions(local), before);
    const rows = await positions('.directory .device');
    yield 'machines';
    await capture.hover('.directory .device:first-child');
    await delay(250);
    yield 'hover';
    await capture.click('.directory .device:first-child');
    await capture.waitFor(() => document.querySelectorAll('ex-connect-workspace .row').length === 3);
    yield 'workspace';
    assert.deepEqual(opened, [devices[1].id]);
    await capture.click('ex-connect-workspace nav button:first-child');
    await capture.waitFor(() => !document.querySelector('ex-connect-workspace'));
    directory = [...devices].reverse().map(device => ({ ...device, online: true }));
    // Directory polling runs every ten seconds.
    await delay(1500);
    await capture.waitFor(() => document.querySelectorAll('.directory .device:enabled').length === 3);
    assert.deepEqual(await positions('.directory .device'), rows);
    assert.deepEqual(await positions(local), before);
    assert.equal(await capture.evaluate(() => document.querySelector('.device-name').textContent.trim()), 'MacBook Pro');
    await capture.reducedMotion(true);
    await capture.theme('light');
    await capture.viewport(640, 740);
    yield 'narrow';
    await capture.click('.find');
    await capture.waitFor(() => document.activeElement?.type === 'search');
    await capture.cdp('Input.insertText', { text: 'Ubuntu' });
    await capture.waitFor(() => document.querySelectorAll('.directory .device').length === 1);
    await capture.press('Enter');
    await capture.waitFor(() => document.querySelectorAll('ex-connect-workspace .row').length === 3);
    assert.deepEqual(opened, [devices[1].id, devices[2].id]);
    await capture.click('ex-connect-workspace nav button:first-child');
    await capture.waitFor(() => !document.querySelector('ex-connect-workspace'));
    yield 'search';
    await capture.click('.search input');
    await capture.press('Escape');
    await capture.waitFor(() => document.querySelectorAll('ex-machine-card').length === 4);
    sample.hosts = [];
    sample.remoteMachines = [];
    sample.hasOpenedMachine = false;
    const refreshed = once(contents, 'did-finish-load');
    contents.reload();
    await refreshed;
    await capture.waitFor(() => document.querySelectorAll('.directory .device').length === 3);
    await delay(450);
    yield 'first-run';
  } finally {
    for (const channel of Object.keys(handlers)) contents.ipc.removeHandler(channel);
  }
}
