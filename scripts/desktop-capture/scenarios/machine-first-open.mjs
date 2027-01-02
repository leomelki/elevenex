import assert from 'node:assert/strict';

// Record before input: a probe started after click misses first-use stalls.
async function startProbe(capture) {
  await capture.evaluate(() => {
    const launch = document.querySelector('ex-machine-launch .launch');
    const probe = window.firstOpenProbe = { intervals: [], longFrames: [], workspaceAtOpen: false, done: false };
    let previous;
    const observer = new window.MutationObserver(() => {
      if (launch.classList.contains('open') && probe.opened === undefined) {
        probe.opened = performance.now();
        probe.workspaceAtOpen = !!document.querySelector('ex-machine-workspace ex-app-shell');
      }
    });
    observer.observe(launch, { attributes: true });
    const focused = event => { if (event.target.matches('ex-start-chat textarea')) probe.focused ??= performance.now(); };
    document.addEventListener('focusin', focused);
    const longFrames = new window.PerformanceObserver(list => {
      for (const entry of list.getEntries()) if (entry.startTime >= probe.opened && entry.startTime < probe.opened + 600) {
        probe.longFrames.push({ duration: entry.duration, blockingDuration: entry.blockingDuration });
      }
    });
    longFrames.observe({ type: 'long-animation-frame' });
    const sample = now => {
      if (probe.opened !== undefined && previous !== undefined) probe.intervals.push(now - previous);
      previous = now;
      if (probe.opened === undefined || now - probe.opened < 600) requestAnimationFrame(sample);
      else {
        observer.disconnect(); longFrames.disconnect(); document.removeEventListener('focusin', focused); probe.done = true;
      }
    };
    requestAnimationFrame(sample);
  });
}

async function opening(capture) {
  await capture.waitFor(() => window.firstOpenProbe.done);
  const probe = await capture.evaluate(() => window.firstOpenProbe);
  assert.equal(probe.workspaceAtOpen, true, 'First-use workspace creation precedes launch');
  assert.ok(probe.intervals.length > 0);
  assert.equal(await capture.evaluate(() => document.activeElement.matches('ex-start-chat textarea')), true, 'Writing can begin as soon as it opens');
  // Frame times are diagnostics, not a hardware-independent FPS guarantee.
  return { ...probe, openToFieldMs: Math.round(probe.focused - probe.opened), longestFrameInterval: Math.max(...probe.intervals) };
}

/** Native Electron, production composition, isolated backend replies. */
export default async function* (capture) {
  const flown = () => capture.waitFor(() => !document.querySelector('.launch .faces')?.childElementCount);
  // The first run asks for no machine: its window is there at once, before the engine is.
  await capture.viewport(1100, 820);
  await capture.evaluate(() => { location.href = '/start?standalone&state=connecting'; });
  await capture.waitFor(() => document.querySelector('.launch.open') && document.activeElement?.matches('ex-start-chat textarea'));
  assert.equal(await capture.evaluate(() => document.querySelector('ex-machine-home').checkVisibility({ visibilityProperty: true, opacityProperty: true })), false, 'Home was never on screen');
  assert.match(await capture.evaluate(() => document.querySelector('ex-title-island').textContent), /Getting ready/);
  yield { name: 'first-run', selector: 'ex-start-demo', inspect: ['ex-start-chat', 'ex-title-island'] };
  // Other machines are one step away.
  await capture.click('ex-title-island button'); await capture.waitFor(() => document.querySelector('ex-machine-panel .island-action'));
  await new Promise(done => setTimeout(done, 500));
  yield { name: 'first-run-machines', selector: 'ex-start-demo', inspect: ['ex-machine-panel'] };
  await capture.click('ex-machine-panel .island-action'); await capture.waitFor(() => !document.querySelector('.launch.open')); await flown(); await capture.settle();
  yield { name: 'first-run-home', selector: 'ex-start-demo', inspect: ['ex-machine-home'] };

  for (const theme of ['light', 'dark']) {
    await capture.evaluate(() => { location.href = '/machine-startup'; });
    await capture.waitFor(() => document.querySelector('ex-machine-startup-demo [data-machine="local"]'));
    await capture.theme(theme); await capture.viewport(1100, 820);
    if (theme === 'dark') await capture.component('ex-machine-startup-demo', component => component.platform.ready());
    await capture.settle();
    assert.equal(await capture.evaluate(() => !!document.querySelector('ex-machine-workspace')), false, 'Idle prefetch must not mount a workspace');
    await startProbe(capture);
    await capture.click('[data-machine="local"]');
    const first = await opening(capture);
    await flown();
    if (theme === 'light') {
      // The engine still starts. The message waits in the chat and goes once it can.
      assert.match(await capture.evaluate(() => document.querySelector('ex-start-chat .notice').textContent), /Connecting/);
      yield { name: 'light-opens-before-ready', inspect: ['ex-start-chat', 'ex-title-island'], metadata: first };
      // No render between cancellation and reselection: the prior candidate's
      // DOM can still exist, but its readiness must belong to the new lifetime.
      await capture.component('ex-machine-app', async component => { component.home(); await component.launcher.choose('local'); });
      await capture.component('ex-machine-startup-demo', component => component.platform.ready());
      await capture.waitFor(() => document.querySelector('.launch.open') && document.querySelector('ex-start-place button')); await flown();
    }
    yield { name: `${theme}-first-launch`, inspect: ['ex-machine-workspace', 'ex-title-island'], metadata: first };
    await capture.component('ex-machine-app', component => component.home());
    await flown();
    await startProbe(capture);
    await capture.click('[data-machine="local"]');
    const warm = await opening(capture);
    yield { name: `${theme}-warm-launch`, metadata: warm };

    // Return during motion, then reopen with native keyboard input.
    await capture.component('ex-machine-app', component => component.home());
    await capture.component('ex-machine-app', component => component.launcher.choose('local'));
    await capture.waitFor(() => document.querySelector('.launch.open'));
    await flown();
    await capture.component('ex-machine-app', component => component.home());
    await flown();
    await capture.reducedMotion(true); await capture.viewport(480, 760);
    await capture.evaluate(() => document.querySelector('[data-machine="local"]').focus());
    await capture.press('Enter');
    await capture.waitFor(() => document.querySelector('.launch.open'));
    await flown();
    assert.equal(await capture.evaluate(() => !!document.activeElement?.closest('.launch .pane')), true);
    yield { name: `${theme}-narrow-reduced-launch`, inspect: ['ex-machine-workspace'] };
    await capture.reducedMotion(false);
  }
}
