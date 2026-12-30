import assert from 'node:assert/strict';

export default async function* (capture) {
  for (const theme of ['light', 'dark']) {
    await capture.evaluate(() => { location.href = '/machine-startup'; });
    await capture.waitFor(() => document.querySelector('ex-machine-app'));
    await capture.theme(theme);
    await capture.viewport(theme === 'dark' ? 420 : 1000, 720);
    await capture.reducedMotion(theme === 'dark');
    const hostId = await capture.component('ex-machine-startup-demo', async component => {
      component.platform.reset(true);
      return (await component.platform.saveRemoteHost({ name: 'Build server', host: 'build' })).id;
    });
    await capture.component('ex-machine-app', (component, id) => component.launcher.choose(id), hostId);
    await capture.component('ex-machine-startup-demo', component => component.platform.waitForOthers({ desktops: 1, agents: 2, terminals: 1, apps: 0 }));
    await capture.waitFor(() => document.querySelector('[aria-labelledby="engine-update-title"] [role="status"]')?.textContent.includes('Another computer is connected, and 2 agents and one terminal are running'));
    await capture.waitFor(() => document.activeElement?.closest('[aria-labelledby="engine-update-title"]'));
    await capture.settle();
    await capture.motion.finish();
    yield { name: `${theme}-in-use`, inspect: ['[aria-labelledby="engine-update-title"]', '.update-actions button'] };

    await capture.component('ex-machine-startup-demo', component => component.platform.waitForOthers({ desktops: 0, agents: 0, terminals: 0, apps: 0, earlier: true }));
    await capture.waitFor(() => document.querySelector('[aria-labelledby="engine-update-title"] [role="status"]')?.textContent.includes('It does not stop by itself'));
    yield { name: `${theme}-earlier-engine`, inspect: ['[aria-labelledby="engine-update-title"]'] };

    await capture.component('ex-machine-startup-demo', component => component.platform.waitForOthers({ desktops: 0, agents: 0, terminals: 1, apps: 0 }));
    await capture.waitFor(() => document.querySelector('[aria-labelledby="engine-update-title"] [role="status"]')?.textContent.includes('One terminal is running'));
    if (theme === 'light') await capture.press('Escape');
    else await capture.click('[aria-labelledby="engine-update-title"] button[data-variant="danger"]');
    await capture.waitFor(() => !document.querySelector('[aria-labelledby="engine-update-title"]:not([inert])'));
    const state = await capture.component('ex-machine-startup-demo', async component => (await component.platform.environmentStatus()).connection.phase);
    assert.equal(state, theme === 'light' ? 'disconnected' : 'setting-up');
  }
}
