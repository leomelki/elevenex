// Optional part of electron-smoke.cjs. Use the actual menu, workspace,
// backend and TLS server. Simulate consent only inside this disposable app.
const assert = require('node:assert/strict');
const { randomUUID, X509Certificate } = require('node:crypto');
const { URL } = require('node:url');
const { access, readFile, unlink, writeFile } = require('node:fs/promises');
const { dirname, join } = require('node:path');
const { createServer } = require('node:net');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { app, BrowserWindow, dialog, Menu } = require('electron');
const { certificate, handset, loopback, profile } = require('./phone-fixture.cjs');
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

async function until(check, description) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const result = await check();
    if (result) return result;
    if (Date.now() > deadline) throw new Error('Timed out waiting for ' + description);
    await delay(20);
  }
}

async function click(sheet, selector) {
  const point = await sheet.webContents.executeJavaScript(`(() => {
    const item = document.querySelector(${JSON.stringify(selector)});
    if (!item || item.matches(':disabled')) throw new Error('Missing or disabled phone setup control');
    item.scrollIntoView({block:'nearest'});
    const box = item.getBoundingClientRect();
    return { x: Math.floor(box.x + box.width / 2), y: Math.floor(box.y + box.height / 2) };
  })()`);
  for (const type of ['mouseDown', 'mouseUp']) sheet.webContents.sendInputEvent({ ...point, type, button: 'left', clickCount: 1 });
}

// A new document must never inherit a pending picker or save its result.
async function reloadDuringSetup(window, pair, pickers, certificatePath) {
  const next = once(app, 'browser-window-created', { signal: AbortSignal.timeout(10_000) });
  const opened = window.webContents.executeJavaScript("window.elevenex.openMachineWindow({kind:'local'})");
  const [, workspace] = await next;
  try {
    await Promise.all([opened, once(workspace.webContents, 'did-finish-load', { signal: AbortSignal.timeout(10_000) })]);
    await until(() => workspace.webContents.executeJavaScript('window.elevenex.backendClientState().then(value => !!value.scope)'),
      'a second workspace scope');
    await focus(workspace);
    pair.click();
    const sheet = await until(() => workspace.getChildWindows().find(child => child.isFocused()), 'the second setup sheet');
    await until(() => sheet.webContents.executeJavaScript("!!document.querySelector('#address')?.textContent"), 'the controls');
    await click(sheet, '#chain');
    const picker = await until(() => pickers.shift(), 'a picker on the second workspace');
    const closed = once(sheet, 'closed', { signal: AbortSignal.timeout(5000) });
    const loaded = once(workspace.webContents, 'did-finish-load', { signal: AbortSignal.timeout(10_000) });
    workspace.webContents.reload();
    await Promise.all([closed, loaded]);
    picker.resolve({ canceled: false, filePaths: [certificatePath] });
    assert.equal(workspace.getChildWindows().length, 0);
  } finally {
    workspace.destroy();
    await focus(window);
  }
}

/** Drive the actual sheet with native input. Only OS picker results and
 * message-box decisions are supplied by the isolated smoke process. */
