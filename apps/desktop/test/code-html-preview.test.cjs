const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { HtmlPreview, externalLinkUrl } = require('../dist/code/html-preview');
const { PREVIEW_BRIDGE, PREVIEW_BRIDGE_PATH, declaredCharset, withPreviewBridge } = require('../dist/code/html-preview-bridge');
const { previewViewDocument, readPreviewViewEvent } = require('../dist/code/web/html-preview-view');

const authority = 'w-a.b.code.elevenex.invalid';

function preview(files) {
  const reads = [];
  const client = {
    execute: async (_window, _scope, key) => {
      const path = key.slice(key.indexOf('.invalid:') + '.invalid:'.length);
      reads.push(path);
      return path in files ? { ok: true, value: Buffer.from(files[path]) } : { ok: false, error: { status: 404 } };
    },
  };
  const html = new HtmlPreview(client, authority, 'app://elevenex');
  const scope = { windowId: 1, scopeId: 's', taskId: 1, generation: 'g', current: () => true };
  const open = async path => {
    const response = await html.open(path, scope, new globalThis.Request('https://x.invalid/', { method: 'POST' }), {});
    return response.ok ? new URL((await response.json()).url) : response;
  };
  const get = url => html.handle(new globalThis.Request(url), new URL(url));
  return { html, reads, open, get };
}

