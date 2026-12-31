// Optional part of electron-smoke.cjs. Use the actual menu, workspace,
// backend and TLS server. Simulate consent only inside this disposable app.
const assert = require('node:assert/strict');
const { randomUUID, X509Certificate } = require('node:crypto');
const { URL } = require('node:url');
const { constants } = require('node:fs');
const { access, copyFile, unlink } = require('node:fs/promises');
const { dirname, join } = require('node:path');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { app, BrowserWindow, dialog, Menu } = require('electron');
const { handset, profile } = require('./phone-fixture.cjs');
const assets = require('../dist/phone/assets');

async function focus(window) {
  window.show();
  if (!window.isFocused()) {
    const focused = once(window, 'focus', { signal: AbortSignal.timeout(5000) });
    window.focus();
    await focused;
  }
  assert.equal(BrowserWindow.getFocusedWindow(), window);
}

// Trust just this trial's leaf in one ephemeral Chromium session. The default
// desktop session, app:// and the machine's trust store are untouched.
async function browserRequests(setup, code, taskId) {
  const { origin, cert } = setup.settings;
  const leaf = new X509Certificate(cert);
  const browser = new BrowserWindow({ show: false, webPreferences: {
    partition: 'phone-test-' + randomUUID(), sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true,
  } });
  const page = browser.webContents, session = page.session;
  session.setCertificateVerifyProc((request, done) => {
    const pinned = request.hostname === '127.0.0.1' && new X509Certificate(request.certificate.data).raw.equals(leaf.raw);
    done(pinned ? 0 : -2);
  });
  const allowed = new Set([origin, origin.replace('https:', 'wss:')]);
  session.webRequest.onBeforeRequest((request, done) => done({ cancel: !allowed.has(new URL(request.url).origin) }));
  try {
    await browser.loadURL(origin);
    // Keep the synthetic code out of source, exceptions and diagnostics.
    await page.executeJavaScript(`{
      const field = document.createElement('input');
      field.id = 'trial-invitation';
      field.autocomplete = 'off';
      document.body.append(field);
      field.focus();
    }`);
    await page.insertText(code);
    const result = await page.executeJavaScript(`(async () => {
      const request = async (path, body) => fetch(path, {
        method: body ? 'POST' : 'GET', body: JSON.stringify(body), credentials: 'same-origin',
        cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
        headers: { 'X-Elevenex-Phone': '1', ...(body && { 'Content-Type': 'application/json' }) },
      });
      const field = document.getElementById('trial-invitation');
      const paired = request('/phone/pair', { code: field.value, name: 'Disposable' });
      field.remove();
      const pair = await paired;
      const open = await request('/phone/open', {});
      if (!open.ok) return { pair: pair.status, open: open.status };
      const { name, scope } = await open.json();
      const prefix = '/phone/' + scope.id + '/api/desktop-workspace/tasks/' + ${taskId};
      const task = await request(prefix);
      const preview = await request(prefix + '/commit-preview', { includeUnstaged: true, excluded: [], includedSecrets: [] });
      const shell = await (await request(prefix + '/terminals', {})).json();
      const viewer = await new Promise(resolve => {
        const path = prefix + '/terminals/' + shell.id + '/view?after=0&generation=' + shell.generation;
        const socket = new WebSocket('wss://' + location.host + path);
        const timer = setTimeout(() => { resolve(false); socket.close(); }, 10000);
        socket.binaryType = 'arraybuffer';
        socket.onmessage = ({ data }) => {
          const length = new DataView(data).getUint32(0, true);
          const frame = JSON.parse(new TextDecoder().decode(new Uint8Array(data, 4, length)));
          if (frame.type !== 'row') return;
          resolve(frame.row.id === shell.id && frame.row.taskId === ${taskId} && !('owner' in frame.row));
          socket.close();
        };
        socket.onclose = () => { clearTimeout(timer); resolve(false); };
      });
      return { pair: pair.status, open: open.status, name, task: (await task.json()).id,
        invisible: !document.cookie && !pair.headers.has('set-cookie'), preview: preview.status,
        secure: isSecureContext && !window.elevenex && typeof require === 'undefined', viewer };
    })()`);
    assert.deepEqual(result, { pair: 204, open: 200, name: 'My Mac', task: taskId, invisible: true, preview: 200, secure: true, viewer: true });
  } finally {
    session.setCertificateVerifyProc(null);
    session.webRequest.onBeforeRequest(null);
    browser.destroy();
  }
}

