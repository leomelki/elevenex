import assert from 'node:assert/strict';

const switchSelector = 'ex-machine-panel button[aria-label="Switch to desktop session…"]';

async function settleMotion(capture) {
  await capture.settle();
  await capture.motion.finish();
  await capture.waitFor(() => document.getAnimations().every(animation =>
    !Number.isFinite(animation.effect?.getComputedTiming().endTime) || animation.playState !== 'running'));
}

/** Native button activation includes Enter's character event. */
async function pressEnter(capture) {
  await capture.cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await capture.cdp('Input.dispatchKeyEvent', { type: 'char', text: '\r', key: 'Enter', windowsVirtualKeyCode: 13 });
  await capture.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
}

async function openPanel(capture) {
  await capture.click('ex-machine-app ex-title-island .trigger');
  await capture.waitFor(selector => document.querySelector(selector), switchSelector);
  await settleMotion(capture);
}

const dialogOpen = () => !!document.querySelector('.ex-modal-layer:not([inert]) #desktop-session-title');

/**
 * A Windows server started without apps, with no app open: the machine details
 * still offer the desktop-session switch, confirm it, and return focus.
 * Production composition with the isolated preview platform adapter.
 */
export default async function* (capture) {
  await capture.evaluate(() => { location.href = '/machine-startup'; });
  await capture.waitFor(() => document.querySelector('ex-machine-app ex-machine-home [data-machine="local"]'));
  await capture.viewport(1100, 820);
  await capture.theme('light');
  await capture.component('ex-machine-app', async component => {
    const host = await component.connection.addHost({ name: 'Gaming PC', host: 'pc' });
    await component.launcher.choose(host.id);
  });
  await capture.component('ex-machine-startup-demo', component => component.platform.needsWindowsSignIn());
  await capture.waitFor(() => document.querySelector('.ex-modal-layer:not([inert]) #windows-sign-in-title'));
  await settleMotion(capture);
  assert.match(await capture.evaluate(() => document.querySelector('#windows-sign-in-title').closest('section').textContent), /from Apps or the machine details/);
  await capture.click('.ex-modal-layer:not([inert]) .update-actions button:last-child');
  await capture.waitFor(() => document.querySelector('ex-machine-launch .launch.open'));
  await settleMotion(capture);
  // No app is open and Apps is not the selected panel, so only the island offers the switch.
  assert.equal(await capture.evaluate(() => [...document.querySelectorAll('ex-task-apps')].some(element => element.getClientRects().length > 0)), false);

  await openPanel(capture);
  assert.match(await capture.evaluate(selector => document.querySelector(selector).closest('.row').textContent, switchSelector), /Apps are off/);
  yield { name: 'panel-background-light', inspect: ['ex-machine-panel', switchSelector] };

  await capture.evaluate(selector => document.querySelector(selector).focus(), switchSelector);
  await pressEnter(capture);
  await capture.waitFor(dialogOpen);
  await settleMotion(capture);
  assert.equal(await capture.evaluate(() => !!document.querySelector('ex-machine-panel')), false);
  assert.equal(await capture.evaluate(() => !!document.activeElement?.closest('.ex-modal-layer')), true);
  yield { name: 'confirm-light', inspect: ['.ex-modal-layer section[role="dialog"]'] };

  await capture.press('Escape');
  await capture.waitFor(() => !document.querySelector('.ex-modal-layer #desktop-session-title'));
  await settleMotion(capture);
  assert.equal(await capture.evaluate(() => document.activeElement?.matches('ex-machine-app ex-title-island .trigger')), true, 'Cancel returns focus to the island trigger');

  await capture.theme('dark');
  await openPanel(capture);
  yield { name: 'panel-background-dark', inspect: ['ex-machine-panel', switchSelector] };
  await capture.click(switchSelector);
  await capture.waitFor(dialogOpen);
  await settleMotion(capture);
  await capture.click('.ex-modal-layer:not([inert]) .update-actions button:last-child');
  await capture.waitFor(() => document.querySelector('.ex-modal-layer:not([inert]) section[role="dialog"] [role="alert"]'));
  await settleMotion(capture);
  yield { name: 'confirm-signed-out-dark', inspect: ['.ex-modal-layer section[role="dialog"]', '[role="alert"]'] };
  await capture.click('.ex-modal-layer:not([inert]) .update-actions button:first-child');
  await capture.waitFor(() => !document.querySelector('.ex-modal-layer #desktop-session-title'));
  await settleMotion(capture);

  await capture.viewport(480, 760);
  await capture.reducedMotion(true);
  await openPanel(capture);
  yield { name: 'panel-background-narrow-reduced-motion', inspect: ['ex-machine-panel', switchSelector] };

  await capture.component('ex-machine-startup-demo', component => { component.platform.desktopSignedIn = true; });
  await capture.click(switchSelector);
  await capture.waitFor(dialogOpen);
  await capture.click('.ex-modal-layer:not([inert]) .update-actions button:last-child');
  await capture.waitFor(() => !document.querySelector('.ex-modal-layer #desktop-session-title'));
  await settleMotion(capture);
  await capture.click('ex-machine-app ex-title-island .trigger');
  await capture.waitFor(() => document.querySelector('ex-machine-panel'));
  await settleMotion(capture);
  assert.equal(await capture.evaluate(selector => !!document.querySelector(selector), switchSelector), false, 'Desktop-session engines no longer offer the switch');
  yield { name: 'panel-desktop-session-narrow', inspect: ['ex-machine-panel'] };
}
