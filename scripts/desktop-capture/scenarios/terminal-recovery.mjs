import assert from 'node:assert/strict';

/** The real terminal on the preview's engine: what stays in place while it prints, loses its connection and ends. */
export default async function* (capture) {
  const engine = (work, data) => capture.component('ex-terminal-stream-demo', work, data);
  const counts = () => engine(({ platform }) => ({ created: platform.created.length, views: platform.views.length, typed: platform.typed(),
    resizes: platform.views.flatMap(view => view.heard).filter(message => message.type === 'resize').length }));
  const typed = text => capture.waitFor(text => window.ng.getComponent(document.querySelector('ex-terminal-stream-demo')).platform.typed() === text, text);
  const writable = () => capture.waitFor(() => window.ng?.getComponent && document.querySelector('ex-task-terminal') &&
    window.ng.getComponent(document.querySelector('ex-task-terminal')).attached?.connection?.writable);
  const shows = text => capture.waitFor(text => {
    const { active } = window.ng.getComponent(document.querySelector('ex-task-terminal')).attached.surface.terminal.buffer;
    return Array.from({ length: active.length }, (_, row) => active.getLine(row).translateToString(true)).join('\n').includes(text);
  }, text);
  const geometry = () => capture.evaluate(() => {
    const { x, y, width, height } = document.querySelector('.surface').getBoundingClientRect();
    return { x, y, width, height };
  });
  const kept = () => capture.component('ex-task-terminal', component =>
    component.attached.surface.terminal.element === component.captureNode && document.activeElement === component.captureFocus);
  for (const theme of ['light', 'dark']) {
    const narrow = theme === 'dark';
    await capture.evaluate(() => { location.href = '/terminal-stream'; });
    await capture.theme(theme);
    await capture.reducedMotion(narrow);
    await capture.viewport(narrow ? 360 : 900, 600);
    await writable();
    await capture.settle();
    const place = await geometry();
    await capture.click('.surface .xterm');
    await capture.component('ex-task-terminal', component => {
      component.captureNode = component.attached.surface.terminal.element;
      component.captureFocus = document.activeElement;
      if (!component.captureNode.contains(component.captureFocus)) throw new Error('A click must focus the terminal');
    });

    // Its row changes all the time while a program prints. The screen and the focus stay.
    for (let index = 1; index <= 8; index++)
      await engine(({ platform }, index) => { platform.update(1, { title: 'step ' + index, status: 'running' }); platform.print(`\r\nstep ${index}`); }, index);
    await shows('step 8');
    assert.equal(await kept(), true);
    await capture.press('a');
    await typed('a');
    const before = await counts();
    assert.equal(before.views, 1);
    yield { name: `${theme}-printing`, selector: 'ex-task-terminal', metadata: before };

    // The connection breaks with a key on its way. Output goes on, and the key is not sent again.
    await engine(({ platform }) => { platform.reads = false; });
    await capture.press('b');
    await typed('ab');
    await engine(({ platform }) => { platform.reachable = false; platform.lose(); platform.print('\r\nwhile away'); platform.reads = true; });
    await capture.waitFor(() => document.querySelector('.connection-notice'));
    assert.match(await capture.evaluate(() => document.querySelector('.connection-notice').textContent), /Reconnecting/);
    assert.deepEqual(await geometry(), place, 'the notice moves nothing');
    const tried = (await counts()).views;
    yield { name: `${theme}-reconnecting`, selector: 'ex-task-terminal', inspect: ['.surface', '.connection-notice'] };
    await engine(({ platform }) => { platform.reachable = true; });
    await writable();
    await shows('while away');
    await capture.waitFor(() => !document.querySelector('.connection-notice'));
    assert.equal(await kept(), true);
    await capture.press('c');
    await typed('abc');
    const after = await counts();
    assert(tried > before.views && after.views > tried, 'it is tried again until it works');
    assert.equal(after.created, 1);
    assert.deepEqual(await geometry(), place);
    yield { name: `${theme}-connected-again`, selector: 'ex-task-terminal', metadata: after };

    // The program ends. Its output stays, and nothing tries to reach it any more.
    await engine(({ platform }) => platform.update(1, { alive: false, status: 'exited', exitCode: 7 }));
    await capture.waitFor(() => document.querySelector('ex-task-terminal')?.textContent.includes('code 7'));
    await capture.waitFor(() => !document.querySelector('ex-fold')?.getAnimations({ subtree: true }).some(animation => animation.playState === 'running'));
    await capture.settle();
    const ended = await counts();
    await capture.press('d');
    await capture.evaluate(async () => { for (const end = performance.now() + 1200; performance.now() < end;) await new Promise(requestAnimationFrame); });
    const later = await counts();
    assert.equal(later.views, ended.views, 'an ended program is not connected again and again');
    assert.equal(later.typed, 'abc');
    assert.equal(later.created, 1);
    await shows('while away');
    yield { name: `${theme}-ended`, selector: 'ex-task-terminal', metadata: later };
  }
}
