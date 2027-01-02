import assert from 'node:assert/strict';

/** Exercise the real SSH recovery UI with the preview provider. Never run or copy the command to the OS. */
export default async function* (capture) {
  await capture.evaluate(() => { location.href = '/machine-startup?standalone'; });
  await capture.waitFor(() => document.querySelector('ex-machine-home [data-machine="local"]'));
  await capture.viewport(960, 720);
  await capture.theme('dark');
  await capture.component('ex-machine-app', async app => {
    const host = await app.connection.addHost({ name: 'Build server', host: 'leopc' });
    await app.launcher.choose(host.id);
  });
  await capture.component('ex-machine-startup-demo', demo => {
    demo.platform.blockSmartAppControl();
    demo.platform.writeClipboardText = async text => {
      if (text !== document.querySelector('ex-smart-app-control-dialog pre')?.textContent) throw new Error('Unexpected text');
    };
  });
  const card = '[data-machine="server-1"]';
  const dialog = 'ex-smart-app-control-dialog';
  await capture.waitFor(selector => document.querySelector(selector)?.getAttribute('aria-label')?.includes('Review'), card);
  await capture.motion.finish();
  // It opens by itself for whoever just asked for the machine, and later from the card.
  await capture.waitFor(selector => document.querySelector(selector), dialog);
  await capture.motion.finish();
  await capture.press('Escape');
  await capture.waitFor(selector => !document.querySelector(selector), dialog);
  await capture.motion.finish();
  assert.match(await capture.evaluate(() => document.querySelector('ex-start-chat .notice').textContent), /Blocked by Smart App Control/);
  yield { name: 'windows-block-in-the-chat', inspect: ['ex-start-chat .notice', 'ex-title-island'] };
  await capture.component('ex-machine-app', app => app.home()); await capture.motion.finish();
  yield { name: 'windows-block', inspect: [card] };
  await capture.click(card);
  await capture.waitFor(selector => document.querySelector(selector), dialog);
  await capture.motion.finish();
  await capture.settle();
  await capture.waitFor(() => document.activeElement?.tagName === 'SUMMARY');
  yield { name: 'review-dark', inspect: [dialog, 'summary'] };
  await capture.press('Enter');
  await capture.waitFor(() => document.querySelector('ex-smart-app-control-dialog details[open]'));
  await capture.press('Tab');
  await capture.press('Enter');
  await capture.waitFor(() => document.querySelector('ex-smart-app-control-dialog button')?.textContent.includes('Copied'));
  yield { name: 'command-dark', inspect: [dialog, 'pre'] };
  await capture.press('Escape');
  await capture.waitFor(selector => !document.querySelector(selector), dialog);
  assert.ok(await capture.evaluate(selector => document.activeElement?.matches(selector), card));
  await capture.theme('light');
  await capture.reducedMotion(true);
  await capture.viewport(440, 640);
  await capture.component('ex-machine-startup-demo', demo => {
    demo.platform.writeClipboardText = async () => { throw new Error('Clipboard busy'); };
  });
  await capture.press('Enter');
  await capture.waitFor(selector => document.querySelector(selector), dialog);
  await capture.click(dialog + ' summary');
  await capture.click(dialog + ' .toolbar button');
  await capture.waitFor(() => document.querySelector('ex-smart-app-control-dialog [role=alert]'));
  assert.ok(await capture.evaluate(selector => {
    const el = document.querySelector(selector);
    return el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().width <= innerWidth;
  }, dialog));
  yield { name: 'clipboard-narrow-light', inspect: [dialog, 'pre', 'footer'] };
  await capture.click(dialog + ' footer button:last-child');
  await capture.waitFor(() => document.querySelector('ex-machine-launch .launch.open') && document.querySelector('ex-start-chat .notice')?.textContent.includes('Connecting'));
  yield { name: 'retrying', inspect: ['ex-start-chat .notice', 'ex-title-island'] };
  await capture.viewport(1060, 720);
  await capture.component('ex-machine-startup-demo', demo => demo.platform.ready());
  await capture.waitFor(() => document.querySelector('ex-machine-launch .launch.open'));
  await capture.component('ex-machine-startup-demo', demo => demo.platform.blockSmartAppControl());
  await capture.waitFor(() => document.querySelector('ex-title-island .island-news')?.textContent.includes('Blocked by Windows'));
  await capture.click('ex-machine-app ex-title-island .trigger');
  await capture.waitFor(() => document.querySelector('ex-machine-panel .reach-panel button'));
  await capture.click('ex-machine-panel .reach-panel button');
  await capture.waitFor(selector => document.querySelector(selector), dialog);
  yield { name: 'workspace-review', inspect: [dialog] };
  await capture.component('ex-machine-startup-demo', demo => demo.platform.ready());
  await capture.waitFor(selector => !document.querySelector(selector), dialog);
}
