import assert from 'node:assert/strict';
import { installReport } from '../../../apps/renderer/preview/phone/viewers/reading/report.mjs';

/** Run on the private component preview, under the sequential phone capture mutex. */
export default async function* report(c) {
  const page = '.page:not([inert]) ';
  const next = '[aria-label="Next step"]';
  const prev = '[aria-label="Previous step"]';
  const back = '[aria-label="Back"]';
  const wait = selector => c.waitFor(css => document.querySelector(css), page + selector);
  const settle = async selector => {
    await wait(selector);
    await c.motion.finish();
    await c.waitFor(() => document.querySelectorAll('ex-phone-shell .page').length === 1);
    await c.settle();
  };
  const show = async selector => {
    await wait(selector);
    await c.evaluate(css => document.querySelector(css).scrollIntoView({ block: 'center' }), page + selector);
    await c.settle();
  };
  const click = async selector => {
    await show(selector);
    await c.click(page + selector);
  };
  const checkpoint = async name => {
    await c.settle();
    const meta = await c.evaluate(() => {
      const active = document.querySelector('.page:not([inert])');
      const main = active.querySelector('main');
      const article = main.querySelector('article');
      const images = [...article.querySelectorAll('img')];
      const remote = performance.getEntriesByType('resource').filter(item => item.name.includes('unsafe.invalid'));
      return {
        theme: document.documentElement.dataset.theme, width: innerWidth, height: innerHeight,
        font: getComputedStyle(document.documentElement).fontSize, reduced: matchMedia('(prefers-reduced-motion: reduce)').matches,
        focus: document.activeElement?.dataset.focus, scroll: main.scrollTop,
        overflow: main.scrollWidth - main.clientWidth,
        small: [...main.querySelectorAll('button,summary')].filter(el => el.offsetWidth && (el.offsetWidth < 44 || el.offsetHeight < 44))
          .map(el => el.outerHTML.slice(0, 100)),
        foreign: article.querySelectorAll('a,iframe,script,object,embed,style,link,base,[onclick],[onerror]').length,
        ran: !!window.reportRan, remote: remote.length, images: images.map(img => img.alt),
        local: images.every(img => img.naturalWidth === 720 && img.src.startsWith('data:image/png;base64,')),
        step: article.querySelector('.steps strong')?.textContent,
        animations: article.querySelector('figure')?.getAnimations().length,
      };
    });
    assert.equal(meta.overflow, 0, name);
    assert.deepEqual(meta.small, [], name);
    assert.equal(meta.foreign + meta.remote, 0);
    assert.equal(meta.ran, false);
    assert.ok(meta.local && meta.images.length <= 1);
    if (meta.step) assert.equal(meta.images.length, 1);
    return { name, metadata: meta, inspect: [page + 'main', page + 'article', page + 'figure', page + 'article button', page + 'summary'] };
  };
  await c.viewport(390, 844);
  await c.theme('light');
  await c.reducedMotion(false);
  await c.waitFor(() => document.readyState === 'complete' && document.querySelector('ex-root .preview > nav'));
  await c.settle();
  await c.cdp('Network.enable');
  await c.cdp('Network.setBlockedURLs', { urls: ['*unsafe.invalid*'] });
  await c.evaluate(() => {
    window.history.pushState(null, '', '/phone/tools/11');
    window.dispatchEvent(new window.PopStateEvent('popstate'));
  });
  await settle('[data-tool=artefacts]');
  await c.component('ex-phone', installReport);
  await c.component('ex-phone-shell', shell => shell.nav.open({ screen: 'artefacts', taskId: 11, id: 'search', revision: 6 }));
  await settle('figure img');
  const first = await checkpoint('report-light');
  assert.equal(first.metadata.step, 'Step 1 of 3');
  yield first;
  await c.evaluate(css => document.querySelector(css).focus(), page + prev);
  await c.press('Tab');
  assert.ok(await c.evaluate(css => document.activeElement.matches(css), next));
  yield await checkpoint('keyboard');
  await c.motion.freeze();
  await c.press('Enter');
  await wait('figure.changed');
  await c.motion.seek(70);
  const during = await checkpoint('changing');
  assert.equal(during.metadata.step, 'Step 2 of 3');
  assert.ok(during.metadata.animations);
  yield during;
  await c.press('Enter');
  await wait('figure img[alt^=Cached]');
  await c.reducedMotion(true);
  await c.motion.play();
  await c.theme('dark');
  await c.viewport(320, 640);
  await c.evaluate(() => { document.documentElement.style.fontSize = '125%'; });
  await show('figure');
  const narrow = await checkpoint('interrupted-dark');
  assert.equal(narrow.metadata.step, 'Step 3 of 3');
  assert.equal(narrow.metadata.animations, 0);
  assert.equal(narrow.metadata.width, 320);
  assert.equal(narrow.metadata.font, '20px');
  yield narrow;
  await click(prev);
  const reduced = await checkpoint('reduced');
  assert.equal(reduced.metadata.step, 'Step 2 of 3');
  assert.equal(reduced.metadata.animations, 0);
  yield reduced;
  await click('summary');
  await wait('details[open]');
  await show('details');
  yield await checkpoint('disclosure');
  await show('details + button');
  const savedTop = await c.evaluate(() => document.querySelector('.page:not([inert]) main').scrollTop);
  assert.ok(savedTop > 0);
  await c.click(page + 'details + button');
  await settle('h2 mark');
  assert.equal(await c.evaluate(() => document.querySelector('article mark').textContent), 'Search timings');
  await show('table');
  yield await checkpoint('timings');
  await click('.table + button');
  await settle('article img[alt="Cached query"]');
  await click('[data-focus=copy-reference]');
  assert.equal(await c.component('ex-phone', phone => phone.readingTrial.copied.at(-1)), 'elevenex-artefact:11/search@6?page=notes/method.htm#runs');
  await show('article h2');
  yield await checkpoint('saved-page');
  await click(back);
  await settle('.table');
  await click(back);
  await settle('details[open]');
  await c.waitFor(top => Math.abs(document.querySelector('.page:not([inert]) main').scrollTop - top) <= 1, savedTop);
  await show('figure');
  const returned = await checkpoint('back');
  assert.equal(returned.metadata.step, 'Step 2 of 3');
  yield returned;
  await c.theme('light');
  await c.viewport(390, 844);
  await c.evaluate(() => { document.documentElement.style.fontSize = ''; });
  await click('.inspect button');
  await settle('article > pre');
  const source = await c.component('ex-phone', phone => phone.readingTrial.content);
  assert.equal(await c.evaluate(() => document.querySelector('article pre').textContent), source);
  assert.equal(await c.evaluate(() => document.querySelector('article mark').textContent), '<figure id="filter">');
  yield await checkpoint('exact-source');
  await click('.copy button');
  assert.equal(await c.component('ex-phone', phone => phone.readingTrial.copied.at(-1)), source);
  await click('.inspect button');
  await settle('figure img[alt^=Filtered]');
  await click('.copy button');
  assert.ok(await c.component('ex-phone', phone => phone.readingTrial.copied.at(-1).includes('340 ms')));
  const requests = await c.component('ex-phone', phone => phone.readingTrial.requests);
  assert.ok(requests.every(resource => resource.revision === 6 && resource.id === 'search'));
}
