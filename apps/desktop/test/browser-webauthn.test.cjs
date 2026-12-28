const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { setImmediate } = require('node:timers');
const { webAuthnRequest, webAuthnOptions } = require('../dist/browser/webauthn-validation');
const { RemoteWebAuthn } = require('../dist/browser/remote-webauthn');
const pending = () => ({ id: randomUUID(), origin: 'https://login.example.test', operation: 'get' });
const options = request => ({ ...request, optionsJson: JSON.stringify({ challenge: 'AQ', rpId: 'example.test', extensions: { remoteDesktopClientOverride: { origin: request.origin, sameOriginWithAncestors: true } } }) });
const tick = () => new Promise(resolve => setImmediate(resolve));

test('authentication delegation is bounded, origin-confined and strips the remote override', () => {
  const request = pending();
  assert.equal(JSON.parse(webAuthnOptions(options(request), request).optionsJson).extensions.remoteDesktopClientOverride, undefined);
  for (const origin of ['http://example.test', 'https://example.test/path', 'https://alice:password@example.test', 'file:///tmp/site', 'https://example.test#fragment']) assert.throws(() => webAuthnRequest({ ...request, origin }));
  for (const value of [
    { ...options(request), id: randomUUID() }, { ...options(request), operation: 'create' }, { ...options(request), origin: 'https://other.test' },
    { ...options(request), optionsJson: ' '.repeat(65537) },
    { ...request, optionsJson: JSON.stringify({ extensions: { remoteDesktopClientOverride: { origin: request.origin, sameOriginWithAncestors: false } } }) },
    { ...request, optionsJson: JSON.stringify({ extensions: { remoteDesktopClientOverride: { origin: request.origin, sameOriginWithAncestors: true }, remoteClientDataJSON: '{}' } }) },
  ]) assert.throws(() => webAuthnOptions(value, request));
});

test('repeated snapshots prompt once and an uncertain completion is never replayed', async () => {
  const request = pending(), sent = [];
  let prompts = 0;
  const parent = {};
  const relay = new RemoteWebAuthn({ run: async () => { prompts++; return { responseJson: '{}' }; } }, () => parent, async body => {
    sent.push(body); if (body.result) throw new Error('Interrupted response'); return options(request);
  });
  relay.sync(request); relay.sync(request); await tick(); relay.sync(request); await tick();
  assert.equal(prompts, 1);
  // One completion only: never send another result after an unknown outcome.
  assert.equal(sent.filter(item => item.result).length, 1);
});

test('cancellation during option retrieval cannot open native authentication', async () => {
  const request = pending(); let resolve, prompts = 0, writes = 0;
  const parent = {};
  const relay = new RemoteWebAuthn({ run: async () => { prompts++; } }, () => parent, body => {
    if (body.result) writes++;
    return new Promise(done => { resolve = done; });
  });
  relay.sync(request); relay.sync(); resolve(options(request)); await tick();
  assert.equal(prompts, 0); assert.equal(writes, 0);
});

test('viewer loss aborts native UI and suppresses a late credential response', async () => {
  const request = pending(); let finish, signal, current = true, writes = 0;
  const parent = {};
  const relay = new RemoteWebAuthn({ run: (_parent, _options, inputSignal) => { signal = inputSignal; return new Promise(resolve => { finish = resolve; }); } }, () => current ? parent : undefined, async body => { if (body.result) writes++; return options(request); });
  relay.sync(request); await tick(); current = false; relay.sync(request);
  assert.equal(signal.aborted, true);
  finish({ responseJson: '{}' }); await tick();
  assert.equal(writes, 0);
});

const prompt = require('../dist/browser/webauthn-prompt-view');
const promptDocumentModule = require('../dist/browser/webauthn-prompt-document');

test('the sheet names the exact origin, keeps lookalike hosts in punycode and offers retry on failure', () => {
  const signIn = prompt.confirmView({ id: 'a', origin: 'https://login.example.test:8443', operation: 'get' }, 'touchID');
  assert.equal(signIn.title, 'Sign in to login.example.test:8443');
  assert.equal(signIn.origin, 'https://login.example.test:8443');
  assert.deepEqual(signIn.primary, { label: 'Continue', choice: 'continue' });
  assert.equal(prompt.confirmView({ id: 'a', origin: 'https://аpple.com', operation: 'create', optionsJson: '{}' }, 'other').title, 'Create a passkey for xn--pple-43d.com');
  assert.equal(prompt.waitingView(signIn, 'win32').title, 'Follow your device’s prompt');
  assert.equal(prompt.waitingView(signIn, 'other').primary, null);
  const timedOut = prompt.failedView(signIn, 'NotAllowedError');
  assert.deepEqual(timedOut.primary, { label: 'Try again', choice: 'retry' });
  assert.match(timedOut.note, /PIN/);
  assert.equal(prompt.failedView(signIn, 'SecurityError').note, '');
  const accounts = prompt.accountsView(signIn, [{ displayName: 'Léo', name: 'leo@example.test' }, { name: 'admin' }, {}]);
  assert.deepEqual(accounts.accounts.map(account => [account.name, account.detail, account.initial]), [['Léo', 'leo@example.test', 'L'], ['admin', '', 'A'], ['Account', '', 'A']]);
  assert.equal(prompt.accountsView(signIn, [{ displayName: 'x'.repeat(500) }]).accounts[0].name.length, 120);
});

