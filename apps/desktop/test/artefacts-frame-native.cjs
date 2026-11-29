const assert = require('node:assert/strict');
const { app, BrowserWindow, protocol, session } = require('electron');
const { setTimeout: delay } = require('node:timers/promises');
const { mkdtempSync } = require('node:fs');
const { rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { ArtefactFrames } = require('../dist/artefacts/frames');
const { CodeFrameRouter } = require('../dist/code/frame-router');
const { contentSecurityPolicy } = require('../dist/security');

protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true } }]);
const profile = mkdtempSync(join(tmpdir(), 'elevenex-artefact-frame-'));
app.setPath('userData', profile);

async function test() {
  const live = session.fromPartition('artefact-native-test');
  const frames = new ArtefactFrames();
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
      <meta http-equiv="refresh" content="0; url=http://127.0.0.1:54321/">
      </head><body>
      <details><summary>Details</summary><h2 id="part" style="background-color: rgb(30, 40, 50)" onclick="window.agentScriptRan = true">Quarterly results</h2></details>
      <iframe src="app://elevenex/"></iframe><a id="outside" href="http://127.0.0.1:54321/">Outside</a>
      <a id="details-page" href="nested/detail.html#details">Open details</a>
      </body></html>`, 'app://elevenex', () => true, {
      entryPage: 'index.html',
      files: [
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
      preview.setAttribute('sandbox', 'allow-scripts');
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
    await until(() => contents.executeJavaScript(`window.messages.some(item => item.type === 'elevenex-artefact:ready' && item.origin === 'null')`));
    const frame = contents.mainFrame.frames[0];
    assert.equal(frame.url, url);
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
        authority: typeof window.elevenex, ran: !!window.agentScriptRan, embedded: !!document.querySelector('iframe') };
    })()`), { color: 'rgb(10, 20, 30)', background: 'rgb(30, 40, 50)', root: 'dark', authority: 'undefined', ran: false, embedded: false });
    await until(() => contents.executeJavaScript(`window.messages.some(item => item.type === 'elevenex-artefact:selection' && item.part === 'part' && item.quote === 'Quarterly results')`));
    assert.equal(frame.url, url);
    await frame.executeJavaScript(`document.getElementById('details-page').click()`);
    await until(() => contents.executeJavaScript(`window.messages.some(item => item.type === 'elevenex-artefact:ready' && item.page === 'nested/detail.html')`));
    const detail = contents.mainFrame.frames[0];
    await until(() => detail.executeJavaScript(`document.getElementById('plot')?.naturalWidth === 40`));
    await detail.executeJavaScript(`document.getElementById('back').click()`);
    await until(() => contents.executeJavaScript(`window.messages.filter(item => item.type === 'elevenex-artefact:ready' && item.page === 'index.html').length === 2`));
  } finally {
    frames.close(contents.id);
    stop();
    router.dispose();
    window.destroy();
  }
}

app.whenReady().then(test).then(async () => {
  console.log('Verified native artefact bundle navigation, local CSS and images, isolation, theme, zoom and selection');
  await rm(profile, { recursive: true, force: true }).catch(() => undefined);
  app.exit(0);
}, async error => {
  console.error(error);
  await rm(profile, { recursive: true, force: true }).catch(() => undefined);
  app.exit(1);
});
