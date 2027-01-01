// Started only by desktop::paired_phone_client in a disposable OS profile.
const assert = require('node:assert/strict');
const { dirname, join } = require('node:path');
const { app } = require('electron');
const { host, profile } = require('./phone-fixture.cjs');
const { openBrowser } = require('./phone-client/browser.cjs');
const { workspace } = require('./phone-client/workspace.cjs');

app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-component-update');
app.commandLine.appendSwitch('no-proxy-server');
app.on('window-all-closed', () => {}); // The next invitation gets a fresh session.
app.dock?.hide();

const target = {
  url: process.env.PHONE_TEST_ENGINE, identity: 'test-engine', version: '1234567890'.repeat(4),
  environment: { kind: 'local' }, headers: { 'X-Elevenex-Key': process.env.PHONE_TEST_KEY },
};
const work = JSON.parse(process.env.PHONE_TEST_WORK);
delete process.env.PHONE_TEST_KEY;
delete process.env.PHONE_TEST_ENGINE;
delete process.env.PHONE_TEST_WORK;

async function attempt(allow) {
  const cleanup = [], t = { after: job => cleanup.push(job) };
  const decision = Promise.withResolvers();
  try {
    const setup = await profile(t);
    // Reuse the TLS setup only. Missing production assets must fail the test.
    const fixture = await host(t, target, {
      setup: { ...setup, assets: join(dirname(require.resolve('../package.json')), 'phone') },
      confirm: () => decision.promise,
    });
    const { phone, confirmations } = fixture;
    const browser = await openBrowser(setup.settings);
    cleanup.push(browser.dispose);
    const { page, evaluate, wait, fill, click, until, traffic } = browser;
    const cookies = () => page.session.cookies.get({ url: setup.settings.origin, name: '__Host-elevenex-phone' });
    const pairing = 'ex-phone-pairing ';
    const submit = pairing + 'button[type=submit]';
    assert.deepEqual(traffic.statuses('/phone/open'), [401]);
    assert.ok(await evaluate((doc, css) => doc.querySelector(css).disabled, submit));
    await fill(pairing + 'input[autocomplete=off]', 'Trial phone');
    await fill(pairing + 'input[inputmode=numeric]', phone.code);
    await click(submit);
    await until('native confirmation', () => confirmations.length);
    await wait(pairing + '[role=status] strong', 'Trial phone');
    assert.deepEqual(confirmations, ['Trial phone']);
    assert.ok(phone.waiting.aborted && !phone.ended.aborted);
    assert.equal((await cookies()).length, 0);
    assert.ok(await evaluate(doc => !doc.querySelector('ex-phone-pairing input, ex-phone-shell')));
    decision.resolve(allow);
    if (!allow) {
      await wait(pairing + 'form [role=status]', 'start pairing again');
      assert.deepEqual(traffic.statuses('/phone/pair'), [401]);
      assert.equal((await cookies()).length, 0);
      assert.ok(phone.ended.aborted);
      console.log('The host declined the first invitation. No session was granted.');
    } else {
      await wait('[data-screen=desk] [data-focus=machine]', 'Isolated machine');
      assert.deepEqual(traffic.statuses('/phone/pair'), [204]);
      assert.deepEqual(traffic.statuses('/phone/open'), [401, 200]);
      const granted = await cookies();
      assert.equal(granted.length, 1);
      const [cookie] = granted;
      assert.ok(cookie.httpOnly && cookie.secure && cookie.hostOnly && cookie.sameSite === 'strict' && cookie.path === '/');
      assert.equal(await evaluate(doc => doc.cookie), '');
      console.log('The confirmed invitation opened the production phone workspace.');
      await workspace(browser, work);
      assert.ok(phone.ended.aborted);
      assert.equal((await cookies()).length, 0);
      assert.equal(traffic.sends.length, 3);
      assert.deepEqual(traffic.statuses('/phone/open'), [401, 200, 200]);
      assert.deepEqual(traffic.statuses('/phone/pair'), [204]);
      assert.deepEqual(traffic.statuses('/phone/logout'), [204]);
    }
    await phone.closed;
    await until('revocation to close every live stream', () => !traffic.streams.size);
    await assert.rejects(fixture.ask('/'), { code: 'ECONNREFUSED' });
    traffic.check();
    if (allow) console.log('Revocation cleared drafts and credentials and closed the streams and listener.');
  } finally {
    decision.resolve(false);
    for (const job of cleanup.reverse()) await job();
  }
}

async function trial() {
  assert.match(target.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(process.env.ELECTRON_RUN_AS_NODE, undefined);
  assert.ok(app.commandLine.hasSwitch('user-data-dir'));
  await app.whenReady();
  assert.equal(app.getPath('userData'), app.commandLine.getSwitchValue('user-data-dir'));
  await attempt(false);
  await attempt(true);
}

trial().then(() => app.exit(0), error => {
  console.error(error);
  app.exit(1);
});
