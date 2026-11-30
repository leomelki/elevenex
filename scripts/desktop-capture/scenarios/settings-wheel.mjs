import assert from 'node:assert/strict';

// A wheel reversal must take over a native smooth section jump on the first input.
export default async function* (capture) {
  for (const theme of ['light', 'dark']) {
    const narrow = theme === 'dark';
    await capture.viewport(narrow ? 650 : 1120, 730);
    await capture.theme(theme);
    await capture.reducedMotion(narrow);
    await capture.evaluate(theme => { location.href = '/project-settings?wheel=' + theme; }, theme);
    await capture.waitFor(theme => location.search === '?wheel=' + theme && document.querySelector('.sheet .scroll'), theme);
    await capture.motion.finish();
    await capture.settle();

    const button = narrow ? '.sheet .tab' : '.sheet .nav-item';
    const first = button + ':first-of-type';
    const last = button + ':last-of-type';
    const { x, y, height, start } = await capture.evaluate(() => {
      const scroll = document.querySelector('.sheet .scroll');
      const box = scroll.getBoundingClientRect();
      return { x: box.left + 12, y: box.top + box.height / 2, height: scroll.scrollHeight, start: scroll.scrollTop };
    });
    const wheel = deltaY => capture.cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY });
    await capture.click(last);
    await capture.waitFor(start => document.querySelector('.sheet .scroll').scrollTop > start + 1, start);
    await wheel(-height);
    await capture.waitFor(first => document.querySelector('.sheet .scroll').scrollTop < 1 &&
      document.querySelector(first).getAttribute('aria-current') === 'true', first);
    await wheel(height);
    await capture.waitFor(last => document.querySelector(last).getAttribute('aria-current') === 'true', last);
    assert.ok(await capture.evaluate(last => document.activeElement === document.querySelector(last), last));
    if (narrow) {
      await capture.press('Home');
      await capture.waitFor(first => document.activeElement === document.querySelector(first) &&
        document.querySelector(first).getAttribute('aria-current') === 'true', first);
    }
    yield { name: theme + '-manual-navigation', selector: '.sheet', inspect: [button + '[aria-current]'] };

    await capture.press('Escape');
    await capture.waitFor(() => !document.querySelector('.sheet'));
    await capture.click('#add-repository');
    await capture.waitFor(button => document.querySelector(button + '[aria-current]')?.textContent.includes('Repositories'), button);
    yield { name: theme + '-reopened', selector: '.sheet', inspect: [button + '[aria-current]'] };
  }
}
