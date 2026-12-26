import assert from 'node:assert/strict';

// Production launcher and workspace, isolated account/engine responses.
export default async function* (capture) {
  for (const theme of ['dark', 'light']) {
    if (theme === 'light') await capture.component('ex-machine-app', app => app.home());
    await capture.waitFor(() => document.querySelector('ex-reconnect-demo [data-machine="local"]'));
    await capture.theme(theme);
    await capture.viewport(theme === 'dark' ? 1280 : 930, 820);
    await capture.reducedMotion(theme === 'light');
    await capture.component('ex-reconnect-demo', demo => { demo.platform.ready(); demo.platform.showAccount(); });
    await capture.component('ex-desktop-account', account => account.run('status'));
    const row = '[data-account-id="studio"]';
    await capture.waitFor(() => document.querySelector('[data-account-id="studio"]:enabled'));
    assert.equal(await capture.evaluate(() => document.querySelectorAll('[data-machine="connect-studio"]').length), 1);
    if (theme === 'dark') await capture.click(row);
    else {
      await capture.evaluate(() => document.querySelector('[data-account-id="studio"]').focus());
      await capture.press('Enter');
    }
    if (theme === 'dark') await capture.waitFor(() => document.querySelector('[data-account-id="studio"][aria-disabled="true"]'));
    await capture.component('ex-reconnect-demo', demo => demo.platform.ready());
    await capture.waitFor(() => document.querySelector('.launch.open ex-machine-workspace ex-app-shell'));
    assert.equal(await capture.component('ex-machine-app', app => app.launcher.currentId()), 'connect-studio');
    await capture.component('ex-machine-workspace', workspace => workspace.store.selectSession({ taskId: '11', sessionId: '101' }));
    await capture.waitFor(() => document.querySelector('ex-session-chat ex-message'));
    await capture.fill('ex-composer textarea', 'Keep this draft');
    await capture.component('ex-reconnect-demo', demo => demo.platform.recover());
    await capture.waitFor(() => document.querySelector('.workspace-frame.ex-offline'));
    await capture.component('ex-reconnect-demo', demo => demo.platform.ready());
    await capture.waitFor(() => document.querySelector('.workspace-frame:not(.ex-offline) ex-composer textarea'));
    await capture.waitFor(() => document.querySelector('ex-title-island')?.textContent.includes('Studio Mac'));
    await capture.waitFor(() => document.querySelector('ex-session-chat ex-message'));
    await capture.waitFor(() => document.getAnimations().every(animation => !Number.isFinite(animation.effect?.getComputedTiming().endTime) || animation.playState !== 'running'));
    await capture.settle();
    assert.equal(await capture.evaluate(() => document.querySelector('ex-composer textarea').value), 'Keep this draft');
    yield { name: theme + '-native-account', inspect: ['ex-title-island', 'ex-machine-workspace', 'ex-composer'] };
  }
}
