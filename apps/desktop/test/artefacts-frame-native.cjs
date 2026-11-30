const assert = require('node:assert/strict');
const { app, BrowserWindow, protocol, session } = require('electron');
const { setTimeout: delay } = require('node:timers/promises');
const { mkdtempSync } = require('node:fs');
const { rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { PublicArtefactResources } = require('../dist/artefacts/public-resource');
const { ArtefactFrames } = require('../dist/artefacts/frames');
const { CodeFrameRouter } = require('../dist/code/frame-router');
const { contentSecurityPolicy } = require('../dist/security');

protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true } }]);
const profile = mkdtempSync(join(tmpdir(), 'elevenex-artefact-frame-'));
app.setPath('userData', profile);

async function test() {
  const live = session.fromPartition('artefact-native-test');
  const frames = new ArtefactFrames();
  const read = PublicArtefactResources.prototype.read;
  PublicArtefactResources.prototype.read = function(request, url) {
    if (url.href === 'https://example.com/artefact-script.js') {
      return new globalThis.Response('window.publicScriptRan = true;', { headers: { 'Content-Type': 'text/javascript' } });
    }
    if (url.href === 'https://example.com/artefact-document.html') {
      return new globalThis.Response('<h1>Remote document</h1>', { headers: { 'Content-Type': 'text/html' } });
    }
    return read.call(this, request, url);
  };
  const router = new CodeFrameRouter(live, undefined, frames);
  const window = new BrowserWindow({
    show: false, webPreferences: { session: live, sandbox: true, nodeIntegration: false, contextIsolation: true, webSecurity: true },
  });
  const contents = window.webContents;
  const stop = router.attach(contents);
  live.protocol.handle('app', () => new globalThis.Response('<!doctype html><title>Artefact integration</title>', {
    headers: { 'Content-Type': 'text/html', 'Content-Security-Policy': contentSecurityPolicy() },
  }));
  try {
    const url = frames.show(contents.id, `
      <!doctype html><html><head>
      <link rel="stylesheet" href="style.css">
      <script>window.agentScriptRan = true;</script>
      <script type="module" src="interactive.mjs"></script>
      <script src="https://example.com/artefact-script.js"></script>
      <script src="https://127.0.0.1/private.js"></script>

      </head><body>
      <details><summary>Details</summary><h2 id="part" style="background-color: rgb(30, 40, 50)" onclick="window.agentScriptRan = true">Quarterly results</h2></details>
      <iframe id="outside-frame" src="http://127.0.0.1:54321/"></iframe>
      <iframe id="inline" title="Inline proof"></iframe>
      <iframe id="bundled" title="Bundled page" src="nested/detail.html"></iframe>
      <iframe id="notes" title="Bundled notes" src="notes.txt"></iframe>
      <iframe id="public" title="Public document" src="https://example.com/artefact-document.html"></iframe>
      <script>
        document.getElementById('inline').srcdoc =
          '<h2>Inline result</h2><script>window.inlineScriptRan = true;</' + 'script>';
      </script>
      <a id="outside" href="http://127.0.0.1:54321/">Outside</a>
      <a id="details-page" href="nested/detail.html#details">Open details</a>
      </body></html>`, 'app://elevenex', () => true, {
      entryPage: 'index.html',
      files: [
        { path: 'interactive.mjs', base64: Buffer.from("document.body.dataset.result = await (await fetch('./data.json')).text();").toString('base64') },
        { path: 'notes.txt', base64: Buffer.from('Saved notes').toString('base64') },
        { path: 'data.json', base64: Buffer.from('"module and fetch"').toString('base64') },
        { path: 'style.css', base64: Buffer.from('#part { color: rgb(10, 20, 30); }').toString('base64') },
        { path: 'nested/detail.html', base64: Buffer.from('<h1 id="details">Details page</h1><img id="plot" src="../plot.svg"><a id="back" href="../index.html">Back</a>').toString('base64') },
        { path: 'plot.svg', base64: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30"><rect width="40" height="30" fill="blue"/></svg>').toString('base64') },
      ],
    });
    await contents.loadURL('app://elevenex/');
    await contents.executeJavaScript(`
      window.messages = [];
      window.addEventListener('message', event => window.messages.push({ origin: event.origin, type: event.data.type, part: event.data.part, quote: event.data.quote, page: event.data.page }));
      const preview = document.createElement('iframe');
      preview.setAttribute('sandbox', 'allow-scripts allow-same-origin');
      preview.src = ${JSON.stringify(url)};
      document.body.append(preview);
    `);
    const until = async fn => {
      for (let attempt = 0; attempt < 100; attempt++) {
        const value = await fn();
        if (value) return value;
        await delay(30);
      }
      throw new Error('Timed out waiting for the isolated artefact.');
    };
    await until(() => contents.executeJavaScript(`window.messages.some(item => item.type === 'elevenex-artefact:ready' && item.origin === ${JSON.stringify(new URL(url).origin)})`));
    const frame = contents.mainFrame.frames[0];
    assert.equal(frame.url, url);
    await until(() => frame.executeJavaScript(`window.publicScriptRan === true`));
    const remote = await until(() => frame.frames.find(child => child.url === 'https://example.com/artefact-document.html'));
    await until(() => remote.executeJavaScript(`document.querySelector('h1')?.textContent === 'Remote document'`));
    await until(() => frame.executeJavaScript(`document.body.dataset.result === '"module and fetch"'`));
    await until(() => frame.executeJavaScript(`document.getElementById('notes').contentDocument?.body?.textContent.trim() === 'Saved notes'`));
    await until(() => frame.executeJavaScript(`document.getElementById('inline').contentWindow.inlineScriptRan === true`));
    await until(() => frame.executeJavaScript(`document.getElementById('bundled').contentDocument?.getElementById('details') !== null &&
      document.getElementById('bundled').contentDocument?.getElementById('details') !== undefined`));
    assert.equal(await frame.executeJavaScript(`(() => {
      try { return !!parent.document; } catch { return false; }
    })()`), false);
    await until(() => frame.executeJavaScript(`getComputedStyle(document.getElementById('part')).color === 'rgb(10, 20, 30)'`));
    await contents.executeJavaScript(`document.querySelector('iframe').contentWindow.postMessage({ type: 'elevenex-artefact:display', theme: 'dark', part: 'part', zoom: 1.25 }, '*')`);
    await until(() => frame.executeJavaScript(`document.body.style.zoom === '1.25' && document.querySelector('details').open`));
    assert.deepEqual(await frame.executeJavaScript(`(() => {
      const heading = document.getElementById('part');
      heading.click();
      document.getElementById('outside').click();
      const selection = document.getSelection();
      const range = document.createRange();
      range.selectNodeContents(heading);
      selection.addRange(range);
      const style = getComputedStyle(heading);
      return { color: style.color, background: style.backgroundColor, root: document.documentElement.dataset.theme,
        authority: typeof window.elevenex, ran: !!window.agentScriptRan };
    })()`), { color: 'rgb(10, 20, 30)', background: 'rgb(30, 40, 50)', root: 'dark', authority: 'undefined', ran: true });
    assert.equal(await frame.executeJavaScript(`document.getElementById('outside-frame').contentDocument`), null);
    await until(() => contents.executeJavaScript(`window.messages.some(item => item.type === 'elevenex-artefact:selection' && item.part === 'part' && item.quote === 'Quarterly results')`));
    assert.equal(frame.url, url);
    await frame.executeJavaScript(`document.getElementById('details-page').click()`);
    await until(() => contents.executeJavaScript(`window.messages.some(item => item.type === 'elevenex-artefact:ready' && item.page === 'nested/detail.html')`));
    const detail = contents.mainFrame.frames[0];
    await until(() => detail.executeJavaScript(`document.getElementById('plot')?.naturalWidth === 40`));
    await detail.executeJavaScript(`document.getElementById('back').click()`);
    await until(() => contents.executeJavaScript(`window.messages.filter(item => item.type === 'elevenex-artefact:ready' && item.page === 'index.html').length === 2`));
  } finally {
    PublicArtefactResources.prototype.read = read;
    frames.close(contents.id);
    stop();
    router.dispose();
    window.destroy();
  }
}

app.whenReady().then(test).then(async () => {
  console.log('Verified native artefact scripts, modules, fetch, public resources, nested frames and shell isolation');
  await rm(profile, { recursive: true, force: true }).catch(() => undefined);
  app.exit(0);
}, async error => {
  console.error(error);
  await rm(profile, { recursive: true, force: true }).catch(() => undefined);
  app.exit(1);
});