async function firstUse(window, pair, revoke, setup, settings, prompt, pickers) {
  const show = async () => {
    const sheet = await until(() => window.getChildWindows().find(child => child.isVisible()), 'the phone setup sheet');
    const prefs = sheet.webContents.getLastWebPreferences();
    assert.ok(sheet.isModal() && prefs.sandbox && prefs.contextIsolation && prefs.webSecurity);
    assert.ok(!prefs.nodeIntegration && !prefs.preload && !prefs.devTools);
    assert.notEqual(sheet.webContents.session, window.webContents.session);
    const page = script => sheet.webContents.executeJavaScript(script);
    await until(() => sheet.isFocused() && page("!!document.querySelector('#address')?.textContent"), 'the setup controls');
    assert.ok(await page("!window.elevenex && typeof require === 'undefined' && !document.querySelector('input[type=file]')"));
    assert.match(await page('document.querySelector("h1").textContent'), /web browser/i);
    assert.match(await page('document.querySelector("#intro").textContent'), /Elevenex Connect in Machines/);
    return { sheet, page };
  };
  const close = async (sheet, action) => {
    const closed = once(sheet, 'closed', { signal: AbortSignal.timeout(5000) });
    await action();
    await closed;
    await until(() => window.isFocused(), 'workspace focus after closing setup');
    await delay(0);
  };
  const choose = async (sheet, id, file) => {
    await click(sheet, '#' + id);
    const picker = await until(() => pickers.shift(), 'the ' + id + ' picker');
    assert.equal(picker.owner, sheet);
    assert.ok(picker.options.title.includes(id === 'key' ? 'private key' : 'certificate chain'));
    assert.deepEqual(picker.options.properties, ['openFile', 'dontAddToRecent']);
    picker.resolve({ canceled: !file, filePaths: file ? [file] : [] });
    await until(() => sheet.webContents.executeJavaScript("!document.querySelector('#fields').disabled"), 'picker completion');
  };
  const absent = () => assert.rejects(access(settings), { code: 'ENOENT' });
  await absent();
  await reloadDuringSetup(window, pair, pickers, setup.address.certificate);
  await absent();
  pair.click();
  const first = await show();
  pair.click();
  assert.equal(window.getChildWindows().length, 1);
  assert.ok(await first.page("document.querySelector('#save').disabled && document.querySelector('#key').disabled"));
  await first.page("document.querySelector('#chain').click()");
  assert.equal(pickers.length, 0, 'untrusted DOM events cannot request native file access');
  await choose(first.sheet, 'chain');
  assert.ok(await first.page("document.querySelector('#key').disabled"));
  await close(first.sheet, () => first.sheet.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' }));
  await absent();
  pair.click();
  const pending = await show();
  await click(pending.sheet, '#chain');
  const late = await until(() => pickers.shift(), 'an outstanding picker');
  await close(pending.sheet, () => revoke.click());
  await absent();

  const wrong = join(setup.folder, 'other.pem');
  await writeFile(wrong, certificate().key, { mode: 0o600 });
  pair.click();
  const { sheet, page } = await show();
  late.resolve({ canceled: false, filePaths: [setup.address.certificate] });
  assert.ok(await page("document.querySelector('#key').disabled"));
  await choose(sheet, 'chain', setup.address.certificate);
  assert.equal(await page("document.querySelector('#host').value"), 'desk.example.test');
  await choose(sheet, 'key', wrong);
  assert.ok(await page("document.querySelector('#save').disabled && document.querySelector('#issue').textContent.includes('matching')"));
  await choose(sheet, 'key', setup.address.privateKey);
  assert.ok(await page("document.querySelector('#issue').hidden && !/BEGIN|key\\.pem|cert\\.pem/.test(document.body.innerText)"));
  await click(sheet, '#proxy + span');
  await until(() => page("document.querySelector('#proxy').checked"), 'loopback mode');
  await page("document.querySelector('#local-port').select()");
  await sheet.webContents.insertText('65536');
  assert.ok(await page("document.querySelector('#save').disabled"));
  await page("document.querySelector('#local-port').select()");
  await sheet.webContents.insertText(String(setup.settings.port));
  const origin = 'https://desk.example.test';
  assert.equal(await page("document.querySelector('#address').textContent"), origin);
  await absent();
  await close(sheet, () => click(sheet, '#save'));
  const saved = await prompt('Pair a web browser with My Mac');
  const value = await readFile(settings, 'utf8');
  assert.deepEqual(JSON.parse(value), { ...setup.address, origin, listen: loopback, port: setup.settings.port });
  assert.ok(saved.options.detail.includes(origin) && saved.options.detail.includes(loopback));
  const phone = handset({ settings: { ...setup.settings, origin } });
  const off = () => assert.rejects(phone.ask('/'), { code: 'ECONNREFUSED' });
  await off();
  saved.answer(0);
  await delay(0);
  await off();

  pair.click();
  const change = await prompt('Pair a web browser with My Mac');
  change.answer(change.options.buttons.indexOf('Change settings…'));
  const edit = await show();
  assert.equal(await edit.page("document.querySelector('#local-port').value"), String(setup.settings.port));
  assert.ok(await edit.page("document.querySelector('#proxy').checked && !document.querySelector('#save').disabled"));
  await close(edit.sheet, () => click(edit.sheet, '#cancel'));
  assert.equal(await readFile(settings, 'utf8'), value);
  await off();

  // An unrelated local listener must never cause a retry on another port.
  const blocker = createServer(socket => socket.destroy());
  blocker.listen(setup.settings.port, loopback);
  await once(blocker, 'listening');
  try {
    pair.click();
    (await prompt('Pair a web browser with My Mac')).answer(1);
    const warning = await prompt('Could not start web browser pairing.');
    assert.match(warning.options.detail, /port is in use.*Change settings/);
    warning.answer(0);
    assert.equal(await readFile(settings, 'utf8'), value);
  } finally { await new Promise(resolve => blocker.close(resolve)); }
  await off();

  pair.click();
  (await prompt('Pair a web browser with My Mac')).answer(1);
  const invitation = await prompt('Enter ');
  assert.ok(invitation.options.detail.includes(origin) && invitation.options.detail.includes('web browser'));
  assert.doesNotMatch(invitation.options.detail, /iOS|Android|Save and connect/);
  const joining = phone.pair(invitation.options.message.match(/\d{8}/)?.[0], 'Refused phone');
  const deny = await prompt('Allow “Refused phone”');
  assert.equal((await phone.ask('/phone/open', { json: {} })).status, 401);
  deny.answer(0);
  assert.equal((await joining).status, 401);
  const stopped = () => until(() => phone.ask('/').then(() => false, error => error.code === 'ECONNREFUSED'), 'listener shutdown');
  await stopped();
  pair.click();
  (await prompt('Pair a web browser with My Mac')).answer(1);
  const retry = await prompt('Enter ');
  const paired = phone.pair(retry.options.message.match(/\d{8}/)?.[0], 'Guided phone');
  const grant = await prompt('Allow “Guided phone”');
  assert.ok(grant.options.detail.includes(origin));
  grant.answer(1);
  assert.equal((await paired).status, 204);
  assert.equal((await phone.open()).name, 'My Mac');
  assert.equal((await phone.ask('/phone/logout', { json: {} })).status, 204);
  await stopped();
  await writeFile(settings, '{broken PRIVATE-EXAMPLE');
  pair.click();
  const repair = await show();
  assert.ok(await repair.page("!document.querySelector('#issue').hidden && !document.body.innerText.includes('PRIVATE-EXAMPLE')"));
  await close(repair.sheet, () => click(repair.sheet, '#cancel'));
  assert.equal(await readFile(settings, 'utf8'), '{broken PRIVATE-EXAMPLE');
  await off();
}

// Trust just this trial's leaf in one ephemeral Chromium session. The default
// desktop session, app:// and the machine's trust store are untouched.
async function browserRequests(setup, code, taskId, bundled) {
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
    // Let Angular complete its unauthenticated open before the test pairs.
    // Otherwise its delayed bootstrap can replace this probe's document lease.
    if (bundled) await until(() => page.executeJavaScript(
      '!!document.querySelector("ex-phone-pairing input[autocomplete=one-time-code]")'
    ), 'the bundled phone pairing form');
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
  const cleanup = [], setup = await profile({ after: job => cleanup.push(job) }, { names: ['desk.example.test'] });
  const settings = join(root, 'phone-host.json');
  const menu = Menu.getApplicationMenu().items.find(item => item.label === 'File').submenu.items;
  const pair = menu.find(item => item.label === 'Pair Web Browser…');
  const revoke = menu.find(item => item.label === 'Revoke Web Browser Access…');
  const original = dialog.showMessageBox, open = dialog.showOpenDialog, load = assets.phoneAssets;
  const phone = handset(setup);
  const prompts = [], pickers = [];
  let bundled = false, activePrompt = false;
  const prompt = async prefix => {
    const item = await until(() => prompts.shift(), prefix);
    assert.ok(item.options.message.startsWith(prefix), 'Expected phone dialog starting with ' + prefix);
    if (!prefix.startsWith('Open a machine')) {
      assert.equal(item.owner, window);
      assert.equal(item.options.cancelId, 0);
      if (prefix !== 'Enter ') assert.equal(item.options.defaultId, 0);
    }
    return item;
  };
  await assert.rejects(access(settings), { code: 'ENOENT' });
  try {
    assets.phoneAssets = async (directory, origin) => {
      assert.equal(directory, join(dirname(require.resolve('../package.json')), 'phone'));
      bundled = await access(join(directory, 'index.html')).then(() => true, () => false);
      return load(bundled ? directory : setup.assets, origin);
    };
    dialog.showOpenDialog = (owner, options) => new Promise(resolve => pickers.push({ owner, options, resolve }));
    dialog.showMessageBox = (...args) => new Promise(resolve => {
      assert.equal(activePrompt, false, 'native pairing prompts must not overlap');
      activePrompt = true;
      const options = args.at(-1);
      const cancel = () => answer(0);
      function answer(response) {
        options.signal?.removeEventListener('abort', cancel);
        activePrompt = false;
        resolve({ response });
      }
      options.signal?.addEventListener('abort', cancel, { once: true });
      prompts.push({ owner: args[0], options, answer });
    });
    await focus(review);
    pair.click();
    (await prompt('Open a machine in an Elevenex workspace')).answer(0);
    await assert.rejects(phone.ask('/'), { code: 'ECONNREFUSED' });
    await focus(window);
    await firstUse(window, pair, revoke, setup, settings, prompt, pickers);
    console.log('Guided setup passed: reload, picker cancellation, late response, PEM mismatch, private proxy, save without starting, change, port conflict, deny, pair and recovery.');

    // A manually managed origin still takes the short path. The Chromium
    // session only visits the literal loopback address in this configuration.
    await writeFile(settings, await readFile(setup.file));
    // Even with a valid saved HTTPS setup, opening Connect must remain passive.
    const page = script => window.webContents.executeJavaScript(script);
    await click(window, 'ex-machine-home .connect');
    await until(() => page('!!document.querySelector("#connect-title")'), 'Connect sign-in');
    assert.equal(await page('window.elevenex.machineState().then(state => state.connect.phase)'), 'signed-out');
    await assert.rejects(phone.ask('/'), { code: 'ECONNREFUSED' });
    assert.equal(prompts.length + pickers.length + window.getChildWindows().length, 0);
    window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
    await until(() => page('!document.querySelector("#connect-title")'), 'closing Connect');
    pair.click();
    const offer = await prompt('Pair a web browser with My Mac (This computer');
    assert.ok(offer.options.detail.includes(setup.address.origin) && offer.options.detail.includes('run commands'));
    offer.answer(1);
    const code = (await prompt('Enter ')).options.message.match(/\d{8}/)?.[0];
    assert.ok(typeof code === 'string' && code.length === 8);
    assert.equal((await phone.ask('/')).status, 200);
    assert.equal((await phone.ask('/phone/open', { json: {} })).status, 401);
    await Promise.all([browserRequests(setup, code, taskId, bundled), (async () => {
      const allow = await prompt('Allow “Disposable” to control My Mac (This computer');
      assert.ok(allow.options.detail.includes('run commands') && allow.options.detail.includes(setup.address.origin));
      assert.match(allow.options.detail, /web browser.*no Connect membership/s);
      allow.answer(1);
    })()]);
    revoke.click();
    const stop = await prompt('Revoke web browser access to My Mac (This computer');
    assert.ok(stop.options.detail.includes('Disposable'));
    assert.match(stop.options.detail, /Connect devices and sharing stay unchanged/);
    stop.answer(1);
    await until(() => window.webContents.executeJavaScript(`(async () => {
      const { scope } = await window.elevenex.backendClientState();
      const shells = await window.elevenex.taskTerminalList(scope.id, ${taskId});
      return shells.ok && !shells.value.terminals.length;
    })()`), 'revocation of phone terminals');
    await assert.rejects(phone.ask('/'), { code: 'ECONNREFUSED' });
    assert.equal(prompts.length + pickers.length, 0);
    console.log('The File menu paired and revoked a disposable loopback client. Shell: ' + (bundled ? 'bundled' : 'fixture') + '.');
  } finally {
    dialog.showMessageBox = original;
    dialog.showOpenDialog = open;
    assets.phoneAssets = load;
    await unlink(settings).catch(error => { if (error.code !== 'ENOENT') throw error; });
    for (const job of cleanup) await job();
  }
};
