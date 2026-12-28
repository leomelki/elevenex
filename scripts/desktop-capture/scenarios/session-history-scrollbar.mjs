import assert from 'node:assert/strict';

export default async function* (capture) {
  const demo = (fn) => capture.component('ex-connected-workspace-demo', fn);
  const chat = (fn) => capture.component('ex-session-chat', fn);
  const wheel = (point, deltaY) => capture.cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', ...point, deltaX: 0, deltaY });
  const holdPage = async (direction) => {
    await demo(owner => owner.fixture.chat.holdReads(true));
    // A page that was read ahead would be there at once.
    await chat(owner => owner.store.earlier.clear());
    const distance = direction === 'before' ? -120 : 120;
    const point = await capture.evaluate(direction => {
      const viewport = document.querySelector('ex-chat-scroll .viewport');
      viewport.scrollTop = direction === 'before' ? 170 : viewport.scrollHeight - viewport.clientHeight - 170;
      const r = viewport.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }, direction);
    await wheel(point, distance);
    await capture.waitFor(direction => {
      const owner = window.ng.getComponent(document.querySelector('ex-session-chat'));
      const viewport = document.querySelector('ex-chat-scroll .viewport');
      const gap = direction === 'before' ? viewport.scrollTop : viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
      return owner.store.historyLoading() && Math.abs(gap - 50) < 1;
    }, direction);
    await capture.settle();
    return point;
  };
  const measurePage = async () => {
    const samples = await demo(async owner => {
      const viewport = document.querySelector('ex-chat-scroll .viewport');
      const composer = document.querySelector('ex-composer');
      const store = window.ng.getComponent(document.querySelector('ex-session-chat')).store;
      const bounds = viewport.getBoundingClientRect();
      const row = [...viewport.querySelectorAll('[data-chat-row]')].find(el =>
        el.getBoundingClientRect().top > bounds.top && el.getBoundingClientRect().top < bounds.bottom);
      const sample = () => ({
        row: row.getBoundingClientRect().top - bounds.top, connected: row.isConnected,
        width: viewport.clientWidth, composerTop: composer.getBoundingClientRect().top,
        pending: store.historyLoading(),
        extent: viewport.scrollHeight,
        offset: viewport.scrollTop,
      });
      const frames = [sample()];
      owner.fixture.chat.holdReads(false);
      for (let i = 0; i < 42; i++) {
        await new Promise(requestAnimationFrame);
        frames.push(sample());
      }
      return frames;
    });
    const rowShift = Math.max(...samples.map(sample => Math.abs(sample.row - samples[0].row)));
    assert.ok(samples.every(sample => sample.connected) && rowShift <= 1, `Visible reply moved ${rowShift}px`);
    assert.ok(samples.every(sample => sample.width === samples[0].width && sample.composerTop === samples[0].composerTop),
      'Paging changed the reading width or composer position');
    const painted = samples.filter(sample => !sample.pending);
    assert.ok(painted.length > 1 && painted.every(sample =>
      sample.extent === painted[0].extent && sample.offset === painted[0].offset),
    'The scrollbar continued moving after the new history window rendered');
    return { rowShift, samples };
  };

  for (const theme of ['light', 'dark']) {
    const reduced = theme === 'dark';
    await capture.evaluate(theme => { location.href = '/connected-workspace?captureTheme=' + theme; }, theme);
    await capture.waitFor(theme => location.search === '?captureTheme=' + theme &&
      document.querySelector('ex-machine-workspace ex-task-list'), theme);
    await capture.theme(theme);
    await capture.viewport(theme === 'light' ? 1440 : 1000, 900);
    await capture.reducedMotion(reduced);
    await demo(async owner => {
      owner.fixture.chat.scenario('new', 101);
      const result = await owner.fixture.chat.read({ taskId: 11, sessionId: 101, requestId: window.crypto.randomUUID() });
      const base = { timestamp: '2026-11-17T10:00:00Z', toolId: null, toolName: null, toolKind: null, input: '', error: false, truncated: false };
      owner.fixture.chat.seed(101, { state: result.value.state, items: Array.from({ length: 250 }, (_, i) => [
        { ...base, id: 'prompt-' + i, kind: 'user', text: 'Request ' + i },
        { ...base, id: 'answer-' + i, kind: 'assistant', text: ('Reply ' + i + '. This answer stays in place as the conversation window changes.\n\n').repeat(i % 8 + 1) },
      ]).flat() });
    });
    await capture.component('ex-machine-workspace', owner => owner.store.selectSession({ taskId: '11', sessionId: '101' }));
    await capture.waitFor(() => document.querySelector('[data-chat-row="answer-249"]'));

    const idlePosition = () => capture.evaluate(() => {
      const viewport = document.querySelector('ex-chat-scroll .viewport');
      const rail = document.querySelector('ex-turn-nav .markers');
      const sidebar = document.querySelector('ex-workspace-navigation .sections');
      return {
        offset: viewport.scrollTop,
        height: viewport.scrollHeight,
        railOffset: rail.scrollTop,
        railHeight: rail.scrollHeight,
        marker: rail.querySelector('[aria-current]')?.id,
        sidebarOffset: sidebar.scrollTop,
        sidebarHeight: sidebar.scrollHeight,
        revision: window.ng.getComponent(document.querySelector('ex-session-chat')).store.windowRevision(),
      };
    });
    const wheelPoint = await capture.evaluate(() => {
      const view = document.querySelector('ex-chat-scroll .viewport');
      view.scrollTop = 320;
      const r = view.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    await capture.waitFor(() => {
      const rail = document.querySelector('ex-turn-nav .markers');
      return Number(rail.querySelector('[aria-current]')?.getAttribute('aria-posinset')) < 5;
    });
    const idle = await idlePosition();
    for (let i = 0; i < 10; i++) await wheel(wheelPoint, i < 5 ? -48 : 48);
    const during = await idlePosition();
    assert.deepEqual({ ...during, offset: idle.offset }, idle, 'Scrolling moved a rail or repaged the transcript before the gesture ended');
    await capture.settle();
    assert.ok(await chat(owner => !owner.store.historical()), 'Reversal near the older edge replaced the latest window');
    yield { name: theme + '-stable-during-wheel-reversal', inspect: ['ex-chat-scroll .viewport', 'ex-turn-nav', 'ex-task-list'] };

    await holdPage('before');
    await capture.evaluate(() => document.querySelector('ex-chat-scroll .viewport').focus({ preventScroll: true }));
    await capture.press('End');
    await capture.waitFor(() => {
      const viewport = document.querySelector('ex-chat-scroll .viewport');
      const owner = window.ng.getComponent(document.querySelector('ex-session-chat'));
      return !owner.store.historyLoading() && viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop < 1;
    });
    await demo(owner => owner.fixture.chat.holdReads(false));
    assert.equal(await chat(owner => owner.store.items().at(-1)?.id), 'answer-249', 'A stalled page evicted the reply after End');
    assert.equal(await chat(owner => owner.store.next()), null, 'A cancelled page replaced the live edge');

    // Pages are added until the window is full. Then each one takes the place of others.
    const through = async (direction, done) => {
      for (let pages = 1; pages <= 6; pages++) {
        await holdPage(direction);
        const measured = await measurePage();
        if (await chat(done)) return { ...measured, pages };
      }
      throw new Error('The window never reached its other end: ' + direction);
    };
    const older = await through('before', owner => !!owner.store.next());
    yield { name: theme + '-older-page', inspect: ['ex-chat-scroll .viewport', 'ex-composer'], metadata: older };

    const following = await through('following', owner => owner.store.next() === null);
    yield { name: theme + '-following-page', inspect: ['ex-chat-scroll .viewport', 'ex-composer'], metadata: following };

    const point = await holdPage('before');
    const anchor = await capture.evaluate(() => {
      const viewport = document.querySelector('ex-chat-scroll .viewport');
      const bounds = viewport.getBoundingClientRect();
      const row = [...viewport.querySelectorAll('[data-chat-row]')].find(el =>
        el.getBoundingClientRect().top > bounds.top && el.getBoundingClientRect().top < bounds.bottom);
      window.ng.getComponent(document.querySelector('ex-connected-workspace-demo')).fixture.chat.holdReads(false);
      return { id: row.getAttribute('data-chat-row'), top: row.getBoundingClientRect().top };
    });
    await capture.waitFor(() => !window.ng.getComponent(document.querySelector('ex-session-chat')).store.historyLoading());
    await wheel(point, -38);
    await capture.settle();
    const top = await capture.evaluate(id => document.querySelector(`[data-chat-row="${id}"]`).getBoundingClientRect().top, anchor.id);
    assert.ok(Math.abs(top - anchor.top - 38) <= 1, `The second wheel gesture moved the reply ${top - anchor.top}px instead of 38px`);
    yield { name: theme + '-continued-wheel', inspect: ['ex-chat-scroll .viewport', 'ex-composer'],
      metadata: { rowTravel: top - anchor.top } };
  }
}