test('HTML documents load the bridge first and allow only that script', async () => {
  const page = '<!DOCTYPE html>\n<html><head><meta charset="windows-1252"><script>alert(1)</script></head><body><h1>Hi</h1></body></html>';
  const { open, get } = preview({ '/site/index.html': page, '/site/a.css': 'h1{}' });
  const url = await open('/site/index.html');
  const response = await get(url.href);
  const body = await response.text();
  assert.ok(body.startsWith(`<!DOCTYPE html><script src="${url.origin}${PREVIEW_BRIDGE_PATH}"></script>\n<html>`), body);
  assert.equal(response.headers.get('content-type'), 'text/html; charset=windows-1252');
  const policy = response.headers.get('content-security-policy');
  assert.match(policy, new RegExp(`script-src ${url.origin.replaceAll('.', '\\.')}/\\.elevenex/preview-bridge\\.js;`));
  assert.doesNotMatch(policy, /unsafe-inline|unsafe-eval|'self' 'unsafe|script-src 'self'/);
  assert.match(policy, /sandbox allow-scripts allow-same-origin(;|$)/);
  for (const directive of ["connect-src 'none'", "form-action 'none'", "frame-src 'none'", "object-src 'none'"]) assert.ok(policy.includes(directive), directive);

  const css = await get(new URL('a.css', url).href);
  assert.equal(await css.text(), 'h1{}');
});

test('the bridge is served from a path no task file can occupy', async () => {
  const { open, get, reads } = preview({ '/site/index.html': '<p>x</p>', '/.elevenex/preview-bridge.js': 'evil()' });
  const url = await open('/site/index.html');
  const bridge = await get(new URL(PREVIEW_BRIDGE_PATH, url).href);
  assert.equal(bridge.status, 200);
  assert.equal(bridge.headers.get('content-type'), 'text/javascript; charset=utf-8');
  assert.equal(await bridge.text(), PREVIEW_BRIDGE);
  assert.ok(!reads.includes(PREVIEW_BRIDGE_PATH));
  assert.equal((await get(new URL('/.elevenex/other.js', url).href)).status, 404);
  // Another origin, or a closed preview, cannot fetch it.
  assert.equal((await get(`https://elevenex-preview-${'b'.repeat(32)}.invalid${PREVIEW_BRIDGE_PATH}`)).status, 403);
});

test('linked HTML previews read only the files covered by their active grant', async t => {
  const { BackendClient } = require('../dist/backend-client/client');
  const { CodeProtocol } = require('../dist/code/protocol');
  const generation = 'a'.repeat(64), fingerprint = 'b'.repeat(64);
  const reads = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    reads.push({ operation: url.pathname, ...JSON.parse(options.body) });
    return globalThis.Response.json({ content: Buffer.from('<h1>Linked content</h1>').toString('base64'), revision: generation });
  });
  const client = new BackendClient(() => ({
    url: 'http://127.0.0.1:4001', version: 'c'.repeat(40), headers: {}, identity: 'test', environment: { kind: 'local' },
  }), () => {});
  client.attach(1);
  const scopeId = client.state(1).scope.id;
  const host = new CodeProtocol(client, 1, { taskId: 1, scopeId },
    { version: 1, taskId: 1, identity: generation, storageIdentity: generation, name: 'task', branch: 'branch' },
    '', '', () => false, () => {});
  const call = (operation, body) => host.handle(new globalThis.Request(`https://${host.authority}/api/${operation}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ generation, transportRevision: host.revision, ...body }),
  }));
  const get = url => host.htmlPreview.handle(new globalThis.Request(url), url);
  try {
    host.active = true;
    await call('ready', { dirty: 0 });
    const fileRoot = '/parent/site/Outside %20.HTML';
    const fileId = host.links.grant({ path: fileRoot, name: 'Outside %20.HTML', type: 1, fingerprint });
    assert.equal((await call('html-preview', { path: '/Outside %20.HTML', linkId: 'unknown' })).status, 404);
    assert.equal((await call('html-preview', { path: '/another.html', linkId: fileId })).status, 400);
    assert.deepEqual(reads, []);
    const file = new URL((await (await call('html-preview', { path: '/Outside %20.HTML', linkId: fileId })).json()).url);
    assert.equal(file.pathname, '/Outside%20%2520.HTML');
    assert.match(await (await get(file)).text(), /<h1>Linked content<\/h1>/);
    assert.equal(host.htmlPreview.allowsDocument(new URL('another.html', file)), false);
    assert.equal((await get(new URL('style.css', file))).status, 404);
    assert.deepEqual(reads, [{ operation: '/api/code-workspaces/1/link-read', identity: generation, root: fileRoot, fingerprint, path: '/' }]);

    const folderRoot = '/parent/site';
    const folderId = host.links.grant({ path: folderRoot, name: 'site', type: 2, fingerprint });
    const folder = new URL((await (await call('html-preview', { path: '/site/pages/index.html', linkId: folderId })).json()).url);
    assert.equal((await get(file)).status, 403);
    assert.equal((await get(folder)).status, 200);
    assert.equal((await get(new URL('../style.css', folder))).headers.get('content-type'), 'text/css');
    const next = new URL('next.htm', folder);
    assert.equal(host.htmlPreview.allowsDocument(next), true);
    assert.equal((await get(next)).status, 200);
    for (const path of ['/sitemap/other.html', '/other.html', '/site/.private/other.html', '/site/%2e%2e/other.html']) {
      const outside = new URL(path, folder);
      assert.equal(host.htmlPreview.allowsDocument(outside), false);
      assert.equal((await get(outside)).status, 404);
    }
    assert.deepEqual(reads.slice(1), ['/pages/index.html', '/style.css', '/pages/next.htm'].map(path => (
      { operation: '/api/code-workspaces/1/link-read', identity: generation, root: folderRoot, fingerprint, path }
    )));
    host.links.clear();
    assert.equal(host.htmlPreview.allowsDocument(folder), false);
    assert.equal((await get(folder)).status, 403);
    assert.equal((await call('html-preview', { path: '/site/pages/index.html', linkId: folderId })).status, 404);
  } finally { host.dispose(); client.dispose(); }
});

test('bridge injection preserves the doctype and byte order in supported encodings', () => {
  const origin = 'https://elevenex-preview-0.invalid';
  const inject = text => withPreviewBridge(Buffer.from(text, 'latin1'), origin).toString('latin1');
  const tag = `<script src="${origin}${PREVIEW_BRIDGE_PATH}"></script>`;
  assert.equal(inject('<p>no doctype</p>'), tag + '<p>no doctype</p>');
  assert.equal(inject('\xEF\xBB\xBF<!-- a -->\n<!doctype html><p>'), `\xEF\xBB\xBF<!-- a -->\n<!doctype html>${tag}<p>`);
  const utf16 = Buffer.from('\uFEFF<!doctype html><p>é</p>', 'utf16le');
  const encoded = Buffer.from(`\uFEFF<!doctype html>${tag}<p>é</p>`, 'utf16le');
  assert.deepEqual(withPreviewBridge(utf16, origin), encoded);
  assert.deepEqual(withPreviewBridge(utf16.swap16(), origin), encoded.swap16());
  assert.equal(declaredCharset(Buffer.from('<meta http-equiv="Content-Type" content="text/html; charset=Shift_JIS">')), 'shift_jis');
  assert.equal(declaredCharset(Buffer.from('\xEF\xBB\xBF<p>', 'latin1')), 'utf-8');
  assert.equal(declaredCharset(Buffer.from(`${' '.repeat(1100)}<meta charset="utf-8">`)), undefined);
});

test('only ordinary web links can leave a preview', () => {
  assert.equal(externalLinkUrl('https://example.com/a?b#c'), 'https://example.com/a?b#c');
  assert.equal(externalLinkUrl('http://localhost:3000/'), 'http://localhost:3000/');
  for (const value of ['javascript:alert(1)', 'file:///etc/passwd', 'https://user:pass@example.com/', `https://elevenex-preview-${'a'.repeat(32)}.invalid/x.html`, 'https://' + 'a'.repeat(2050), 42, undefined]) {
    assert.equal(externalLinkUrl(value), undefined, String(value));
  }
});