module.exports = async function checkPhoneMenu(root, window, review, taskId) {
  assert.equal(app.getPath('userData'), root);
  assert.equal(process.env.ELEVENEX_TASK_APP_RUNTIME_DIR, root);
  const cleanup = [], setup = await profile({ after: job => cleanup.push(job) });
  const settings = join(root, 'phone-host.json');
  const menu = Menu.getApplicationMenu().items.find(item => item.label === 'File').submenu.items;
  const pair = menu.find(item => item.label === 'Pair Phone…');
  const revoke = menu.find(item => item.label === 'Stop Phone Access and Revoke…');
  const original = dialog.showMessageBox, load = assets.phoneAssets;
  let received, failed;
  let installed = false, bundled = false;
  const next = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Phone prompt did not open')), 10_000);
    received = value => { clearTimeout(timer); resolve(value); };
    failed = error => { clearTimeout(timer); reject(error); };
  });
  const phone = handset(setup);
  const seen = [];
  try {
    await copyFile(setup.file, settings, constants.COPYFILE_EXCL);
    installed = true;
    assets.phoneAssets = async (directory, origin) => {
      assert.equal(directory, join(dirname(require.resolve('../package.json')), 'phone'));
      bundled = await access(join(directory, 'index.html')).then(() => true, () => false);
      return load(bundled ? directory : setup.assets, origin);
    };
    dialog.showMessageBox = async (...args) => {
      const options = args.at(-1), message = options.message;
      if (message.startsWith('Open a machine in an Elevenex workspace')) {
        seen.push('restricted');
        return { response: 0 };
      }
      if (message.startsWith('Pair a phone with My Mac (This computer')) {
        assert.ok(options.detail.includes(setup.address.origin) && options.detail.includes('run commands'));
        assert.equal(options.defaultId, 0);
        seen.push('offer');
        return { response: 1 };
      }
      if (message.startsWith('Enter ') && options.signal) {
        seen.push('code');
        received(message.match(/\d{8}/)?.[0]);
        await once(options.signal, 'abort');
        return { response: 0 };
      }
      if (message.startsWith('Allow “Disposable” to control My Mac (This computer')) {
        assert.equal(args[0], window);
        assert.equal(options.defaultId, 0);
        assert.equal(options.cancelId, 0);
        assert.ok(options.detail.includes('run commands') && options.detail.includes(setup.address.origin));
        seen.push('confirmed');
        return { response: 1 };
      }
      if (message.startsWith('Stop phone access to My Mac (This computer')) {
        assert.ok(options.detail.includes('Disposable'));
        assert.equal(options.defaultId, 0);
        seen.push('revoked');
        return { response: 1 };
      }
      failed(new Error('Unexpected native phone prompt'));
      return { response: 0 };
    };
    await focus(review);
    pair.click();
    assert.deepEqual(seen, ['restricted']);
    await assert.rejects(phone.ask('/'), { code: 'ECONNREFUSED' });
    await focus(window);
    pair.click();
    const code = await next;
    assert.ok(typeof code === 'string' && code.length === 8);
    assert.equal((await phone.ask('/')).status, 200);
    assert.equal((await phone.ask('/phone/open', { json: {} })).status, 401);
    await browserRequests(setup, code, taskId);
    revoke.click();
    const until = Date.now() + 10_000;
    while (!await window.webContents.executeJavaScript(`(async () => {
      const { scope } = await window.elevenex.backendClientState();
      const shells = await window.elevenex.taskTerminalList(scope.id, ${taskId});
      return shells.ok && !shells.value.terminals.length;
    })()`)) {
      if (Date.now() > until) throw new Error('Revocation left phone terminals running');
      await delay(25);
    }
    await assert.rejects(phone.ask('/'), { code: 'ECONNREFUSED' });
    assert.deepEqual(seen, ['restricted', 'offer', 'code', 'confirmed', 'revoked']);
    console.log('The File menu paired and revoked a disposable loopback client. Shell: ' + (bundled ? 'bundled' : 'fixture') + '.');
  } finally {
    dialog.showMessageBox = original;
    assets.phoneAssets = load;
    if (installed) await unlink(settings);
    for (const job of cleanup) await job();
  }
};
