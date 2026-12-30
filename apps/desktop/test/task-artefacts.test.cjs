const assert = require('node:assert/strict');
const { test } = require('node:test');
const { EventEmitter } = require('node:events');
const { ArtefactFrames } = require('../dist/artefacts/frames');
const { artefactDocument, artefactPage } = require('../dist/artefacts/validation');
const { CodeFrameRouter } = require('../dist/code/frame-router');

test('artefact frames have one revocable URL for the owning shell window', async () => {
  const frames = new ArtefactFrames();
  let current = true;
  const url = frames.show(1, '<script>alert(1)</script><h1>Results</h1>', 'app://elevenex', () => current);
  let request;
  const session = {
    protocol: { handle: (_scheme, handler) => { request = handler; }, unhandle: () => {} },
    webRequest: { onBeforeRequest: () => {} },
    setPermissionRequestHandler: () => {}, setPermissionCheckHandler: () => {}, setDevicePermissionHandler: () => {},
  };
  const router = new CodeFrameRouter(session, undefined, frames);
  const contents = Object.assign(new EventEmitter(), { id: 1 });
  const detach = router.attach(contents);
  const shell = { url: 'app://elevenex/' };
  const allows = (url, parent, previous) => {
    let allowed = true;
    contents.emit('will-frame-navigate', { url, isMainFrame: false, frame: { parent, url: previous }, preventDefault: () => { allowed = false; } });
    return allowed;
  };
  try {
    const load = { url, webContentsId: 1, method: 'GET', resourceType: 'subFrame', initiatorOrigin: 'app://elevenex' };
    assert.equal(router.allowsRequest(load), true);
    assert.equal(allows(url, shell), true);
    const inlineParent = { url, parent: shell };
    assert.equal(allows('about:srcdoc', inlineParent, 'about:blank'), true);
    assert.equal(allows('about:srcdoc', shell, 'about:blank'), false);
    assert.equal(allows('https://example.invalid/', inlineParent, 'about:srcdoc'), false);
    const inline = { url: 'about:srcdoc', parent: inlineParent };
    assert.equal(router.allowsRequest({ ...load, url: 'http://127.0.0.1/', frame: inline, initiatorOrigin: 'null', resourceType: 'script' }), false);
    assert.equal(allows(url, { url: 'https://editor.code.elevenex.invalid/', parent: shell }), false);
    assert.equal(allows('http://127.0.0.1/', shell, url), false);
    for (const change of [{ webContentsId: 2 }, { method: 'POST' }, { initiatorOrigin: 'null' }, { resourceType: 'mainFrame' }, { url: url + 'asset' }]) {
      assert.equal(router.allowsRequest({ ...load, ...change }), false);
    }
    assert.equal(router.allowsRequest({ ...load, url: 'http://127.0.0.1/', initiatorOrigin: 'null', frame: { url }, resourceType: 'image' }), false);
    const response = await request(new globalThis.Request(url));
    const csp = response.headers.get('content-security-policy');
    assert.match(csp, /connect-src 'self'/);
    assert.match(csp, /sandbox allow-scripts allow-same-origin$/);
    assert.doesNotMatch(csp, /unsafe-eval|allow-top-navigation|allow-popups/);
    assert.match(await response.text(), /<script>alert/);
    current = false;
    assert.equal(allows('about:srcdoc', inlineParent, 'about:blank'), false);
    assert.equal(router.allowsRequest({ ...load, url: 'http://127.0.0.1/', frame: inline, initiatorOrigin: 'null', resourceType: 'script' }), false);
    assert.equal(router.allowsRequest(load), false);
    assert.equal((await request(new globalThis.Request(url))).status, 403);
    frames.close(1);
  } finally {
    detach();
    router.dispose();
  }
});

const metadata = {
  taskId: 7, id: 'report', revision: 4, title: 'Report', format: 'text',
  publishedAt: '2026-11-29T20:00:00.000Z', bytes: 7, folder: ['Release'], sessionId: 2, parts: [], entry: true,
};
test('a document is checked before a window shows it', () => {
  const document = { artefact: metadata, content: 'Receipt' };
  assert.deepEqual(artefactDocument(document, metadata).payload, { kind: 'text', text: 'Receipt' });
  assert.throws(() => artefactDocument(document, { ...metadata, revision: 3 }));
  assert.throws(() => artefactDocument(document, { ...metadata, taskId: 8 }));
  assert.throws(() => artefactDocument({ ...document, content: 'Too long' }, metadata));
  assert.throws(() => artefactDocument({ ...document, artefact: { ...metadata, format: 'image' }, content: 'data:text/html;base64,SGk=' }, metadata));
  assert.deepEqual(artefactPage({ taskId: 7, items: [metadata], next: null }, 7).items, [metadata]);
  // Every document counts its own revisions, and what `next` says is only for the engine.
  const other = { ...metadata, id: 'chart' }, older = { ...metadata, revision: 3 };
  assert.equal(artefactPage({ taskId: 7, items: [metadata, other], next: 912 }, 7).next, 912);
  assert.deepEqual(artefactPage({ taskId: 7, items: [metadata, older], next: null }, 7, 'report').items, [metadata, older]);
  assert.throws(() => artefactPage({ taskId: 7, items: [metadata, older], next: null }, 7), 'a document is listed once');
  assert.throws(() => artefactPage({ taskId: 7, items: [metadata, metadata], next: null }, 7, 'report'));
  assert.throws(() => artefactPage({ taskId: 7, items: [metadata, other], next: null }, 7, 'report'));
  assert.throws(() => artefactPage({ taskId: 7, items: [metadata], next: 'all' }, 7));
  // The size is that of a page with everything it needs.
  const page = { artefact: { ...metadata, format: 'html', bytes: 7 + 5 }, content: 'Receipt', bundle: { entryPage: 'index.html', files: [{ path: 'a.css', base64: 'aGVsbG8=' }] } };
  assert.equal(artefactDocument(page, metadata).payload.bundle.files.length, 1);
  assert.throws(() => artefactDocument({ ...page, artefact: { ...page.artefact, bytes: 7 } }, metadata));
});