test('consent names the viewer methods before starting and respects required attachment', () => {
  const request = pending();
  assert.match(prompt.confirmView(request, 'win32').detail, /Windows Hello.*phone/);
  assert.match(prompt.confirmView(request, 'touchID').detail, /Touch ID/);
  assert.match(prompt.confirmView(request, 'mac').detail, /Touch ID and phone sign-in are unavailable/);
  assert.equal(prompt.confirmView(request, 'other').primary.label, 'Use security key');
  const create = attachment => ({ ...request, operation: 'create', optionsJson: JSON.stringify({ authenticatorSelection: { authenticatorAttachment: attachment } }) });
  for (const view of [prompt.confirmView, prompt.waitingView]) {
    const local = create('platform'), roaming = create('cross-platform');
    assert.doesNotMatch(view(local, 'win32', prompt.attachmentFor(local)).detail, /phone/);
    assert.doesNotMatch(view(roaming, 'touchID', prompt.attachmentFor(roaming)).detail, /Touch ID/);
    assert.doesNotMatch(view(roaming, 'win32', prompt.attachmentFor(roaming)).detail, /Hello/);
  }
  for (const platform of ['mac', 'other']) {
    const local = create('platform');
    assert.equal(prompt.confirmView(local, platform, prompt.attachmentFor(local)).primary, null);
  }
});

test('sheet choices are allow-listed and accounts are bounded by the rendered list', () => {
  assert.equal(prompt.promptChoice('continue'), 'continue');
  assert.equal(prompt.promptChoice('retry'), 'retry');
  assert.equal(prompt.promptChoice('account:1', 2), 'account:1');
  for (const value of ['account:2', 'account:-1', 'account:1e3', 'Continue', undefined, 7, { choice: 'continue' }]) assert.equal(prompt.promptChoice(value, 2), 'cancel');
});

test('the sheet document is fixed, script-free and nonce-styled', () => {
  const tokens = ':root, [data-theme="light"] {\n  --surface-raised: #ffffff;\n}\n[data-theme="dark"] {\n  --surface-raised: #171d25;\n}';
  const { html, policy } = promptDocumentModule.promptDocument({ tokens, font: 'AAAA' }, 'n0nce');
  assert.match(policy, /script-src 'none'/);
  assert.match(policy, /style-src 'nonce-n0nce'/);
  assert.match(policy, /font-src data:/);
  assert.doesNotMatch(policy, /unsafe|\*/);
  assert.doesNotMatch(html, /<script|\son[a-z]+=/i);
  assert.match(html, /<style nonce="n0nce">/);
  assert.match(html, /data:font\/woff2;base64,AAAA/);
  assert.equal(promptDocumentModule.promptDocument({ tokens }, 'n').html.includes('@font-face'), false);
  assert.equal(promptDocumentModule.promptBackground(tokens, false), '#ffffff');
  assert.equal(promptDocumentModule.promptBackground(tokens, true), '#171d25');
  // Views travel as JSON data into a fixed program, never as markup or code.
  const hostile = { ...prompt.accountsView({ id: 'a', origin: 'https://login.example.test', operation: 'get' }, [{ displayName: '</script><img src=x onerror=alert(1)>"); alert(1); ("' }]) };
  const program = promptDocumentModule.renderProgram(hostile);
  assert.deepEqual(JSON.parse(program.slice('window.elevenexPrompt.render('.length, -1)), JSON.parse(JSON.stringify(hostile)));
  new Function(promptDocumentModule.controllerProgram());
});

const { PlatformAvailability } = require('../dist/browser/webauthn-platform');

