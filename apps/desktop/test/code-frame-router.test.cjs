const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { CodeFrameRouter } = require('../dist/code/frame-router');
const { codeWebviewEndpoint } = require('../dist/code/webview');

function setup() {
  let request, filter, permission, check;
  const session = {
    protocol: { handle: (_scheme, fn) => { request = fn; }, unhandle: () => {} },
    webRequest: { onBeforeRequest: (...args) => { filter = args.at(-1); } },
    setPermissionRequestHandler: fn => { permission = fn; },
    setPermissionCheckHandler: fn => { check = fn; }, setDevicePermissionHandler: () => {},
  };
  const router = new CodeFrameRouter(session);
  const a = 'https://a.code.elevenex.invalid', b = 'https://b.code.elevenex.invalid';
  const host = origin => ({ windowId: 1, authority: new URL(origin).host, active: true, htmlPreview: { owns: () => false }, allows: url => url === origin || url.startsWith(origin + '/'), handle: async () => new globalThis.Response('private') });
  const first = host(a), second = host(b); router.add(first); router.add(second);
  const contents = Object.assign(new EventEmitter(), {id:1,mainFrame:{},getURL:()=> 'app://elevenex/'});
  return {router,a,b,first,contents,request: (...args) => request(...args),filter: d => { let result; filter(d,v=>{result=v;}); return result; },permission: (...args) => permission(...args),check:(...args)=>check(...args)};
}
test('iframe requests require both window ownership and the correct task initiator', async () => {
  const {router,a,b,contents,filter,request,first}=setup();
  const root = {url:a+'/',webContentsId:1,webContents:contents,resourceType:'subFrame',initiatorOrigin:'app://elevenex',frame:{parent:contents.mainFrame}};
  assert.equal(filter(root).cancel,false);
  const api = {...root,url:a+'/api/read',resourceType:'xhr',initiatorOrigin:a};
  assert.equal(filter(api).cancel,false);
  for (const change of [{webContentsId:2},{initiatorOrigin:b},{initiatorOrigin:'https://evil.invalid'},{initiatorOrigin:undefined,frame:null},{resourceType:'mainFrame'},{url:'https://evil.invalid'}]) assert.equal(filter({...api,...change}).cancel,true);
  assert.equal(filter({...root,initiatorOrigin:b}).cancel,true);
  assert.equal((await request(new globalThis.Request('https://unknown.invalid'))).status,403);
  router.remove(first); assert.equal(filter(api).cancel,true); router.dispose();
});

test('HTML previews can only fetch from their own visible workspace lease', () => {
  const { router, a, b, first, filter } = setup();
  const origin = `https://elevenex-preview-${'a'.repeat(32)}.invalid`;
  const webview = new URL(codeWebviewEndpoint(first.authority).replace('{{uuid}}', 'a'.repeat(52))).origin;
  const otherWebview = webview.replace(first.authority, new URL(b).hostname);
  first.htmlPreview = {
    owns: url => url.origin === origin,
    current: () => first.active,
    allowsDocument: url => url.pathname.endsWith('.html'),
  };
  try {
    const doc = { url: origin + '/index.html', method: 'GET', webContentsId: 1, resourceType: 'subFrame', initiatorOrigin: webview };
    assert.equal(filter(doc).cancel, false);
    for (const change of [{ initiatorOrigin: otherWebview }, { initiatorOrigin: a }, { webContentsId: 2 }, { resourceType: 'mainFrame' }, { method: 'POST' }])
      assert.equal(filter({ ...doc, ...change }).cancel, true);
    const asset = { ...doc, url: origin + '/style.css', resourceType: 'stylesheet', initiatorOrigin: origin };
    assert.equal(filter(asset).cancel, false);
    assert.equal(filter({ ...asset, url: a + '/api/read' }).cancel, true);
    assert.equal(filter({ ...asset, url: 'http://127.0.0.1/' }).cancel, true);
    assert.equal(filter({ ...asset, url: 'https://example.invalid/' }).cancel, true);
    first.active = false;
    assert.equal(filter(doc).cancel, true);
    assert.equal(filter(asset).cancel, true);
  } finally { router.dispose(); }
});
test('frame navigation, permissions and handler cleanup stay confined to owned editors', () => {
  const {router,a,b,contents,permission,check}=setup();
  const stop=router.attach(contents);
  const navigate=(url,parent)=>{let blocked=false;contents.emit('will-frame-navigate',{isMainFrame:false,url,frame:{parent},preventDefault:()=>{blocked=true;}});return blocked;};
  assert.equal(navigate(a+'/',contents.mainFrame),false);
  assert.equal(navigate('https://evil.invalid',contents.mainFrame),true);
  assert.equal(navigate(b+'/',{url:a+'/'}),true);
  let allowed;
  permission({id:1,isFocused:()=>true},'clipboard-sanitized-write',v=>{allowed=v;},{requestingUrl:a+'/'}); assert.equal(allowed,true);
  permission({id:2,isFocused:()=>true},'clipboard-sanitized-write',v=>{allowed=v;},{requestingUrl:a+'/'}); assert.equal(allowed,false);
  assert.equal(check({id:1},'camera',a),false);
  assert.equal(check({id:1},'persistent-storage',a),true);
  stop(); assert.equal(contents.listenerCount('will-frame-navigate'),0); router.dispose();
});

