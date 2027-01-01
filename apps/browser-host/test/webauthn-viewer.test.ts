import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Engine, site } from './engine.js';

test('a remote page uses the current viewer for phone and platform credentials', async () => {
  const { url, server } = await site(`<button style="width:160px;height:80px">Sign in</button>
    <script>
      document.querySelector('button').onclick = async () => {
        document.title = String(await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable());
        try {
          await navigator.credentials.get({publicKey: {
            challenge: new Uint8Array([5,6,7]), userVerification: 'required',
            allowCredentials: [{type: 'public-key', id: new Uint8Array([1,2]), transports: ['hybrid', 'internal', 'ble']}]
          }});
        } catch (e) { document.title = e.name; }
      };
    </script>`);
  const engine = await Engine.start();
  try {
    const first = await engine.view();
    // A client with no built-in verifier can still use a phone.
    await first.ask('authenticators', { platform: false });
    await first.command({ kind: 'new-tab' });
    await first.show();
    await first.command({ kind: 'navigate', tabId: first.tab.id, url });
    await engine.until(() => first.tab.ready);
    await first.click(50, 40);
    const pending = await engine.until(() => first.state?.webAuthnRequest);
    await engine.until(() => first.tab.title === 'false');
    assert.deepEqual(pending, { id: pending.id, operation: 'get', origin: new URL(url).origin });
    const details = await first.ask('webauthn', { requestId: pending.id });
    const options = JSON.parse(details.optionsJson);
    assert.equal(options.userVerification, 'required');
    assert.equal(options.challenge, 'BQYH');
    assert.ok(options.allowCredentials[0].transports.includes('hybrid'));
    assert.ok(options.allowCredentials[0].transports.includes('internal'));
    // Switching desktops revokes the first handle and replaces its UVPAA answer.
    const second = await engine.view();
    await second.ask('authenticators', { platform: true });
    await second.show();
    await assert.rejects(second.ask('webauthn', { requestId: pending.id }));
    await engine.until(() => second.tab.title === 'NotAllowedError');
    await second.click(50, 40);
    const next = await engine.until(() => second.state?.webAuthnRequest);
    assert.notEqual(next.id, pending.id);
    await engine.until(() => second.tab.title === 'true');
    await second.ask('webauthn', { requestId: next.id, result: { error: { name: 'NotAllowedError', message: 'Canceled' } } });
    await engine.until(() => second.tab.title === 'NotAllowedError' && !second.state?.webAuthnRequest);
  } finally { server.close(); await engine.stop(); }
});
