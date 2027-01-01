// Started by desktop::connect_phone_client only, inside a disposable home.
const assert = require('node:assert/strict');
const { app } = require('electron');
const { connect, bounded } = require('./phone-connect/controller.cjs');
const { enter } = require('./phone-connect/document.cjs');
const { workspace } = require('./phone-client/workspace.cjs');
const { probe } = require('./phone-client/lease.cjs');

app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-component-update');
app.commandLine.appendSwitch('no-proxy-server');
app.on('window-all-closed', () => {});
app.dock?.hide();

const work = JSON.parse(process.env.PHONE_TEST_WORK);
delete process.env.PHONE_TEST_WORK;
const machine = '[data-screen=machine]:not([inert]) ';

async function showMachine({ click, wait }) {
  await click('button[data-tab=desk]');
  await click('[data-screen=desk]:not([inert]) [data-focus=machine]');
  await wait(machine + 'h2', 'On this phone');
}

async function trial(cleanup) {
  assert.ok(!process.env.PHONE_TEST_ENGINE && !process.env.PHONE_TEST_KEY && !process.env.ELECTRON_RUN_AS_NODE);
  assert.ok(app.commandLine.hasSwitch('user-data-dir'));
  await app.whenReady();
  assert.equal(app.getPath('userData'), app.commandLine.getSwitchValue('user-data-dir'));
  const controller = await connect(cleanup);
  const launches = new Set(), proofs = new Set();
  let original, drafts;
  for (const visit of ['work', 'restore', 'revoke']) {
    const launch = await controller.open();
    assert.ok(!launches.has(launch.launch));
    launches.add(launch.launch);
    const browser = await enter(launch, work.first.task);
    const { click, wait, until, evaluate, traffic } = browser;
    try {
      assert.ok(!proofs.has(traffic.proof));
      proofs.add(traffic.proof);
      if (visit === 'work') {
        await wait('[data-screen=desk] [data-focus=machine]', 'Desktop');
        original = { scope: traffic.scope(), machine: browser.machineId };
        drafts = await workspace(browser, work);
        assert.ok([...traffic.sockets].some(path => path.endsWith('/view')));
        assert.ok([...traffic.sockets].some(path => path.endsWith('/stream')));
        await showMachine(browser);
        await click(machine + 'a[href="/phone/machines"]');
        await until('return to Machines', browser.machines);
        await controller.leave();
      } else {
        assert.ok(browser.machineId === original.machine && traffic.scope() !== original.scope);
        await wait(machine + 'p', '2 drafts');
        await probe(browser, work.first.task, original.scope, true);
        if (visit === 'restore') {
          await click('button[data-tab=threads]');
          await wait('[data-screen=thread] [data-focus=composer]');
          await click('button[data-tab=threads]');
          for (const draft of drafts) await wait('[data-screen=threads] [data-thread="' + draft.session + '"]', draft.draft);
          await click('button[data-tab=desk]');
          await wait(machine + 'h2', 'On this phone');
          await click(machine + 'button[data-variant=secondary]');
          assert.deepEqual(traffic.statuses('/phone/logout'), []);
          await click(machine + 'button[data-variant=danger]');
          await until('confirmed logout', browser.machines);
          await controller.logout();
          console.log('Re-entry restored the machine, both drafts and navigation. The old scope was refused.');
        } else await controller.revoke();
      }
      await browser.stopped();
      assert.equal(traffic.sends.length, visit === 'work' ? 3 : 0);
      assert.deepEqual(traffic.statuses('/phone/logout'), visit === 'restore' ? [204] : []);
      assert.ok(await evaluate(doc => !doc.cookie && !doc.defaultView.localStorage.length &&
        !doc.defaultView.sessionStorage.length && !doc.querySelector('ex-phone-pairing')));
    } finally { browser.dispose(); }
  }
  console.log('Disconnect, logout and account removal stopped live listeners and streams without replay.');
}

async function run() {
  const cleanup = [];
  try { await bounded(trial(cleanup), 'Connect browser', 100_000); }
  finally {
    const closed = await Promise.allSettled(cleanup.map(job => job()));
    assert.ok(closed.every(item => item.status === 'fulfilled'), 'A Connect peer failed to shut down cleanly.');
  }
}
run().then(() => process.stdout.write('CONNECT_TRIAL_COMPLETE\n', () => app.exit(0)), error => {
  console.error(error);
  app.exit(1);
});
