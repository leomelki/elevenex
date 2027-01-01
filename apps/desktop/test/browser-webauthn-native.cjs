/* global __filename, __dirname, window, navigator, PublicKeyCredential */
// Node entry spawns native Electron with disposable profiles. Only this test uses
// a virtual authenticator and answers the sheet automatically; neither is in the
// production path. Answers are clicks in the real sheet, after its input guard.
const assert = require('node:assert/strict');
const { mkdtemp, rm, writeFile, mkdir } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { spawn } = require('node:child_process');
const { createHash, createPublicKey, verify } = require('node:crypto');
const { createRequire } = require('node:module');
const { existsSync } = require('node:fs');
const { pathToFileURL } = require('node:url');

const host = join(__dirname, '../../browser-host');
/** The page's side runs in the browser host, which is delivered as one file. */
const part = name => join(host, 'dist/test', name + '.cjs');

async function parent() {
  const { bundle } = await import(pathToFileURL(join(host, 'build.mjs')).href);
  for (const name of ['webauthn', 'webauthn-extension']) await bundle(join(host, 'src/chrome', name + '.ts'), part(name));
  const root = await mkdtemp(join(tmpdir(), 'ex-auth-native-'));
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  try {
    await new Promise((resolve, reject) => {
      const child = spawn(require('electron'), [__filename, root], { env, stdio: 'inherit', timeout: 60000 });
      child.once('error', reject); child.once('exit', (code, signal) => code === 0 ? resolve() : reject(new Error('Native authentication failed: ' + (signal ?? code))));
    });
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
}

async function native() {
  const { app, BrowserWindow } = require('electron');
  app.setPath('userData', process.argv[2]);
  await app.whenReady();
  const { chromium } = createRequire(join(host, 'package.json'))('patchright-core');
  const { prepareWebAuthnExtension } = require(part('webauthn-extension'));
  const { WebAuthnRelay } = require(part('webauthn'));
  const { WebAuthnBroker } = require('../dist/browser/webauthn-broker');
  const { webAuthnOptions } = require('../dist/browser/webauthn-validation');
  let context, relay, broker, owner;
  let credentials = [], localDebugger, authenticatorId;
  let consent = 1, transport = 'internal', interrupt, started, interrupted;
  let lifetime, notifyStarted, phoneSignal, simulatedPhone;
  const { phoneCredential } = require('../dist/browser/webauthn-phone');
  const phases = [];
  const sheets = new Map();
  let answering = true;
  // A person at the sheet: Continue (or Cancel), the first account, and Close
  // on a failure. Clicks wait out the guard that protects against stray input.
  const person = (async () => {
    const answered = new WeakMap();
    while (answering) {
      await new Promise(resolve => setTimeout(resolve, 5));
      for (const [contents, execute] of sheets) {
        if (contents.isDestroyed()) { sheets.delete(contents); continue; }
        const phase = await execute('document.getElementById("sheet")?.dataset.phase + ":" + document.getElementById("title")?.textContent').catch(() => undefined);
        if (typeof phase !== 'string' || phase.startsWith('undefined') || phase.endsWith(':') || answered.get(contents) === phase) continue;
        answered.set(contents, phase); phases.push(phase);
        const kind = phase.split(':')[0];
        if (kind === 'phone' && !phase.includes('Scan with')) continue;
        if (kind === 'waiting') {
          if (interrupt) {
            await started;
            interrupted = Date.now();
            if (interrupt === 'disconnect') lifetime.abort();
            else if (interrupt === 'close') BrowserWindow.fromWebContents(contents).close();
            else if (interrupt === 'escape') {
              contents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
              contents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
            } else await execute('document.querySelector("#secondary").click()').catch(() => undefined);
          }
          continue;
        }
        await new Promise(resolve => setTimeout(resolve, 650));
        const target = kind === 'confirm' ? (consent === 1 ? '#alternative' : consent === 2 ? '#primary' : '#secondary') : kind === 'accounts' ? '.account' : '#secondary';
        await execute('document.querySelector(' + JSON.stringify(target) + ').click()').catch(() => undefined);
      }
    }
  })();
  try {
    const extension = await prepareWebAuthnExtension(process.argv[2]);
    context = await chromium.launchPersistentContext(join(process.argv[2], 'remote-profile'), {
      channel: existsSync(chromium.executablePath()) ? 'chromium' : 'chrome', headless: true, chromiumSandbox: true, args: ['--enable-unsafe-extension-debugging'],
    });
    relay = new WebAuthnRelay(() => undefined, origin => origin === 'http://login.localhost');
    await relay.configure(true, true); await relay.start(context, extension); assert.equal(relay.available, true);
    const page = await context.newPage();
    await page.route('http://login.localhost/**', route => route.fulfill({ body: '<!doctype html><title>WebAuthn fixture</title>', contentType: 'text/html' }));
    await page.goto('http://login.localhost/');
    const remoteDebugger = await context.newCDPSession(page);
    await remoteDebugger.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    owner = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
    // Exercise the Mac viewer picker without using a physical phone or radio.
    broker = new WebAuthnBroker('mac', undefined, undefined, async (request, signal, progress) => {
      phoneSignal = signal;
      await progress({ qr: '10'.repeat(840) + '1' });
      if (!simulatedPhone) return new Promise(resolve => signal.addEventListener('abort', () => resolve({ name: 'AbortError' }), { once: true }));
      await progress({ status: 'connecting' });
      await progress({ status: 'verify' });
      return { json: phoneCredential(request, simulatedPhone) };
    });
    // Install virtual credentials before the fixed broker program starts. Main
    // authentication code and origin/RP validation are otherwise unmodified.
    app.on('web-contents-created', (_event, contents) => {
      if (contents === owner.webContents) return;
      const execute = contents.executeJavaScript.bind(contents);
      sheets.set(contents, execute);
      contents.executeJavaScript = async (...args) => {
        const running = execute(...args);
        if (!String(args[0]).includes('navigator.credentials')) return running;
        if (interrupt) {
          // Queue a barrier in the same frame after the real credential call.
          // Presence is withheld, so the call must still be waiting for input.
          let settled = false;
          void running.then(() => { settled = true; }, () => { settled = true; });
          await execute('undefined');
          assert.equal(settled, false);
          notifyStarted();
          if (interrupt !== 'disconnect') return running;
          // Exercise a lost renderer reply separately from ordinary cancellation.
          return new Promise(() => {});
        }
        const result = await running;
        const value = await contents.debugger.sendCommand('WebAuthn.getCredentials', { authenticatorId });
        if (value.credentials.length) credentials = value.credentials;
        return result;
      };
      const load = contents.loadURL.bind(contents);
      contents.loadURL = async (...args) => {
        localDebugger = contents.debugger;
        localDebugger.attach('1.3');
        await localDebugger.sendCommand('WebAuthn.enable');
        ({ authenticatorId } = await localDebugger.sendCommand('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport, hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: !interrupt } }));
        for (const credential of credentials) await localDebugger.sendCommand('WebAuthn.addCredential', { authenticatorId, credential });
        return load(...args);
      };
    });
    const wait = async condition => { for (let i = 0; i < 200 && !condition(); i++) await new Promise(resolve => setTimeout(resolve, 25)); assert.ok(condition()); };
    const begin = async operation => {
      await page.evaluate(operation => {
        const publicKey = operation === 'create' ? {
          challenge: new Uint8Array([1, 2, 3]), rp: { id: 'login.localhost', name: 'Example' }, user: { id: new Uint8Array([4]), name: 'Alice', displayName: 'Alice' },
          pubKeyCredParams: [{ alg: -7, type: 'public-key' }], authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
        } : { challenge: new Uint8Array([5, 6, 7]), rpId: 'login.localhost', userVerification: 'required' };
        window.outcome = navigator.credentials[operation]({ publicKey }).then(value => ({ credential: value.toJSON(), native: value instanceof PublicKeyCredential }), error => ({ error: error.name }));
      }, operation);
      await wait(() => !!relay.snapshot());
      const metadata = relay.snapshot();
      return { metadata, options: webAuthnOptions(relay.read(metadata.id), metadata) };
    };
    const registration = await begin('create');
    const created = await broker.run(owner, registration.options, new AbortController().signal);
    assert.ok(created.responseJson, JSON.stringify(created));
    await relay.complete(registration.metadata.id, created);
    const registered = await page.evaluate(() => window.outcome);
    assert.equal(registered.native, true);
    const publicKey = registered.credential.response.publicKey;
    assert.ok(publicKey); assert.ok(credentials.length);
    const client = JSON.parse(Buffer.from(registered.credential.response.clientDataJSON, 'base64url'));
    assert.equal(client.origin, 'http://login.localhost'); assert.equal(client.challenge, 'AQID'); assert.equal(client.type, 'webauthn.create');
    const authentication = await begin('get');
    const signed = await broker.run(owner, authentication.options, new AbortController().signal);
    assert.ok(signed.responseJson, JSON.stringify(signed)); await relay.complete(authentication.metadata.id, signed);
    const authenticated = await page.evaluate(() => window.outcome);
    assert.equal(authenticated.native, true);
    const response = authenticated.credential.response;
    const authData = Buffer.from(response.authenticatorData, 'base64url');
    assert.deepEqual(authData.subarray(0, 32), createHash('sha256').update('login.localhost').digest());
    assert.equal(verify('sha256', Buffer.concat([authData, createHash('sha256').update(Buffer.from(response.clientDataJSON, 'base64url')).digest()]), createPublicKey({ key: Buffer.from(publicKey, 'base64url'), format: 'der', type: 'spki' }), Buffer.from(response.signature, 'base64url')), true);
    // A client without a platform authenticator can still use a phone.
    // Only the viewing Electron process has a virtual authenticator.
    await relay.configure(true, false);
    transport = 'hybrid'; credentials = [];
    const phone = await begin('create');
    const { RemoteWebAuthn } = require('../dist/browser/remote-webauthn');
    const viewer = new RemoteWebAuthn(broker, () => owner, async ({ requestId, result }) =>
      result ? relay.complete(requestId, result) : relay.read(requestId));
    viewer.sync(phone.metadata);
    const createdPhone = await page.evaluate(() => window.outcome);
    assert.equal(createdPhone.native, true, JSON.stringify(createdPhone));
    assert.ok(createdPhone.credential.response.transports.includes('hybrid'));
    const phoneSignIn = await begin('get');
    viewer.sync(phoneSignIn.metadata);
    const signedPhone = await page.evaluate(() => window.outcome);
    assert.equal(signedPhone.native, true, JSON.stringify(signedPhone));
    assert.equal(signedPhone.credential.id, createdPhone.credential.id);
    assert.equal(signedPhone.credential.authenticatorAttachment, 'cross-platform');
    const phoneResponse = signedPhone.credential.response;
    const clientBytes = Buffer.from(phoneResponse.clientDataJSON, 'base64url');
    assert.equal(JSON.parse(clientBytes).origin, 'http://login.localhost');
    assert.equal(JSON.parse(clientBytes).challenge, 'BQYH');
    const phoneData = Buffer.from(phoneResponse.authenticatorData, 'base64url');
    assert.equal(phoneData[32] & 5, 5, 'the phone verified presence and the user');
    assert.equal(verify('sha256', Buffer.concat([phoneData, createHash('sha256').update(clientBytes).digest()]),
      createPublicKey({ key: Buffer.from(createdPhone.credential.response.publicKey, 'base64url'), format: 'der', type: 'spki' }),
      Buffer.from(phoneResponse.signature, 'base64url')), true);
    viewer.cancel();
    consent = 2;
    const pendingPhone = await begin('get');
    const canceledPhone = await broker.run(owner, pendingPhone.options, new AbortController().signal);
    assert.ok(phoneSignal.aborted && canceledPhone.error);
    assert.ok(phases.includes('phone:Scan with your phone'));
    await relay.complete(pendingPhone.metadata.id, canceledPhone);
    assert.equal((await page.evaluate(() => window.outcome)).error, 'NotAllowedError');
    // Re-encode the fixture's public key in the helper protocol. Chrome must
    // accept the returned SPKI and preserve the original assertion signature.
    for (const [operation, fixture] of [['create', createdPhone], ['get', signedPhone]]) {
      simulatedPhone = { ...fixture.credential, response: { ...fixture.credential.response } };
      if (operation === 'create') {
        simulatedPhone.response.jwk = createPublicKey({ key: Buffer.from(simulatedPhone.response.publicKey, 'base64url'), format: 'der', type: 'spki' }).export({ format: 'jwk' });
        delete simulatedPhone.response.publicKey;
      }
      const input = await begin(operation);
      const result = await broker.run(owner, input.options, new AbortController().signal);
      assert.ok(result.responseJson, 'client phone method should succeed');
      await relay.complete(input.metadata.id, result);
      const received = await page.evaluate(() => window.outcome);
      assert.equal(received.native, true, operation);
      assert.equal(received.credential.id, fixture.credential.id);
      assert.equal(received.credential.response.publicKey, fixture.credential.response.publicKey);
      assert.equal(received.credential.response.signature, fixture.credential.response.signature);
    }
    simulatedPhone = undefined;
    transport = 'internal'; credentials = [];
    consent = 0;
    const canceled = await begin('get');
    await relay.complete(canceled.metadata.id, await broker.run(owner, canceled.options, new AbortController().signal));
    assert.equal((await page.evaluate(() => window.outcome)).error, 'NotAllowedError');
    consent = 1;
    for (interrupt of ['cancel', 'escape', 'close', 'disconnect']) {
      lifetime = new AbortController();
      interrupted = undefined;
      started = new Promise(resolve => { notifyStarted = resolve; });
      const held = await begin('create');
      const result = await broker.run(owner, held.options, lifetime.signal);
      assert.ok(interrupted && Date.now() - interrupted < 2000, interrupt + ' must promptly release the sheet');
      assert.equal(result.error?.name, 'NotAllowedError');
      await relay.complete(held.metadata.id, result);
      assert.equal((await page.evaluate(() => window.outcome)).error, 'NotAllowedError');
      assert.equal(owner.isDestroyed(), false);
    }
    interrupt = undefined;
    const secureOptions = JSON.parse(registration.options.optionsJson);
    secureOptions.rp.id = 'example.test';
    const secure = await broker.run(owner, { ...registration.options, origin: 'https://login.example.test', optionsJson: JSON.stringify(secureOptions) }, new AbortController().signal);
    assert.ok(secure.responseJson, 'the broker also handles a delegated HTTPS origin without a TLS bypass');
    assert.equal(JSON.parse(Buffer.from(JSON.parse(secure.responseJson).response.clientDataJSON, 'base64url')).origin, 'https://login.example.test');
    secureOptions.rp.id = 'attacker.test';
    const spoofed = await broker.run(owner, { ...registration.options, origin: 'https://login.example.test', optionsJson: JSON.stringify(secureOptions) }, new AbortController().signal);
    assert.ok(spoofed.error, 'the local browser independently rejects an unrelated RP');
    assert.ok(phases.some(phase => phase.startsWith('confirm:Create a passkey for login.localhost')), phases.join(', '));
    assert.ok(phases.some(phase => phase.startsWith('confirm:Sign in to login.localhost')), phases.join(', '));
    assert.ok(phases.some(phase => phase.startsWith('waiting:')), phases.join(', '));
    assert.ok(phases.some(phase => phase.startsWith('failed:Couldn’t create a passkey for login.example.test')), phases.join(', '));
    const output = join(__dirname, '../../../artifacts/webauthn');
    await mkdir(output, { recursive: true });
    await writeFile(join(output, 'native-result.json'), JSON.stringify({ verified: true, registration: true, hybrid: true, assertionSignature: true, originalOrigin: true, nativeCredential: true, cancellation: true, cancelDuringPresence: true, phonePicker: true, sheetPhases: phases, authenticator: 'test-only virtual', platform: process.platform }, null, 2));
    console.log('WebAuthn: remote Chromium → native broker → original page; registration, signed assertion and cancellation verified');
  } finally {
    answering = false; await person;
    broker?.dispose(); owner?.destroy(); await relay?.destroy(); await context?.close(); app.quit();
  }
}
if (process.versions.electron) native().catch(error => { console.error(error); require('electron').app.exit(1); });
else parent().catch(error => { console.error(error); process.exitCode = 1; });