test('client platform detection coalesces in-flight probes and recovers after a timeout', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const availability = new PlatformAvailability();
  let calls = 0;
  const parent = { isDestroyed: () => false, webContents: {
    executeJavaScript: () => ++calls === 1 ? new Promise(() => {}) : Promise.resolve(true),
  } };
  const first = availability.check(parent);
  assert.equal(first, availability.check(parent));
  assert.equal(calls, 1);
  context.mock.timers.tick(2000);
  assert.equal(await first, false);
  assert.equal(await availability.check(parent), true);
  assert.equal(await availability.check({ isDestroyed: () => true }), false);
  assert.equal(calls, 2);
});

test('the viewer keeps phone, roaming and device transports and the site’s verification policy', () => {
  const request = pending();
  const raw = JSON.parse(options(request).optionsJson);
  raw.hints = ['hybrid', 'client-device', 'security-key'];
  raw.allowCredentials = [{ id: 'AQ', type: 'public-key', transports: ['hybrid', 'ble', 'internal', 'usb', 'nfc'] }];
  raw.userVerification = 'required';
  const forwarded = webAuthnOptions({ ...request, optionsJson: JSON.stringify(raw) }, request);
  assert.deepEqual(JSON.parse(forwarded.optionsJson), { ...raw, extensions: {} });
  assert.match(prompt.waitingView(request, 'win32').note, /Bluetooth/);
  assert.match(prompt.waitingView(request, 'touchID').detail, /Touch ID/);
  assert.equal(prompt.failedView(request, 'NotAllowedError', 'win32').note, '');
});

test('local account selection needs a live foreground owner and cancels on navigation or disposal', async () => {
  const { EventEmitter } = require('node:events');
  const { listenForAccounts } = require('../dist/browser/local-webauthn');
  const session = new EventEmitter(), frame = { origin: 'https://login.example.test' };
  const accounts = [{ credentialId: 'private-id', name: 'Alice' }];
  const event = 'select-webauthn-account';
  let focused = false, current = true, changed, complete, signal, prompts = 0;
  const stop = listenForAccounts(session, {
    selectAccount: (_window, request, choices, abort) => {
      prompts++;
      assert.equal(request.origin, frame.origin);
      assert.deepEqual(choices, accounts);
      signal = abort;
      return new Promise(resolve => { complete = () => resolve('private-id'); });
    },
  }, candidate => candidate === frame ? { window: { isFocused: () => focused }, current: () => current } : undefined,
  listener => { changed = listener; return () => { changed = undefined; }; });
  const choose = (sender = frame, list = accounts) => new Promise(resolve => session.emit(event, {}, { frame: sender, accounts: list }, resolve));
  assert.equal(await choose(), undefined);
  focused = true;
  assert.equal(await choose(null), undefined);
  assert.equal(await choose({ ...frame }), undefined);
  assert.equal(await choose(frame, Array(33).fill(accounts[0])), undefined);
  assert.equal(prompts, 0);
  const selected = choose();
  assert.equal(await choose(), undefined);
  complete();
  assert.equal(await selected, 'private-id');
  assert.equal(changed, undefined);
  const stale = choose();
  current = false; changed(); complete();
  assert.equal(signal.aborted, true);
  assert.equal(await stale, undefined);
  current = true;
  const disposed = choose();
  stop(); complete();
  assert.equal(signal.aborted, true);
  assert.equal(await disposed, undefined);
  assert.equal(session.listenerCount(event), 0);
});

test('only the window presenting the origin can answer, including detached tabs', async () => {
  const request = pending(), detached = {}, panel = {};
  let visible, signal, finish, reads = 0, writes = 0;
  const relay = new RemoteWebAuthn({ run: (parent, _options, abort) => {
    assert.equal(parent, detached);
    signal = abort;
    return new Promise(resolve => { finish = resolve; });
  } }, origin => origin === request.origin ? visible : undefined, async body => {
    if (body.result) writes++; else reads++;
    return options(request);
  });
  relay.sync(request); await tick();
  assert.equal(reads, 0);
  visible = detached;
  relay.sync(request); await tick();
  assert.equal(reads, 1);
  visible = panel;
  relay.sync(request);
  assert.equal(signal.aborted, true);
  finish({ responseJson: '{}' }); await tick();
  assert.equal(writes, 0);
  assert.equal(reads, 1);
});

test('only eligible viewers can offer a phone, with a separate native fallback', () => {
  const request = pending();
  for (const platform of ['mac', 'touchID', 'other']) {
    const view = prompt.confirmView(request, platform, undefined, true);
    assert.equal(view.primary.choice, 'phone');
    assert.match(view.alternative, /key/);
    assert.notEqual(prompt.confirmView(request, platform, 'platform', true).primary?.choice, 'phone');
  }
  assert.equal(prompt.confirmView(request, 'win32', undefined, true).primary.choice, 'continue');
  assert.equal(prompt.phoneView(request, { status: 'verify' }).qr, undefined);
  assert.match(prompt.phoneFailureView(request, 'PhoneBluetooth').detail, /Bluetooth/);
});

