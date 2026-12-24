import assert from 'node:assert/strict';

async function settleMotion(capture) {
  await capture.settle();
  await capture.motion.finish();
}
const title = '.ex-modal-layer:not([inert]) #engine-upload-title';

/**
 * A server that cannot download its engine asks before anything is uploaded from
 * this computer, then shows the upload as its own step.
 * Production composition with the isolated preview platform adapter.
 */
export default async function* (capture) {
  await capture.evaluate(() => { location.href = '/machine-startup'; });
  await capture.waitFor(() => document.querySelector('ex-machine-app ex-machine-home [data-machine="local"]'));
  await capture.viewport(1100, 820);
  await capture.theme('light');
  const hostId = await capture.component('ex-machine-app', async component => {
    const host = await component.connection.addHost({ name: 'Gaming PC', host: 'pc' });
    await component.launcher.choose(host.id);
    return host.id;
  });
  await capture.component('ex-machine-startup-demo', component => component.platform.needsEngineUpload());
  await capture.waitFor(selector => document.querySelector(selector), title);
  await settleMotion(capture);
  assert.equal(await capture.evaluate(() => !!document.activeElement?.closest('.ex-modal-layer')), true);
  yield { name: 'choice-light', inspect: ['.ex-modal-layer section[role="dialog"]'] };
  await capture.theme('dark');
  await capture.viewport(480, 720);
  await settleMotion(capture);
  yield { name: 'choice-dark-narrow', inspect: ['.ex-modal-layer section[role="dialog"]'] };

  await capture.viewport(1100, 820);
  await settleMotion(capture);
  await capture.click('.ex-modal-layer:not([inert]) .update-actions button:last-child');
  await capture.waitFor(selector => !document.querySelector(selector), title);
  await capture.component('ex-machine-startup-demo', component => component.platform.transferEngine('upload', 0.4, true));
  await capture.waitFor(id => /Uploading the engine/i.test(document.querySelector(`[data-machine="${id}"]`)?.textContent ?? ''), hostId);
  await settleMotion(capture);
  yield { name: 'uploading-dark', inspect: [`[data-machine="${hostId}"]`] };
  await capture.theme('light');
  await settleMotion(capture);
  yield { name: 'uploading-light', inspect: [`[data-machine="${hostId}"]`] };
}
