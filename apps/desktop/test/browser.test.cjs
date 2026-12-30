const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { BrowserDriverLease } = require('../dist/browser/driver');
const { browserUrl, command, agentCommand, layout, intersect, loopback } = require('../dist/browser/validation');
const { BrowserPersistence } = require('../dist/browser/persistence');
const { readBrowserPreview, BrowserPreviewImage } = require('../dist/browser/task-preview');
const id = '11111111-1111-4111-8111-111111111111';

test('passive previews omit private page fields, bound titles/tabs and discard replaced owners', async () => {
  const tab = { id, title: 'Checkout', url: 'http://localhost:3000/cart?token=secret#form', generation: 1, target: { text: 'form value' } };
  let state = { scopeId: 'scope', taskId: 7, active: id, tabs: [tab, { ...tab, id: 'secret', url: 'file:///local' },
    ...Array.from({ length: 14 }, (_, i) => ({ ...tab, id: String(i), title: 'x'.repeat(240) }))] };
  let finish;
  const browser = { closed: false, snapshot: () => state, previewThumbnail: () => new Promise(resolve => { finish = resolve; }) };
  let owner = browser;
  const read = () => readBrowserPreview('scope', 7, () => owner);
  const first = read();
  finish('data:image/jpeg;base64,abc');
  const preview = await first;
  assert.deepEqual(preview.tabs[0], { id, title: 'Checkout', url: 'http://localhost:3000/cart' });
  assert.equal(preview.tabs.length, 11); assert.equal(preview.tabs[1].title.length, 200);
  assert.equal(preview.thumbnail, 'data:image/jpeg;base64,abc');
  const moved = read();
  state = { ...state, active: '3' }; finish('data:image/jpeg;base64,old');
  assert.equal((await moved).thumbnail, undefined);
  const replaced = read();
  owner = undefined; finish('data:image/jpeg;base64,old');
  assert.deepEqual(await replaced, { scopeId: 'scope', taskId: 7, active: null, tabs: [] });
  await assert.rejects(readBrowserPreview('other', 7, () => browser), /scope changed/);
});

test('preview captures coalesce, keep guests hidden and discard oversized pixels or a changed document', async () => {
  const image = new BrowserPreviewImage();
  let captured = 0, bytes = 48 * 1024 + 1, finish;
  const contents = { capturePage: (bounds, visibility) => {
    assert.deepEqual(bounds, { x: 0, y: 0, width: 960, height: 540 });
    assert.deepEqual(visibility, { stayHidden: true, stayAwake: false });
    captured++;
    return new Promise(resolve => { finish = () => resolve({ isEmpty: () => false, resize: () => ({ toJPEG: () => Buffer.alloc(bytes) }) }); });
  } };
  const viewport = { width: 1200, height: 800 };
  const large = image.read('a', contents, viewport, () => true), same = image.read('a', contents, viewport, () => true);
  assert.equal(captured, 1); finish(); assert.deepEqual(await Promise.all([large, same]), [undefined, undefined]);
  bytes = 32;
  const stale = image.read('b', contents, viewport, () => false);
  finish(); assert.equal(await stale, undefined);
});

test('force recovery is a strict human command, never an agent command', () => {
  assert.deepEqual(command({ kind: 'recover', tabId: id }), { kind: 'recover', tabId: id });
  assert.throws(() => command({ kind: 'recover', tabId: id, code: 'unsafe' }));
  assert.throws(() => agentCommand({ kind: 'recover', tabId: id, generation: 1 }));
});

test('what a browser can do does not depend on what it says', () => {
  const { remoteBrowserState } = require('../dist/browser/remote-state');
  const state = { taskId: 1, revision: 1, surfaceEpoch: 0, controlsFocus: 0, active: null, tabs: [], picked: null, picking: false, pickerMessage: null, feedback: false, ports: [], privacy: 'content-withheld' };
  const { canRecover, streamVersion, pointerLock } = remoteBrowserState({ ...state, canRecover: false, pointerLock: true }, 'scope', 1);
  assert.deepEqual([canRecover, streamVersion, pointerLock], [true, 1, undefined]);
});

test('tab moves validate stable anchors and remain unavailable to agent commands', () => {
  for (const beforeTabId of [null, id]) assert.deepEqual(command({ kind: 'move-tab', tabId: id, beforeTabId }), { kind: 'move-tab', tabId: id, beforeTabId });
  for (const beforeTabId of [undefined, 0, 'missing', [], {}]) assert.throws(() => command({ kind: 'move-tab', tabId: id, beforeTabId }));
  assert.throws(() => command({ kind: 'move-tab', tabId: id, beforeTabId: null, tabs: [] }));
  assert.throws(() => agentCommand({ kind: 'move-tab', tabId: id, generation: 1, beforeTabId: null }));
});