function phoneFixture(context) {
  const { phoneProvider } = require('../dist/browser/webauthn-phone');
  const { EventEmitter } = require('node:events');
  const { PassThrough } = require('node:stream');
  const children = [];
  context.mock.method(require('node:child_process'), 'spawn', (file, args, settings) => {
    assert.equal(file, '/private/phone');
    assert.deepEqual(args, []);
    assert.equal(settings.stdio[2], 'ignore');
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stdin: new PassThrough(), exitCode: null,
      kill() { this.killed = true; this.stdout.end(); },
    });
    children.push(child);
    return child;
  });
  const call = phoneProvider('/private/phone');
  const request = pending();
  const valid = webAuthnOptions(options(request), request);
  return { call, valid, children };
}

test('repeated handshake waits cannot end phone sign-in before the signed result', async context => {
  const { call, valid, children } = phoneFixture(context);
  const seen = [];
  const result = call(valid, new AbortController().signal, async event => seen.push(event.status ?? 'qr'));
  const child = children[0];
  const authData = Buffer.concat([require('node:crypto').createHash('sha256').update('example.test').digest(), Buffer.from([5, 0, 0, 0, 1])]);
  const response = {
    id: 'AQ', rawId: 'AQ', type: 'public-key',
    response: {
      clientDataJSON: Buffer.from(JSON.stringify({ origin: valid.origin, crossOrigin: false, challenge: 'AQ', type: 'webauthn.get' })).toString('base64url'),
      authenticatorData: authData.toString('base64url'), signature: 'Ag', userHandle: 'Aw',
    },
  };
  // The old helper emitted a verification event for both handshake reads
  // and a third for the actual credential command. Keep the stream open.
  child.stdout.write(JSON.stringify({ qr: '1'.repeat(37 ** 2) }) + '\n{"status":"connecting"}\n');
  child.stdout.write('{"status":"verify"}\n{"status":"verify"}\n');
  await tick();
  assert.ok(!child.killed, 'the phone was disconnected during pairing');
  child.stdout.end('{"status":"verify"}\n' + JSON.stringify({ response }) + '\n');
  assert.equal(JSON.parse((await result).json).response.signature, 'Ag');
  assert.deepEqual(seen, ['qr', 'connecting', 'verify']);
});

test('connection progress can repeat, but cannot go backwards or ignore cancellation', async context => {
  const { call, valid, children } = phoneFixture(context);
  const start = JSON.stringify({ qr: '0'.repeat(37 ** 2) }) + '\n{"status":"connecting"}\n{"status":"connecting"}\n';
  const seen = [];
  const controller = new AbortController();
  const connecting = call(valid, controller.signal, async event => seen.push(event.status ?? 'qr'));
  children[0].stdout.write(start);
  await tick();
  assert.deepEqual(seen, ['qr', 'connecting']);
  assert.ok(!children[0].killed);
  controller.abort();
  assert.equal((await connecting).name, 'AbortError');
  assert.ok(children[0].killed);
  const backwards = call(valid, new AbortController().signal, async () => {});
  children[1].stdout.end(start + '{"status":"verify"}\n{"status":"connecting"}\n');
  assert.equal((await backwards).name, 'PhoneConnection');
});

test('phone subprocess starts only for a live request, bounds QR output and stops on cancel', async context => {
  const { call, valid, children } = phoneFixture(context);
  const controller = new AbortController(), seen = [];
  const result = call(valid, controller.signal, async event => { seen.push(event); controller.abort(); });
  const qr = '1'.repeat(41 * 41);
  children[0].stdout.write('{"qr":"');
  children[0].stdout.write(qr + '"}\n{"status":"connecting"}\n');
  assert.equal((await result).name, 'AbortError');
  assert.deepEqual(seen, [{ qr }]);
  assert.ok(children[0].killed);
  await assert.rejects(call(valid, controller.signal, async () => {}));
  assert.equal(children.length, 1);
  for (const invalid of ['{"qr":"111"}\n', '{"status":"verify"}\n', 'x'.repeat(100000)]) {
    const failed = call(valid, new AbortController().signal, async event => seen.push(event));
    children.at(-1).stdout.write(invalid);
    assert.equal((await failed).name, 'PhoneConnection');
    assert.ok(children.at(-1).killed);
  }
  assert.equal(seen.length, 1);
});
