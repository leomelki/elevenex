import assert from 'node:assert/strict';

async function settleMotion(capture) {
  await capture.settle();
  await capture.motion.finish();
  await capture.waitFor(() => document.getAnimations().every(animation =>
    !Number.isFinite(animation.effect?.getComputedTiming().endTime) || animation.playState !== 'running'));
}

/** Real production composition with the isolated preview platform adapter. */
export default async function* (capture) {
  await capture.evaluate(() => { location.href = '/machine-startup'; });
  await capture.waitFor(() => document.querySelector('ex-machine-app ex-machine-home [data-machine="local"]'));
  await capture.viewport(1100, 820);
  await capture.theme('light');
  yield { name: 'startup-light', inspect: ['ex-machine-app', 'ex-machine-home', '[data-machine="local"]'] };
  await capture.click('[data-machine="local"]');
  // It opens at once and gets ready behind the chat. The island says how far it is.
  await capture.waitFor(() => document.querySelector('ex-machine-launch .launch.open') && document.querySelector('ex-start-chat .notice')?.textContent.includes('Connecting'));
  await settleMotion(capture);
  yield { name: 'startup-opens-before-ready', inspect: ['ex-start-chat', 'ex-title-island'] };
  await capture.component('ex-machine-startup-demo', component => component.platform.ready());
  await capture.waitFor(() => document.querySelector('ex-machine-launch .launch.open .zoom:not([inert])'));
  await settleMotion(capture);
  await capture.waitFor(() => !document.querySelector('ex-machine-launch .faces')?.childElementCount);
  yield { name: 'startup-machine-workspace', inspect: ['ex-machine-workspace', 'ex-title-island', 'ex-start-chat'] };
  await capture.click('ex-machine-app ex-title-island .trigger');
  await capture.waitFor(() => document.querySelector('ex-machine-panel header button'));
  await settleMotion(capture);
  await capture.click('ex-machine-panel header button');
  await capture.waitFor(() => document.querySelector('ex-machine-home h1')?.textContent === 'Machines');
  await settleMotion(capture);
  await capture.click('ex-machine-home footer button:first-child');
  await capture.waitFor(() => document.querySelector('.ex-modal-layer ex-add-machine input'));
  await settleMotion(capture);
  await capture.fill('ex-add-machine input', 'leo@dev-box:2222');
  await capture.press('Enter');
  await capture.waitFor(() => !document.querySelector('ex-add-machine footer button:last-child')?.disabled);
  await settleMotion(capture);
  yield { name: 'startup-server-details', inspect: ['ex-add-machine', 'ex-add-machine footer'] };
  await capture.click('ex-add-machine footer button:last-child');
  await capture.waitFor(() => document.querySelector('[data-machine="server-1"]'));
  await settleMotion(capture);
  await capture.component('ex-machine-startup-demo', component => component.platform.challenge());
  await capture.waitFor(() => document.querySelector('ex-remote-challenge-dialog ex-host-key-check'));
  await settleMotion(capture);
  yield { name: 'startup-server-trust', inspect: ['ex-remote-challenge-dialog', 'ex-host-key-check'] };
  await capture.click('ex-remote-challenge-dialog button[type="submit"]');
  await capture.waitFor(() => !document.querySelector('.ex-modal-layer:not([inert]) ex-remote-challenge-dialog'));
  await capture.component('ex-machine-startup-demo', component => component.platform.challenge('credential'));
  await capture.waitFor(() => document.querySelector('ex-remote-challenge-dialog input'));
  await settleMotion(capture);
  await capture.fill('ex-remote-challenge-dialog input', 'temporary-fixture-passphrase');
  // Native form submission includes Enter's character event. The generic
  // key helper intentionally sends only keyDown/keyUp for component shortcuts.
  await capture.cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await capture.cdp('Input.dispatchKeyEvent', { type: 'char', text: '\r', key: 'Enter', windowsVirtualKeyCode: 13 });
  await capture.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await capture.waitFor(() => !document.querySelector('.ex-modal-layer:not([inert]) ex-remote-challenge-dialog'));
  await capture.component('ex-machine-startup-demo', component => component.platform.ready());
  await capture.waitFor(() => document.querySelector('ex-machine-launch .launch.open'));
  await settleMotion(capture);
  await capture.component('ex-machine-startup-demo', component => component.platform.recover());
  await capture.waitFor(() => document.querySelector('ex-title-island .island-news')?.textContent.includes('reconnecting'));
  await settleMotion(capture);
  yield { name: 'startup-reconnecting', inspect: ['.island-news', 'ex-title-island'] };
  await capture.component('ex-machine-startup-demo', component => component.platform.fail());
  await capture.waitFor(() => document.querySelector('ex-title-island .island-news')?.textContent.includes('Try again'));
  await capture.click('ex-machine-app ex-title-island .trigger');
  await capture.waitFor(() => [...document.querySelectorAll('ex-machine-panel .reach-panel button')].some(button => button.textContent?.trim() === 'Try again'));
  await settleMotion(capture);
  yield { name: 'startup-connection-failed', inspect: ['ex-machine-panel .reach-panel'] };
  await capture.component('ex-machine-app', component => component.home());
  await settleMotion(capture);
  await capture.theme('dark');
  yield { name: 'startup-machines-dark', inspect: ['ex-machine-home'] };
  await capture.click('[data-machine="server-1"]');
  // It opens at once and gets ready behind the chat. The island says how far it is.
  await capture.waitFor(() => document.querySelector('ex-machine-launch .launch.open') && document.querySelector('ex-start-chat .notice')?.textContent.includes('Connecting'));
  await settleMotion(capture);
  yield { name: 'startup-server-connecting-dark', inspect: ['ex-start-chat', 'ex-title-island'] };
  await capture.component('ex-machine-app', component => component.home()); await settleMotion(capture);
  await capture.click('ex-machine-home footer button:first-child');
  await capture.waitFor(() => document.querySelector('.ex-modal-layer:not([inert]) ex-add-machine input'));
  await settleMotion(capture);
  await capture.fill('ex-add-machine input', 'dev:70000'); await capture.press('Enter');
  await capture.waitFor(() => document.querySelector('ex-add-machine .error'));
  await settleMotion(capture);
  assert.equal(await capture.evaluate(() => document.querySelector('ex-add-machine footer button:last-child').disabled), true);
  yield { name: 'startup-ssh-validation-dark', inspect: ['ex-add-machine'] };
  await capture.fill('ex-add-machine input', 'dev-box'); await capture.press('Enter');
  await capture.waitFor(() => !document.querySelector('ex-add-machine footer button:last-child').disabled);
  await settleMotion(capture);
  yield { name: 'startup-ssh-details-dark', inspect: ['ex-add-machine'] };
  await capture.press('Escape');
  await settleMotion(capture);
  await capture.viewport(480, 760);
  await capture.reducedMotion(true);
  await capture.click('ex-machine-home footer button:first-child');
  await capture.waitFor(() => document.querySelector('.ex-modal-layer:not([inert]) ex-add-machine input'));
  yield { name: 'startup-ssh-narrow-reduced-motion', inspect: ['ex-add-machine'] };
  await capture.press('Escape');
  await capture.waitFor(() => !document.querySelector('.ex-modal-layer:not([inert]) ex-add-machine'));
  assert.equal(await capture.evaluate(() => document.activeElement?.textContent?.trim()), 'Add a server');
  assert.equal(await capture.evaluate(() => document.querySelectorAll('ex-machine-home footer button').length), 1);
  yield { name: 'startup-machines-dark-narrow', inspect: ['ex-machine-home', 'ex-title-bar'] };
  await capture.click('[data-machine="server-1"]');
  // It opens at once and gets ready behind the chat. The island says how far it is.
  await capture.waitFor(() => document.querySelector('ex-machine-launch .launch.open') && document.querySelector('ex-start-chat .notice')?.textContent.includes('Connecting'));
  await settleMotion(capture);
  yield { name: 'startup-server-connecting-narrow', inspect: ['ex-start-chat', 'ex-title-island'] };
}