test('tab input requires an agent lease; takeover invalidates every previously queued generation', () => {
  const lease = new BrowserDriverLease('you');
  assert.throws(() => lease.assert(1));
  lease.handBack(2); const generation = lease.generation; lease.assert(generation);
  lease.takeOver(); assert.equal(lease.waiting, false); assert.equal(lease.agentPaused, false); assert.throws(() => lease.assert(generation));
  lease.handBack(2); assert.throws(() => lease.assert(generation)); lease.assert(lease.generation, 2); assert.throws(() => lease.assert(lease.generation, 3));
  lease.takeOver(true); assert.equal(lease.driver, 'needs'); assert.throws(() => lease.assert(lease.generation));
});
test('user Stop survives presentation revocation until explicit handoff', () => {
  const lease = new BrowserDriverLease('you');
  assert.equal(lease.agentPaused, false);
  lease.handBack(2);
  lease.takeOver(false, false);
  assert.equal(lease.agentPaused, false, 'A UI-only revocation allows fresh acquisition');
  lease.handBack(2);
  lease.stopAgent();
  lease.takeOver(false, false);
  assert.equal(lease.agentPaused, true);
  assert.equal(lease.waiting, true);
  lease.handBack(2);
  assert.equal(lease.agentPaused, false);
  lease.takeOver(true);
  assert.equal(lease.agentPaused, false, 'A human request is not an explicit user block');
});
test('an explicit block also protects an idle tab and survives ordinary input', () => {
  const lease = new BrowserDriverLease('you');
  lease.stopAgent();
  lease.takeOver();
  assert.equal(lease.agentPaused, true);
  assert.equal(lease.waiting, true);
  lease.handBack(2);
  lease.takeOver();
  assert.equal(lease.agentPaused, false);
  assert.equal(lease.waiting, false);
});
test('navigation and tools reject privileged protocols, credentials, unknown fields and invalid coordinates', () => {
  for (const url of ['javascript:alert(1)', 'file:///etc/passwd', 'app://elevenex', 'https://user:pass@example.com', 'https://example.com/\nsecret']) assert.throws(() => browserUrl(url));
  for (const value of ['http://127.1', 'http://2130706433', 'http://localhost.', 'http://x.localhost', 'http://[::ffff:127.0.0.1]', 'http://127.0.0.2']) assert.equal(loopback(new URL(value)), true);
  assert.equal(loopback(new URL('https://example.com')), false);
  assert.equal(browserUrl('https://example.com/'), 'https://example.com/');
  assert.deepEqual(command({ kind: 'new-tab' }), { kind: 'new-tab' });
  assert.deepEqual(command({ kind: 'forward', tabId: id }), { kind: 'forward', tabId: id });
  assert.throws(() => command({ kind: 'forward', tabId: id, url: 'https://example.com' }));
  assert.throws(() => command({ kind: 'forward', tabId: 'missing' }));
  assert.throws(() => command({ kind: 'new-tab', url: 'file:///etc/passwd' }));
  assert.throws(() => agentCommand({ kind: 'new-tab' }));
  assert.throws(() => command({ kind: 'open', url: 'https://example.com', preload: '/tmp/unsafe' }));
  assert.throws(() => agentCommand({ kind: 'type', tabId: id, generation: 1, text: 'secret' }));
  assert.throws(() => agentCommand({ kind: 'click', tabId: id, generation: 1, x: NaN, y: 2, step: 'Click' }));
  assert.throws(() => command({ kind: 'theme', tabId: id, theme: 'custom-css' }));
  assert.throws(() => layout({ sequence: 1, visible: true, reducedMotion: false, bounds: { x: 1, y: 1, width: Infinity, height: 1 } }));
  assert.deepEqual(intersect({ x: 90.2, y: 5, width: 200, height: 100 }, 120, 80), { x: 91, y: 5, width: 29, height: 75 });
});
test('task navigation persistence bounds tabs and strips credential-bearing query/fragment on restore', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ex-browser-test-'));
  try {
    const store = new BrowserPersistence(root);
    store.save('machine:task:1', { active: 0, tabs: [{ url: 'https://example.com/account?token=private#code', width: 'phone' }] });
    await store.flush();
    assert.deepEqual(await store.read('machine:task:1'), { active: 0, tabs: [{ url: 'https://example.com/account', width: 'phone' }] });
    assert.equal(await store.read('other-machine:task:1'), null);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('cached browser lifetime asks again after a failure, retires a closed task and cancels its question', async context => {
  const { watchTaskBrowser } = require('../dist/browser/task-lifetime');
  const checks = [];
  const client = {
    execute(window, scope, key, mutation, _operation, _timeout, signal) {
      assert.deepEqual([window, scope, key, mutation], [1, 'scope', 'task-browser-lifetime:2', false]);
      const check = { ...Promise.withResolvers(), signal };
      checks.push(check);
      return check.promise;
    },
  };
  const until = async count => { while (checks.length < count) await new Promise(resolve => setTimeout(resolve, 20)); };
  const settle = () => new Promise(resolve => setTimeout(resolve, 20));
  const retire = context.mock.fn();
  const stop = watchTaskBrowser(client, 1, 'scope', 2, retire);
  checks[0].resolve({ ok: true, value: false });
  await until(2);
  checks[1].resolve({ ok: false, error: { code: 'transport' } });
  await settle();
  assert.equal(checks.length, 2, 'A failure is not asked about at once');
  await until(3);
  assert.equal(retire.mock.callCount(), 0);
  checks[2].resolve({ ok: true, value: true });
  await settle();
  assert.equal(retire.mock.callCount(), 1);
  stop();

  const cancel = watchTaskBrowser(client, 1, 'scope', 2, retire);
  cancel();
  assert.equal(checks[3].signal.aborted, true);
  checks[3].resolve({ ok: false, error: { code: 'http', status: 404 } });
  await settle();
  assert.equal(retire.mock.callCount(), 1, 'A late result cannot retire a replacement');
  watchTaskBrowser(client, 1, 'scope', 2, retire);
  checks[4].resolve({ ok: false, error: { code: 'http', status: 409 } });
  await settle();
  assert.equal(retire.mock.callCount(), 2);
});

test('a cached browser expires if its task stays unreachable', async context => {
  const { watchTaskBrowser } = require('../dist/browser/task-lifetime');
  let elapsed = 100_000;
  context.mock.getter(globalThis, 'performance', () => ({ now: () => elapsed }));
  const retire = context.mock.fn();
  const client = { execute: async () => ({ ok: false, error: { code: 'timeout' } }) };
  const stop = watchTaskBrowser(client, 1, 'scope', 2, retire);
  try {
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(retire.mock.callCount(), 0, 'It counts from the first failure, not from the last answer');
    elapsed += 31_000;
    await new Promise(resolve => setTimeout(resolve, 2100));
    assert.equal(retire.mock.callCount(), 1);
  } finally { stop(); }
});

test('public proxy destinations reject private, rebound and reserved addresses', () => {
  const { publicBrowserAddress } = require('@elevenex/browser-network');
  for (const value of ['127.0.0.1', '0.0.0.0', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '192.0.2.1', '198.18.0.1', '203.0.113.1', '224.0.0.1', '::1', '::ffff:127.0.0.1', 'fd00::1', 'fe80::1', '2001:db8::1', '2001::1', '3fff::1']) assert.equal(publicBrowserAddress(value), false, value);
  for (const value of ['8.8.8.8', '1.1.1.1', '192.0.78.24', '2001:4860:4860::8888']) assert.equal(publicBrowserAddress(value), true, value);
});

test('task SOCKS transport bounds handshakes, preserves streams and closes owned sockets', async context => {
  const { createServer, createConnection } = require('node:net');
  const { once } = require('node:events');
  const { browserSocks } = require('@elevenex/browser-network');
  const echo = createServer(socket => socket.pipe(socket));
  await new Promise(resolve => echo.listen(0, '127.0.0.1', resolve));
  context.after(() => new Promise(resolve => echo.close(resolve)));
  let resolutions = 0;
  const proxy = await browserSocks(async () => { resolutions++; return { host: '127.0.0.1', port: echo.address().port }; });
  context.after(() => proxy.close());
  const bad = createConnection(proxy.port, '127.0.0.1'); bad.on('error', () => undefined);
  const badClosed = once(bad, 'close'); bad.end(Buffer.alloc(1100, 65)); await badClosed;
  assert.equal(resolutions, 0, 'An invalid browser request must not become a connector');
  const client = createConnection(proxy.port, '127.0.0.1'); client.on('error', () => undefined);
  const greeting = once(client, 'data'); client.write(Buffer.from([5, 1, 0])); assert.deepEqual((await greeting)[0], Buffer.from([5, 0]));
  const connected = once(client, 'data'); client.write(Buffer.from([5, 1, 0, 1, 127, 0, 0, 1, 0x12, 0x34]));
  assert.equal((await connected)[0][1], 0);
  const response = once(client, 'data'); client.write('opaque task data'); assert.equal((await response)[0].toString(), 'opaque task data');
  const closed = once(client, 'close'); proxy.disconnect(); await closed; assert.equal(resolutions, 1);
});

test('busy task tabs leave room for page resources and queue bursts until a connection closes', { timeout: 10000 }, async () => {
  const { createServer, createConnection } = require('node:net');
  const { once } = require('node:events');
  const { browserSocks } = require('@elevenex/browser-network');
  const site = createServer(socket => { socket.on('error', () => socket.destroy()); socket.pipe(socket); });
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  const clients = [];
  let resolutions = 0;
  const proxy = await browserSocks(async () => {
    resolutions++;
    return { host: '127.0.0.1', port: site.address().port };
  });
  async function connect() {
    const client = createConnection(proxy.port, '127.0.0.1');
    clients.push(client);
    const reply = async command => {
      const received = once(client, 'data');
      client.write(Buffer.from(command));
      assert.equal((await received)[0][1], 0);
    };
    await reply([5, 1, 0]);
    await reply([5, 1, 0, 1, 127, 0, 0, 1, 0, 80]);
    return client;
  }
  try {
    // Keep existing tabs open while the new document requests its dependencies.
    for (let batch = 0; batch < 8; batch++)
      await Promise.all(Array.from({ length: 16 }, connect));
    const resource = connect();
    await once(clients.at(-1), 'connect');
    assert.equal(resolutions, 128);
    clients[0].destroy();
    const script = await resource;
    const response = once(script, 'data');
    script.write('sign-in script');
    assert.equal((await response)[0].toString(), 'sign-in script');
    assert.equal(resolutions, 129);
    const queued = createConnection(proxy.port, '127.0.0.1');
    clients.push(queued);
    queued.on('error', () => undefined);
    await once(queued, 'connect');
    const closed = new Promise(resolve => queued.once('close', resolve));
    proxy.disconnect();
    await closed;
    assert.equal(resolutions, 129, 'disconnect must not admit queued requests');
  } finally {
    for (const client of clients) client.destroy();
    await proxy.close();
    await new Promise(resolve => site.close(resolve));
  }
});

test('stream input rejects unrestricted commands, unbounded text, invalid pointers and clipboard verbs', () => {
  const { streamInput } = require('../dist/browser/validation');
  for (const value of [{kind:'eval',code:'secret'}, {kind:'text',text:'x'.repeat(65537)}, {kind:'clipboard',operation:'readAll'}, {kind:'pointer',type:'down',x:-1,y:1,button:'left',buttons:1,clicks:1,modifiers:0}]) assert.throws(()=>streamInput(value));
  assert.deepEqual(streamInput({kind:'text',text:'世界'}), {kind:'text',text:'世界'});
});

test('SOCKS races pinned addresses without another DNS lookup when the first family is unavailable', async context => {
  const { createServer, createConnection } = require('node:net');
  const { once } = require('node:events');
  const { browserSocks } = require('@elevenex/browser-network');
  const echo = createServer(socket => socket.pipe(socket));
  await new Promise(resolve => echo.listen(0, '127.0.0.1', resolve));
  context.after(() => new Promise(resolve => echo.close(resolve)));
  const proxy = await browserSocks(async () => ({ host: 'pinned.invalid', port: echo.address().port, addresses: [
    { address: '::1', family: 6 }, { address: '127.0.0.1', family: 4 },
  ] }));
  context.after(() => proxy.close());
  const client = createConnection(proxy.port, '127.0.0.1');
  context.after(() => client.destroy());
  client.on('error', () => undefined);
  const greeting = once(client, 'data'); client.write(Buffer.from([5, 1, 0])); await greeting;
  const connected = once(client, 'data'); client.write(Buffer.from([5, 1, 0, 1, 1, 1, 1, 1, 0, 80]));
  assert.equal((await connected)[0][1], 0);
  const response = once(client, 'data'); client.write('pinned transport');
  assert.equal((await response)[0].toString(), 'pinned transport');
  client.destroy();
});

test('display stream bounds pending frames, authenticates receipts, adapts to slow consumers and stops on disposal', async context => {
  const { EventEmitter } = require('node:events');
  const { BrowserFrameStream } = require('../dist/browser/frame-stream');
  context.mock.timers.enable({apis:['setTimeout']});
  const debuggerApi=new EventEmitter();const commands=[];
  debuggerApi.isAttached=()=>true; debuggerApi.sendCommand=async(method,params)=>{commands.push({method,params});};
  const contents={debugger:debuggerApi,isDestroyed:()=>false};
  const frames=[];const stream=new BrowserFrameStream(contents,{scopeId:id,taskId:1,tabId:id},frame=>frames.push(frame));
  stream.setActive(true);await Promise.resolve();
  const frame=n=>debuggerApi.emit('message',{},'Page.screencastFrame',{sessionId:n,data:Buffer.from('image'+n).toString('base64'),metadata:{deviceWidth:390,deviceHeight:600}});
  frame(1);frame(2);frame(3);assert.equal(frames.length,1);
  stream.acknowledge('unrelated',1);assert.equal(frames.length,1);
  stream.acknowledge(frames[0].streamId,1);assert.equal(frames.length,2);assert.equal(Buffer.from(frames[1].jpeg).toString(),'image3');
  context.mock.timers.tick(1000);await Promise.resolve();assert.equal(commands.at(-1).method,'Page.stopScreencast');
  stream.destroy();assert.equal(debuggerApi.listenerCount('message'),0);frame(4);assert.equal(frames.length,2);
});

test('guest attachment accepts only a main-issued blank partition and removes inherited privileges', () => {
  const { hardenTaskGuest } = require('../dist/browser/guest-policy');
  for (const params of [{src:'https://evil.example',partition:id},{src:'about:blank',partition:'persist:default'},{src:'about:blank',partition:id,preload:'/unsafe'},{src:'about:blank',partition:id,webpreferences:'nodeIntegration=true'}]) assert.equal(hardenTaskGuest({},params,id),false);
  const prefs={preload:'/app-preload',nodeIntegration:true,sandbox:false,contextIsolation:false,webSecurity:false};
  assert.equal(hardenTaskGuest(prefs,{src:'about:blank',partition:id},id),true);
  assert.equal(prefs.preload,undefined);assert.equal(prefs.sandbox,true);assert.equal(prefs.contextIsolation,true);assert.equal(prefs.nodeIntegration,false);assert.equal(prefs.webSecurity,true);assert.equal(prefs.webviewTag,false);
});

const {remoteBrowserState}=require('../dist/browser/remote-state');
test('remote browser replies are bounded, resource matched and content allowlisted',()=>{
  const value={taskId:1,revision:1,surfaceEpoch:1,controlsFocus:0,tabs:[],active:null,ports:[],privacy:'content-withheld',picked:null,picking:false,pickerMessage:null,feedback:false,pageText:'never forward this'};
  assert.equal(remoteBrowserState(value,'scope',1).scopeId,'scope');
  assert.equal('pageText' in remoteBrowserState(value,'scope',1),false);
  const tab = { id, title: 'Page', url: 'https://example.com/', by: 'you', driver: 'you', agentSessionId: null, generation: 1, loading: false, ready: true, canGoBack: true, error: null, errors: 0, width: 'full', theme: 'system', slowNetwork: false, waiting: false };
  const withTab = { ...value, tabs: [tab], active: id };
  const step = { n: 2, total: 3, text: 'Waiting for results', status: 'waiting' };
  const agentCursor = { x: 50, y: 70, pulse: 3 };
  const agentHighlight = { x: 30, y: 50, width: 100, height: 40, label: 'Save' };
  const decorated = remoteBrowserState({ ...withTab, tabs: [{ ...tab, step, agentCursor: { ...agentCursor, script: 'withheld' }, agentHighlight }] }, 'scope', 1).tabs[0];
  assert.deepEqual(decorated.step, step); assert.deepEqual(decorated.agentCursor, agentCursor); assert.deepEqual(decorated.agentHighlight, agentHighlight);
  for (const change of [{ agentCursor: { ...agentCursor, x: NaN } }, { agentCursor: { ...agentCursor, pulse: -1 } }, { agentHighlight: { ...agentHighlight, width: -1 } }, { step: { ...step, status: 'html' } }])
    assert.throws(() => remoteBrowserState({ ...withTab, tabs: [{ ...tab, ...change }] }, 'scope', 1));
  const hovered = { tag: 'button', x: 10, y: 20, width: 100, height: 30 };
  assert.deepEqual(remoteBrowserState({ ...withTab, tabs: [{ ...tab, hovered: { ...hovered, text: 'private', attributes: ['value', 'secret'] } }] }, 'scope', 1).tabs[0].hovered, hovered);
  for (const change of [{ x: NaN }, { width: -1 }, { height: Infinity }, { tag: '<script>' }]) assert.throws(() => remoteBrowserState({ ...withTab, tabs: [{ ...tab, hovered: { ...hovered, ...change } }] }, 'scope', 1));
  const picked = { selector: 'html > body:nth-child(1) > button:nth-child(1)', tag: 'button', x: 1, y: 1, width: 20, height: 20 };
  const source = { file: 'src/App.tsx', line: 88, column: 7, kind: 'react-source-map' };
  assert.deepEqual(remoteBrowserState({ ...withTab, picked: { ...picked, source: { ...source, props: 'secret' } } }, 'scope', 1).picked.source, source);
  for (const metadata of [undefined, { ...source, line: -1 }, { ...source, file: '../secret.tsx' }, { ...source, file: 'app.tsx?token=secret' }]) {
    assert.deepEqual(remoteBrowserState({ ...withTab, picked: { ...picked, source: metadata } }, 'scope', 1).picked, picked);
  }
  const componentSource = { file: 'src/Checkout.vue', framework: 'vue' };
  assert.deepEqual(remoteBrowserState({ ...withTab, picked: { ...picked, componentSource: { ...componentSource, props: 'secret' } } }, 'scope', 1).picked.componentSource, componentSource);
  assert.equal(remoteBrowserState({ ...withTab, picked: { ...picked, componentSource: { ...componentSource, line: 0 } } }, 'scope', 1).picked.componentSource, undefined);
  assert.equal(remoteBrowserState({ ...withTab, picked: { ...picked, source, componentSource } }, 'scope', 1).picked.componentSource, undefined);
  assert.equal(remoteBrowserState(withTab, 'scope', 1).tabs[0].canGoForward, false);
  assert.equal(remoteBrowserState({ ...withTab, tabs: [{ ...tab, canGoForward: true }] }, 'scope', 1).tabs[0].canGoForward, true);
  assert.throws(() => remoteBrowserState({ ...withTab, tabs: [{ ...tab, canGoForward: 'true' }] }, 'scope', 1));
  for(const invalid of [{...value,taskId:2},{...value,ports:Array(33).fill(80)},{...value,ports:[0]},{...value,privacy:'masked'},{...value,revision:Infinity},{...value,picked:{selector:'input[value=secret]',tag:'input',x:0,y:0,width:1,height:1}},{...value,attention:{kind:'eval',message:'x',outside:true}}])assert.throws(()=>remoteBrowserState(invalid,'scope',1));
});

const {nativeBrowserInput}=require('../dist/browser/native-input');
test('unresponsive page observation expires without dispatching late native input',async()=>{
  let dispatched=0,release;
  const pending=new Promise(resolve=>{release=resolve;});
  const contents={executeJavaScriptInIsolatedWorld:()=>pending,isDestroyed:()=>true};
  const result=await nativeBrowserInput(contents,async()=>{dispatched++;},()=>undefined,'click');
  assert.equal(result,false);release();await Promise.resolve();assert.equal(dispatched,0);
});

test('human input batches exclude nesting and clipboard, and bound events and aggregate text',()=>{
  const {streamInput}=require('../dist/browser/validation');
  const event={kind:'text',text:'界'};
  assert.deepEqual(streamInput({kind:'batch',events:[event,event]}),{kind:'batch',events:[event,event]});
  for(const events of [[],Array(33).fill(event),[{kind:'batch',events:[event]}],[{kind:'clipboard',operation:'paste'}],[{kind:'text',text:'x'.repeat(65536)},event]])assert.throws(()=>streamInput({kind:'batch',events}));
});


test('detached-window labels are bounded presentation data with no executable settings', () => {
  const { windowContext } = require('../dist/browser/validation');
  const context = { projectName: 'Elevenex', taskName: 'Checkout', branchName: 'feat/checkout', machineName: 'This Mac', stage: 'active', hue: 'pine' };
  assert.deepEqual(windowContext(context), context);
  assert.throws(() => windowContext({ ...context, projectImage: 'file:///tmp/icon.png' }), /Invalid project image/);
  for (const invalid of [{ ...context, preload: '/unsafe' }, { ...context, taskName: 'x'.repeat(257) }, { ...context, projectName: 'bad\nlabel' }, { ...context, stage: 'running' }, { ...context, hue: 'url(secret)' }]) assert.throws(() => windowContext(invalid));
});

test('human input satisfies the shared desktop/runtime protocol cases', () => {
  const { streamInput } = require('../dist/browser/validation');
  for (const { valid, input } of require('../../../test/fixtures/task-browser-input.json')) {
    if (valid) assert.deepEqual(streamInput(input), input);
    else assert.throws(() => streamInput(input), JSON.stringify(input));
  }
});

test('a late native screencast start reconciles the current visible presentation', async () => {
  const { EventEmitter } = require('node:events');
  const { BrowserFrameStream } = require('../dist/browser/frame-stream');
  const debuggerApi = new EventEmitter(), commands = [];
  let release;
  debuggerApi.isAttached = () => true;
  debuggerApi.sendCommand = method => {
    commands.push(method);
    if (commands.length === 1) return new Promise(resolve => { release = resolve; });
    return Promise.resolve();
  };
  const stream = new BrowserFrameStream({ debugger: debuggerApi, isDestroyed: () => false }, { scopeId: id, taskId: 1, tabId: id }, () => undefined);
  stream.setActive(true); stream.setActive(false); stream.setActive(true);
  release();
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.equal(commands.at(-1), 'Page.startScreencast', 'An older completion must not leave a visible stream stopped');
  stream.destroy();
});

test('site workflow replies and relative input are human-only bounded intents', () => {
  const { streamInput } = require('../dist/browser/validation');
  const reply = { kind: 'dialog-response', tabId: id, requestId: id, accept: true, text: 'private response' };
  assert.deepEqual(command(reply), reply);
  assert.throws(() => command({ ...reply, text: 'x'.repeat(4097) }));
  assert.throws(() => command({ ...reply, filePath: '/etc/passwd' }));
  assert.throws(() => agentCommand({ ...reply, generation: 1 }));
  assert.throws(() => agentCommand({ kind: 'choose-files', tabId: id, requestId: id }));
  const relative = { kind: 'pointer-relative', deltaX: 10, deltaY: -10, buttons: 0, modifiers: 0 };
  assert.deepEqual(streamInput(relative), relative);
  assert.throws(() => streamInput({ ...relative, deltaX: Infinity }));
  assert.throws(() => streamInput({ ...relative, deltaY: 10001 }));
});

async function engine(context, refuse) {
  const { WebSocketServer } = require('ws');
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, verifyClient: (_info, done) => done(!refuse, refuse) });
  await new Promise(resolve => server.once('listening', resolve));
  context.after(() => { for (const socket of server.clients) socket.terminate(); server.close(); });
  const connections = [], waiting = [];
  server.on('connection', (socket, request) => {
    const heard = [];
    const connection = { socket, request, heard, say: message => socket.send(JSON.stringify(message)),
      until: async wanted => { for (;;) { const found = heard.find(wanted); if (found) return found; await new Promise(resolve => setTimeout(resolve, 5)); } } };
    socket.on('message', data => heard.push(JSON.parse(data)));
    connections.push(connection); waiting.shift()?.(connection);
  });
  const client = { scope: 'scope', state: () => ({ scope: { id: client.scope } }),
    execute: async (_window, _scope, _key, _mutation, operation, _timeout, signal) => {
      try { return { ok: true, value: await operation({ url: `http://127.0.0.1:${server.address().port}`, headers: { 'X-Elevenex-Key': 'key' } }, signal) }; }
      catch (error) { return { ok: false, error: error.detail ?? { code: 'transport' } }; }
    } };
  return { client, connections, next: () => connections.length ? Promise.resolve(connections.at(-1)) : new Promise(resolve => waiting.push(resolve)), after: () => new Promise(resolve => waiting.push(resolve)) };
}
function agentBrowser(context) {
  const jobs = [], listeners = new Set();
  return { scopeId: 'scope', taskId: 1, jobs, listeners, requests: [], ports: [],
    setPorts(ports) { this.ports = ports; }, revoke: context.mock.fn(), suspend: context.mock.fn(), destroy: context.mock.fn(),
    humanResults() { return this.requests; }, watch(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    code: (session, command, signal) => new Promise((resolve, reject) => jobs.push({ session, command, signal, resolve, reject })) };
}
const job = (id, session = 2) => ({ type: 'run', id, sessionId: session, code: 'return 42', timeoutMs: 15000 });
const ids = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333'];

test('agent code runs side by side over one connection and answers with its result or reason', async context => {
  const { BrowserAutomation } = require('../dist/browser/automation');
  const { client, next } = await engine(context), task = agentBrowser(context), automation = new BrowserAutomation(1, client);
  context.after(() => automation.dispose());
  automation.select(task);
  const connection = await next();
  assert.match(connection.request.url, /^\/api\/desktop-browser\/tasks\/1\/jobs\?desktop=[a-f0-9-]{36}$/);
  assert.equal(connection.request.headers['x-elevenex-key'], 'key');
  connection.say({ type: 'ports', ports: [3000] });
  connection.say(job(ids[0], 2)); connection.say(job(ids[1], 3)); connection.say({ type: 'reset', id: ids[2], sessionId: 3 });
  while (task.jobs.length < 3) await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(task.ports, [3000]);
  assert.deepEqual(task.jobs.map(({ session, command }) => [session, command.code, command.reset]), [[2, 'return 42', undefined], [3, 'return 42', undefined], [3, '', true]]);
  task.jobs[1].resolve({ value: 42 }); task.jobs[2].reject(new Error('Reset'));
  assert.deepEqual((await connection.until(message => message.type === 'done')).result, { value: 42 });
  assert.equal((await connection.until(message => message.type === 'failed')).message, 'Reset');
  connection.say({ type: 'cancel', id: ids[0] });
  while (!task.jobs[0].signal.aborted) await new Promise(resolve => setTimeout(resolve, 5));

  const request = { id: 'r', status: 'pending' };
  task.requests = [request]; for (const listener of task.listeners) { listener(); listener(); }
  await connection.until(message => message.type === 'requests');
  task.requests = [{ ...request, status: 'completed' }]; for (const listener of task.listeners) listener();
  await connection.until(message => message.type === 'requests' && message.requests[0].status === 'completed');
  assert.equal(connection.heard.filter(message => message.type === 'requests').length, 2, 'Only news is told');
});

test('a lost connection stops the code, takes control and is made again without running anything twice', async context => {
  const { BrowserAutomation } = require('../dist/browser/automation');
  const { client, next, after } = await engine(context), task = agentBrowser(context), automation = new BrowserAutomation(1, client);
  context.after(() => automation.dispose());
  automation.select(task);
  const first = await next();
  first.say(job(ids[0]));
  while (!task.jobs.length) await new Promise(resolve => setTimeout(resolve, 5));
  task.requests = [{ id: 'r', status: 'pending' }];
  const again = after();
  first.socket.terminate();
  const second = await again;
  assert.equal(task.jobs[0].signal.aborted, true);
  assert.equal(task.revoke.mock.callCount(), 1);
  assert.equal(second.request.url, first.request.url, 'The engine knows the browser again');
  await second.until(message => message.type === 'requests');
  assert.equal(task.jobs.length, 1);

  automation.deactivate(task);
  await new Promise(resolve => second.socket.once('close', resolve));
  assert.equal(task.suspend.mock.callCount(), 1);
  assert.equal(task.listeners.size, 0);
});

test('a browser goes with its task', async context => {
  const { BrowserAutomation } = require('../dist/browser/automation');
  const { client, next } = await engine(context), task = agentBrowser(context), automation = new BrowserAutomation(1, client);
  automation.select(task);
  (await next()).socket.close();
  while (!task.destroy.mock.callCount()) await new Promise(resolve => setTimeout(resolve, 5));
  const refused = await engine(context, 409), other = agentBrowser(context);
  new BrowserAutomation(1, refused.client).select(other);
  while (!other.destroy.mock.callCount()) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(refused.connections.length, 0);
});

test('local-tab intents remain human-only and reject unknown locations', () => {
  for (const location of ['local', 'remote']) assert.deepEqual(command({ kind: 'new-tab', location }), { kind: 'new-tab', location });
  for (const location of ['shell', 1, null, {}]) assert.throws(() => command({ kind: 'new-tab', location }));
  assert.throws(() => agentCommand({ kind: 'open', url: 'https://example.com', location: 'local' }));
});

test('server-routed task networking grants explicit localhost without local DNS or egress', async t => {
  const { TaskBrowserNetwork } = require('../dist/browser/network');
  let authorize, closed = 0, paused = 0, forwards = 0, current = true;
  const network = new TaskBrowserNetwork(true, async () => { forwards++; throw new Error('Unexpected forward'); }, () => current, () => true, port => port === 11111, async check => {
    authorize = check;
    return { port: 49152, close: async () => { closed++; }, disconnect: () => { paused++; } };
  });
  t.after(() => network.close());
  const session = { setProxy: async config => assert.equal(config.proxyRules, 'socks5://127.0.0.1:49152'), forceReloadProxyConfig: async () => {}, resolveProxy: async () => 'SOCKS5 127.0.0.1:49152' };
  await network.configure(session);
  assert.doesNotThrow(() => authorize('public.invalid', 443), 'DNS stays on the server');
  assert.throws(() => authorize('localhost', 3000));
  await network.authorize('http://localhost:3000');
  assert.doesNotThrow(() => authorize('localhost', 3000));
  assert.equal(network.allowed('ws://localhost:3000/socket'), true);
  assert.equal(network.allowed('ws://localhost:3001/socket'), false);
  assert.throws(() => authorize('public.invalid', 11111));
  await assert.rejects(network.authorize('http://localhost:11111'));
  assert.equal(forwards, 0, 'Tab navigation never creates an outside-browser forward');
  network.pause(); await Promise.resolve(); assert.equal(paused, 1);
  current = false; assert.throws(() => authorize('public.invalid', 443));
  network.close(); await Promise.resolve(); assert.equal(closed, 1);
});

test('mixed tabs preserve engines, selection, ordering and per-display layout authority', async () => {
  const { MixedTaskBrowser } = require('../dist/browser/mixed-task');
  let nextId = 0;
  const changes = [], hosts = [];
  const create = (engine, changed) => {
    let state = { scopeId: 'scope', taskId: 1, revision: 0, surfaceEpoch: 7, controlsFocus: 0, tabs: [], active: null, picked: null, picking: false, pickerMessage: null, feedback: false, ports: [], privacy: 'content-withheld' };
    const host = { engine, commands: [], layouts: [], destroyed: 0, restore: async () => {}, refresh: async () => {}, closed: false,
      snapshot: () => state, hasContents: () => true, attach: () => true, hasDetached: () => false,
      hide: () => { state = { ...state, surfaceEpoch: state.surfaceEpoch + 1 }; changed(); },
      suspend: () => {}, revoke: () => {}, maintain: () => {}, surfaces: () => [], destroy: () => { host.destroyed++; },
      position: input => host.layouts.push(input),
      command: async input => {
        host.commands.push(input);
        if (input.kind === 'new-tab') { const tab = { id: engine + ++nextId, execution: engine === 'desktop' ? 'local' : 'remote', ...(engine === 'desktop' ? { agentAccess: 'unavailable', routing: 'server' } : {}) }; state = { ...state, tabs: [...state.tabs, tab], active: tab.id }; }
        if (input.kind === 'select') state = { ...state, active: input.tabId };
        if (input.kind === 'close') { const tabs = state.tabs.filter(tab => tab.id !== input.tabId); state = { ...state, tabs, active: tabs.at(-1)?.id ?? null }; }
        changed(); return state;
      },
    };
    hosts.push(host); return host;
  };
  const task = new MixedTaskBrowser('scope', 1, changed => create('machine', changed), changed => create('desktop', changed), state => changes.push(state));
  await task.restore();
  let state = await task.command({ kind: 'new-tab' }); const remoteId = state.active;
  const oldEpoch = state.surfaceEpoch;
  state = await task.command({ kind: 'new-tab', location: 'local' }); const localId = state.active;
  assert.equal(state.tabs.length, 2); assert.equal(state.active, localId);
  assert.equal(state.tabs.find(tab => tab.id === localId).agentAccess, 'unavailable');
  assert.equal(hosts[0].commands.length, 1, 'Local creation never enters the machine/agent host');
  assert.deepEqual(hosts[1].commands, [{ kind: 'new-tab' }]);
  task.position({ surfaceEpoch: oldEpoch, sequence: 1 }); assert.equal(hosts[1].layouts.length, 0, 'Late geometry from the other engine must be discarded');
  task.position({ surfaceEpoch: state.surfaceEpoch, sequence: 2 });
  assert.equal(hosts[1].layouts.at(-1).surfaceEpoch, hosts[1].snapshot().surfaceEpoch);
  state = await task.command({ kind: 'move-tab', tabId: localId, beforeTabId: remoteId });
  assert.deepEqual(state.tabs.map(tab => tab.id), [localId, remoteId]);
  state = await task.command({ kind: 'select', tabId: remoteId }); assert.equal(state.active, remoteId);
  assert.equal(state.tabs.find(tab => tab.id === localId).id, localId, 'Switching never replaces a loaded engine');
  const remoteCommand = hosts[0].command;
  let rejectSelection;
  hosts[0].command = () => new Promise((_resolve, reject) => { rejectSelection = reject; });
  const delayedSelection = task.command({ kind: 'select', tabId: remoteId });
  await task.command({ kind: 'select', tabId: localId });
  rejectSelection(new Error('Remote selection interrupted')); await assert.rejects(delayedSelection, /interrupted/);
  assert.equal(task.snapshot().active, localId, 'A failed old selection must not restore the wrong engine');
  hosts[0].command = remoteCommand;
  await task.command({ kind: 'select', tabId: remoteId });
  state = await task.command({ kind: 'close', tabId: remoteId }); assert.equal(state.active, localId);
  for (let i = 1; i < 12; i++) await task.command({ kind: 'new-tab', location: 'local' });
  await assert.rejects(task.command({ kind: 'new-tab' }), /Close a tab/);
  assert.ok(changes.every((state, i) => !i || state.revision > changes[i - 1].revision));
  task.destroy(); task.destroy(); assert.deepEqual(hosts.map(host => host.destroyed), [1, 1]);
});
