import assert from 'node:assert/strict';

const nested = '[data-task-id="11"] [data-session-root="101"]';
const footer = 'ex-workspace-navigation footer';
const summary = 'ex-workspace-navigation ex-status-summary';

/** A long list of nested conversations that somebody opened stays where it is through news and a complete re-read. */
export default async function* (capture) {
  await capture.waitFor(() => document.readyState === 'complete');
  await capture.evaluate(() => { if (location.pathname !== '/connected-workspace') location.href = '/connected-workspace'; });
  await capture.waitFor(() => document.querySelector('ex-workspace-navigation ex-task-list'));
  const still = () => capture.waitFor(() => document.getAnimations().every(animation =>
    !Number.isFinite(animation.effect?.getComputedTiming().endTime) || animation.playState !== 'running'));
  const press = async (selector, label) => {
    await capture.waitFor(({ selector, label }) => [...document.querySelectorAll(selector)]
      .some(button => button.textContent.includes(label) && !button.disabled && !button.closest('[inert]')), { selector, label });
    await still();
    await capture.evaluate(({ selector, label }) => [...document.querySelectorAll(selector)]
      .find(button => button.textContent.includes(label)).focus({ preventScroll: true }), { selector, label });
    await capture.press('Enter');
  };
  for (const [theme, width, reduced] of [['light', 1440, false], ['dark', 980, true]]) {
    await capture.theme(theme);
    await capture.viewport(width, 660);
    await capture.reducedMotion(reduced);
    if (theme === 'light') {
      await capture.component('ex-connected-workspace-demo', demo => {
        demo.fixture.nestingScene();
        demo.fixture.manyChildren();
      });
      // Pushed one by one, all of them are known. Read, they come in pages.
      await capture.component('ex-machine-workspace', owner => owner.store.refresh());
      await press(nested + ' > .branch-row > .disclosure', '');
      await press(nested + ' button.child-cap', 'more');
      await press(nested + ' button.earlier', '');
      await capture.waitFor(selector => document.querySelectorAll(selector + ' [data-session-id]').length > 30, nested);
    }
    await still();

    assert.equal(await capture.evaluate(selector => {
      const group = document.querySelector(selector);
      return [...group.querySelectorAll('button')].every(button =>
        button.getBoundingClientRect().right <= group.getBoundingClientRect().right + 0.5);
    }, summary), true, 'Keep all status filters within the sidebar');

    const probe = await capture.component('ex-connected-workspace-demo', async (demo, selector) => {
      const fixture = demo.fixture, original = { tasks: fixture.workspaceTasks, sessions: fixture.workspaceSessions };
      const list = document.querySelector('ex-workspace-navigation .sections');
      const branch = document.querySelector(selector);
      const rows = () => [...branch.querySelectorAll('[data-session-id]')].filter(row => !row.closest('[inert]'));
      list.scrollTop = 120;
      await new Promise(requestAnimationFrame);
      const button = branch.querySelector('button.child-cap');
      button.focus({ preventScroll: true });
      const before = rows().map(row => [row, row.getBoundingClientRect().y]), { scrollTop, scrollHeight } = list;
      const violations = new Set(), reads = [];
      const delayed = () => new Promise(resolve => setTimeout(resolve, 200));
      fixture.workspaceTasks = async (...args) => { await delayed(); return original.tasks(...args); };
      fixture.workspaceSessions = async (scope, query) => { reads.push(query); await delayed(); return original.sessions(scope, query); };
      try {
        for (const news of [
          () => fixture.liveSessionStatus(102, fixture.rows.sessions.find(row => row.id === 102).status === 'done' ? 'review' : 'done'),
          () => fixture.rows.announce({ reset: true }),
        ]) {
          news();
          const start = performance.now();
          do {
            await new Promise(requestAnimationFrame);
            if (branch.querySelector('[role="status"], [role="alert"]')) violations.add('loading or error flashed');
            if (document.activeElement !== button) violations.add('focus changed');
            const current = rows();
            if (current.length !== before.length || before.some(([row, y], index) =>
              row !== current[index] || Math.abs(row.getBoundingClientRect().y - y) > 0.5)) violations.add('child rows moved or remounted');
            if (list.scrollHeight !== scrollHeight || list.scrollTop !== scrollTop) violations.add(`sidebar scroll changed: ${scrollTop} of ${scrollHeight} to ${list.scrollTop} of ${list.scrollHeight}`);
          } while (performance.now() - start < 700);
        }
        return { rows: before.length, reads, scrollTop, violations: [...violations] };
      } finally { fixture.workspaceTasks = original.tasks; fixture.workspaceSessions = original.sessions; }
    }, nested);
    assert.deepEqual(probe.reads.map(({ view, parentSessionId, limit }) => [view, parentSessionId, limit]), [['children', 101, 40]], JSON.stringify(probe));
    assert.ok(probe.scrollTop > 0, 'Exercise a scrolled sidebar');
    assert.deepEqual(probe.violations, []);
    yield { name: theme + '-nested-list-stable', inspect: [nested, summary, footer], metadata: probe };
  }
}