test('serialized preview scripts compile and view events are validated', () => {
  assert.doesNotThrow(() => new vm.Script(PREVIEW_BRIDGE));
  const document = previewViewDocument('nonce123');
  const script = /<script nonce="nonce123">([\s\S]*)<\/script>/.exec(document)?.[1];
  assert.ok(script);
  assert.doesNotThrow(() => new vm.Script(script));
  assert.match(document, /script-src 'nonce-nonce123'; style-src 'nonce-nonce123'/);
  assert.doesNotMatch(document, /unsafe-inline|unsafe-eval/);

  const origin = `https://elevenex-preview-${'a'.repeat(32)}.invalid`;
  assert.deepEqual(readPreviewViewEvent({ type: 'loaded', origin, path: '/a%20b.html', x: 0, y: 12.4 }), { type: 'loaded', origin, path: '/a%20b.html', x: 0, y: 12 });
  assert.deepEqual(readPreviewViewEvent({ type: 'open-external', url: 'https://example.com' }), { type: 'open-external', url: 'https://example.com' });
  for (const value of [null, 'ready', { type: 'loaded', origin: 'https://example.com', path: '/a', x: 0, y: 0 }, { type: 'loaded', origin, path: 'relative', x: 0, y: 0 }, { type: 'scroll', origin, path: '/a', x: -1, y: 0 }, { type: 'scroll', origin, path: '/a', x: Infinity, y: 0 }, { type: 'open-external', url: 'x'.repeat(2049) }, { type: 'run' }]) {
    assert.equal(readPreviewViewEvent(value), undefined, JSON.stringify(value));
  }
});

test('external preview links open only for a ready, active editor after validation', async () => {
  const { BackendClient } = require('../dist/backend-client/client');
  const { CodeProtocol } = require('../dist/code/protocol');
  const generation = 'a'.repeat(64), opened = [];
  let focused = true;
  const client = new BackendClient(() => null, () => {}); client.attach(1);
  const host = new CodeProtocol(client, 1, { taskId: 1, scopeId: 'a'.repeat(36) }, { version: 1, taskId: 1, identity: generation, storageIdentity: generation, name: 'task', branch: 'branch' }, '', '', () => false, () => {}, () => {}, 'app://elevenex', generation, () => {}, undefined, url => { if (focused) opened.push(url); return focused; });
  const call = (operation, body) => host.handle(new globalThis.Request(`https://${host.authority}/api/${operation}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ generation, transportRevision: 0, ...body }) }));
  const open = async (url, extra) => (await (await call('html-preview-open-external', { url, ...extra })).json()).accepted;
  try {
    assert.equal(await open('https://example.com/'), false, 'inactive editor');
    host.active = true;
    assert.equal(await open('https://example.com/'), false, 'workbench not ready');
    await call('ready', { dirty: 0 });
    assert.equal(await open('javascript:alert(1)'), false);
    assert.equal(await open(`https://elevenex-preview-${'a'.repeat(32)}.invalid/`), false);
    assert.equal((await call('html-preview-open-external', { url: 'https://example.com/', generation: 'old' })).status, 409);
    focused = false;
    assert.equal(await open('https://example.com/'), false, 'unfocused window');
    focused = true;
    assert.equal(await open('https://example.com/a'), true);
    assert.deepEqual(opened, ['https://example.com/a']);
  } finally { host.dispose(); client.dispose(); }
});
