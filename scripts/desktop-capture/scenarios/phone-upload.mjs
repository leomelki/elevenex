import assert from 'node:assert/strict';
import { installViewers } from '../../../apps/renderer/preview/phone/viewers/capture-fixture.mjs';
import { installChooser } from '../../../apps/renderer/preview/phone/viewers/upload/fixture.mjs';

export default async function* phoneUpload(c) {
  const page = '.page:not([inert]) ';
  const input = page + 'ex-phone-upload input[type=file]', share = page + '[data-focus=share-files]';
  const wait = selector => c.waitFor(css => !!document.querySelector(css), selector);
  const click = async selector => {
    await wait(selector + ':enabled');
    await c.motion.finish();
    await c.settle();
    await c.click(selector);
  };
  const frame = async name => {
    await c.motion.finish();
    await c.settle();
    const metadata = await c.evaluate(() => {
      const review = document.querySelector('ex-phone-upload');
      const clipped = [document.body, review, ...review.querySelectorAll('section, li, bdi, button, strong')]
        .filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.localName);
      const tiny = [...review.querySelectorAll('input, button')].filter(el => el.offsetHeight < 44 || el.offsetWidth < 44).length;
      return { clipped, tiny, width: innerWidth, theme: document.documentElement.dataset.theme,
        reduced: matchMedia('(prefers-reduced-motion: reduce)').matches, focus: document.activeElement?.localName };
    });
    assert.deepEqual(metadata.clipped, []);
    assert.equal(metadata.tiny, 0);
    return { name, metadata, inspect: ['ex-phone-upload', 'ex-phone-upload input', 'ex-phone-upload button', 'progress'] };
  };
  const steps = () => c.component('ex-phone', phone => phone.trial.steps);
  const select = async bad => c.evaluate((css, bad) => {
    const files = new window.DataTransfer(), picker = document.querySelector(css);
    files.items.add(new window.File([new Uint8Array(50000)], bad ? 'bad:name.txt' : 'Receipt for January.txt'));
    if (!bad) files.items.add(new window.File(['notes'], 'Notes.txt'));
    picker.files = files.files;
    picker.dispatchEvent(new window.Event('change', { bubbles: true }));
  }, input, bad);
  await c.viewport(390, 844);
  await c.theme('light');
  await c.reducedMotion(false);
  await c.waitFor(() => document.readyState === 'complete' && document.querySelector('ex-root .preview > nav'));
  await c.settle();
  await c.evaluate(() => {
    window.history.pushState(null, '', '/phone/tools/11');
    window.dispatchEvent(new window.PopStateEvent('popstate'));
  });
  await wait(page + '[data-tool=browser]');
  // This trial never requests a page picture. The shared viewer fixture only
  // needs a decodable placeholder for its unused artefact catalog.
  const png = await c.evaluate(() => document.createElement('canvas').toDataURL().split(',')[1]);
  await c.component('ex-phone', installViewers, { png, h264: '' });
  await c.component('ex-phone', installChooser);
  await click(page + '[data-tool=browser]');
  const tab = await c.component('ex-phone', phone => phone.trial.first);
  await click(page + '[data-focus="viewer-tab-' + tab + '"]');
  await wait(input + ':enabled');
  await wait(share + ':disabled');
  await c.hover(input);
  yield await frame('request');
  await select(true);
  await wait('ex-phone-upload [role=alert]');
  yield await frame('invalid-name');
  await select(false);
  await wait(share + ':enabled');
  await c.evaluate(css => document.querySelector(css).focus(), input);
  await c.press('Tab');
  await c.waitFor(css => document.activeElement.matches(css), share);
  yield await frame('review');
  assert.deepEqual(await steps(), ['check']);
  await c.theme('dark');
  await c.viewport(320, 640);
  await c.reducedMotion(true);
  await c.evaluate(() => { document.documentElement.style.fontSize = '20px'; });
  await c.evaluate(css => document.querySelector(css).scrollIntoView({ block: 'nearest' }), share);
  yield await frame('narrow-keyboard');
  assert.deepEqual(await steps(), ['check']);
  await c.press('Enter');
  await c.waitFor(() => document.querySelector('progress')?.value === 49152);
  yield await frame('progress');
  await c.component('ex-phone', phone => phone.trial.reject());
  await wait('ex-phone-upload [role=alert]');
  yield await frame('interrupted');
  assert.deepEqual(await steps(), ['check', 'verify', 'upload-start', 'upload-chunk', 'upload-chunk']);
  assert.equal(await c.evaluate(() => /Notes.txt|Receipt for January/.test(JSON.stringify([window.history.state, window.localStorage]))), false);
}