test('HTML preview zoom keys bypass native menu zoom only in the focused owned preview', () => {
  const { router, a, contents, first } = setup();
  const calls = [];
  contents.isDestroyed = () => false;
  contents.setIgnoreMenuShortcuts = ignore => calls.push(ignore);
  const stop = router.attach(contents);
  const base = codeWebviewEndpoint(first.authority).replace('{{uuid}}', 'a'.repeat(52));
  const index = new URL('index.html', base);
  index.searchParams.set('extensionId', 'elevenex.task-workspace');
  index.searchParams.set('parentOrigin', a);
  const wrapper = { url: base + 'fake.html', parent: { url: index.href } };
  const key = (fields = {}) => contents.emit('before-input-event', {}, { type: 'keyDown', key: '=', control: true, ...fields });
  try {
    contents.focusedFrame = { url: a + '/' };
    key();
    assert.deepEqual(calls, []);
    contents.focusedFrame = wrapper;
    key();
    key({ type: 'keyUp' });
    contents.focusedFrame = { url: `https://elevenex-preview-${'a'.repeat(32)}.invalid/doc.html`, parent: wrapper };
    key({ key: '0' });
    key({ key: '0', alt: true });
    assert.deepEqual(calls, [true, false, true, false]);
    first.active = false;
    key();
    first.active = true;
    key({ key: '-', control: false, meta: true });
    contents.emit('blur');
    key();
  } finally { stop(); router.dispose(); }
  assert.deepEqual(calls, [true, false, true, false, true, false, true, false]);
  assert.equal(contents.listenerCount('before-input-event'), 0);
});

test('Markdown navigation and worker requests stay on the owning task’s preview origin', () => {
  const {router,a,b,contents,filter}=setup();
  const stop = router.attach(contents);
  const base = codeWebviewEndpoint(new URL(a).hostname).replace('{{uuid}}', 'a'.repeat(52));
  const origin = new URL(base).origin;
  const indexUrl = new URL('index.html', base);
  indexUrl.searchParams.set('extensionId', 'vscode.markdown-language-features');
  indexUrl.searchParams.set('parentOrigin', a);
  const index = indexUrl.href;
  const inner = `${base}fake.html?id=preview`;
  const editor = { url: a + '/', parent: contents.mainFrame };
  const preview = { url: index, parent: editor };
  const navigationAllowed = (url, parent) => {
    let allowed = true;
    contents.emit('will-frame-navigate', { isMainFrame: false, url, frame: { parent }, preventDefault: () => { allowed = false; } });
    return allowed;
  };
  try {
    assert.equal(navigationAllowed(index, editor), true);
    assert.equal(navigationAllowed(index, contents.mainFrame), false);
    assert.equal(navigationAllowed(inner, preview), true);
    assert.equal(navigationAllowed(inner, editor), false);
    assert.equal(navigationAllowed(a + '/', preview), false);
    const bootstrap = { url: index, webContentsId: 1, resourceType: 'subFrame', initiatorOrigin: a };
    assert.equal(filter(bootstrap).cancel, false);
    assert.equal(filter({ ...bootstrap, webContentsId: 2 }).cancel, true);
    assert.equal(filter({ ...bootstrap, initiatorOrigin: b }).cancel, true);
    assert.equal(filter({ ...bootstrap, url: index.replace('markdown-language-features', 'unrelated') }).cancel, true);
    assert.equal(filter({ ...bootstrap, url: inner, initiatorOrigin: origin }).cancel, false);
    assert.equal(filter({ ...bootstrap, url: a + '/api/read', initiatorOrigin: origin, resourceType: 'xhr' }).cancel, true);
    const renderer = { url: a + '/assets/extensions/markdown-language-features/media/pre.js', webContentsId: 1, method: 'GET', resourceType: 'script', initiatorOrigin: origin };
    assert.equal(filter(renderer).cancel, false);
    assert.equal(filter({ ...renderer, url: renderer.url.replace(a, b) }).cancel, true);
    assert.equal(filter({ ...renderer, url: a + '/assets/out/nls.messages.js' }).cancel, true);
    assert.equal(filter({ ...renderer, resourceType: 'subFrame' }).cancel, true);
    const local = { ...renderer, url: 'http://127.0.0.1:4300/', resourceType: 'image' };
    assert.equal(filter(local).cancel, true);
    assert.equal(filter({ ...local, initiatorOrigin: 'http://127.0.0.1:4300' }).cancel, false);
    const worker = { url: `${base}service-worker.js?v=6`, method: 'GET', resourceType: 'script', initiatorOrigin: origin };
    assert.equal(filter(worker).cancel, false);
    assert.equal(filter({ ...worker, webContentsId: 2 }).cancel, true);
    assert.equal(filter({ ...worker, initiatorOrigin: a }).cancel, true);
    assert.equal(filter({ ...worker, initiatorOrigin: undefined }).cancel, true);
    assert.equal(filter({ ...worker, url: base + 'arbitrary.js' }).cancel, true);
  } finally { stop(); router.dispose(); }
});
