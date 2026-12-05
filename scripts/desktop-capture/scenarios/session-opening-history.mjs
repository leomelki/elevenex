import assert from 'node:assert/strict';

/** Reproduce six turns with many short tool receipts and a still-running tail. */
export default async function* (capture) {
  await capture.waitFor(() => document.querySelector('ex-root router-outlet'));
  const select = id => capture.component('ex-machine-workspace', (owner, id) =>
    owner.store.selectSession({ taskId: '11', sessionId: id }), id);
  const transfer = () => capture.component('ex-connected-workspace-demo', owner => owner.fixture.chat.lastOpening);
  const snapshot = () => capture.evaluate(() => {
    const owner = window.ng.getComponent(document.querySelector('ex-session-chat'));
    const viewport = document.querySelector('ex-chat-scroll .viewport');
    return {
      prompts: [...viewport.querySelectorAll('[data-user-message]')].map(node => node.dataset.userMessage),
      records: owner.store.items().length, before: owner.store.before(), running: owner.store.running(),
      gap: Math.abs(viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop),
      confirming: owner.store.confirmingLiveState(),
      answer: owner.store.exchanges().at(-1)?.answer,
    };
  });
  for (const theme of ['light', 'dark']) {
    await capture.evaluate(theme => {
      const path = '/connected-workspace?opening=' + theme;
      if (location.pathname + location.search !== path) location.href = path;
    }, theme);
    await capture.waitFor(theme => location.search === '?opening=' + theme && document.querySelector('ex-machine-workspace ex-task-list'), theme);
    await capture.theme(theme);
    await capture.viewport(theme === 'light' ? 1440 : 1000, 900);
    await capture.reducedMotion(theme === 'dark');
    await capture.component('ex-connected-workspace-demo', async owner => {
      const fixture = owner.fixture.chat;
      fixture.scenario('new', 101);
      const source = await fixture.read({ taskId: 11, sessionId: 101, requestId: window.crypto.randomUUID() });
      const base = { timestamp: new Date(Date.now() - 180_000).toISOString(), toolId: null, toolName: null, toolKind: null, input: '', error: false, truncated: false };
      const prompts = ['Check the session history', 'Review the proposed changes', 'Check the event ordering',
        'Verify the saved replies', 'Review the test results', 'Heads-up on two small hunks in your area'];
      const items = [80, 2, 31, 24, 51, 216].flatMap((calls, turn) => [
        { ...base, id: 'prompt-' + turn, kind: 'user', text: prompts[turn] },
        ...Array.from({ length: calls }, (_, i) => {
          const toolId = 'inspect-' + turn + '-' + i;
          return [
            { ...base, id: toolId, toolId, toolKind: 'read', toolName: 'Read', kind: 'tool_use', text: '', input: '{"path":"src/chat.ts"}' },
            { ...base, id: toolId + '-result', toolId, kind: 'tool_result', text: 'Read the requested lines.' },
          ];
        }).flat(),
        { ...base, id: 'reply-' + turn, kind: 'assistant', text: turn === 5 ? 'Checking both changes.' : 'The checks passed.' },
      ]);
      fixture.seed(101, { items, state: { ...source.value.state, phase: 'running', canInterrupt: true, activePromptId: 'prompt-5' } });
    });
    await select('101');
    await capture.waitFor(() => document.querySelector('[data-chat-row="reply-5"]'));
    const cold = await snapshot();
    assert.deepEqual(cold.prompts, Array.from({ length: 6 }, (_, index) => 'prompt-' + index));
    assert.equal(cold.before, null);
    assert.ok(cold.running && cold.records === 820 && cold.gap <= 1);
    yield { name: theme + '-running-opening', inspect: ['ex-chat-scroll .viewport', 'ex-composer'], metadata: cold };
    await select('102');
    await capture.waitFor(() => document.querySelector('ex-composer'));
    await capture.component('ex-connected-workspace-demo', owner => owner.fixture.chat.holdReads(true));
    await select('101');
    const cached = await snapshot();
    assert.deepEqual(cached.prompts, cold.prompts);
    assert.ok(cached.confirming && cached.gap <= 1);
    const viewport = 'ex-chat-scroll .viewport';
    await capture.evaluate(() => document.querySelector('ex-chat-scroll .viewport').focus({ preventScroll: true }));
    await capture.press('Home', 2);
    await capture.waitFor(() => document.querySelector('ex-chat-scroll .viewport').scrollTop <= 1);
    await capture.component('ex-connected-workspace-demo', owner => owner.fixture.chat.holdReads(false));
    await capture.waitFor(() => !window.ng.getComponent(document.querySelector('ex-session-chat')).store.confirmingLiveState());
    assert.ok(await capture.evaluate(() => document.querySelector('ex-chat-scroll .viewport').scrollTop <= 1));
    const unchanged = await transfer();
    assert.ok(unchanged.validatorBytes > 0 && unchanged.validatorBytes <= 4096);
    assert.deepEqual([unchanged.rows, unchanged.reused, unchanged.appended], [0, 820, 0]);
    yield { name: theme + '-cached-start', inspect: [viewport, '[data-user-message="prompt-0"]'], metadata: { cached, unchanged } };

    for (const transition of ['continued', 'finished', 'started']) {
      await select('102');
      await capture.component('ex-connected-workspace-demo', async (owner, transition) => {
        const fixture = owner.fixture.chat;
        const source = await fixture.read({ taskId: 11, sessionId: 101, requestId: window.crypto.randomUUID(), opening: true });
        const rows = [...source.value.items];
        const state = { ...source.value.state };
        const last = rows.at(-1);
        if (transition === 'continued') rows[rows.length - 1] = { ...last, text: last.text + ' Almost done.' };
        if (transition === 'finished') {
          const index = rows.findIndex(row => row.id === 'prompt-5');
          rows.splice(index, rows.length - index, { ...rows[index], completedTurn: { endId: last.id, revision: 'a'.repeat(64),
            beforeReply: 432, total: 432, counts: { read: 216 }, failures: 0, reply: [{ ...last, text: 'Both changes passed.' }] } });
          state.phase = 'idle'; state.canInterrupt = false; delete state.activePromptId;
        }
        if (transition === 'started') {
          const user = { ...rows[0], id: 'next-prompt', text: 'Check the next change.' };
          rows.push(user, { ...user, kind: 'assistant', id: 'next-reply', text: 'Checking the next change.' });
          state.phase = 'running'; state.canInterrupt = true; state.activePromptId = user.id;
        }
        fixture.seed(101, { items: rows, state }); fixture.holdReads(true);
      }, transition);
      await select('101');
      await capture.waitFor(() => window.ng.getComponent(document.querySelector('ex-session-chat')).store.confirmingLiveState());
      if (transition === 'continued') await capture.fill('ex-composer textarea', 'Keep my draft while the reply continues');
      const after = await capture.component('ex-connected-workspace-demo', async (owner, transition) => {
        const root = document.querySelector('ex-session-chat');
        const reader = root.querySelector('ex-chat-scroll .viewport'), anchor = root.querySelector('[data-user-message="prompt-2"]');
        const composer = root.querySelector('ex-composer'), editor = composer.querySelector('textarea');
        if (transition === 'finished') {
          reader.scrollTop += anchor.getBoundingClientRect().top - reader.getBoundingClientRect().top - 40;
          reader.dispatchEvent(new window.Event('scroll'));
          await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame);
        }
        const top = anchor.getBoundingClientRect().top;
        const focused = document.activeElement === editor;
        owner.fixture.chat.holdReads(false);
        while (window.ng.getComponent(root).store.confirmingLiveState()) await new Promise(requestAnimationFrame);
        await new Promise(requestAnimationFrame);
        return { anchorMounted: anchor.isConnected, composerMounted: composer.isConnected,
          shift: anchor.getBoundingClientRect().top - top, keptFocus: focused && document.activeElement === editor,
          draft: editor.value, offset: reader.scrollTop };
      }, transition);
      assert.ok(after.anchorMounted && after.composerMounted);
      if (transition === 'continued') assert.ok(after.keptFocus && after.draft === 'Keep my draft while the reply continues');
      if (transition === 'finished') assert.ok(after.offset > 0 && Math.abs(after.shift) <= 1, 'Completion moved the row being read');
      const visible = await snapshot(), wire = await transfer();
      if (transition !== 'finished') assert.ok(visible.gap <= 1, 'Opening changes must preserve end following');
      assert.equal(visible.running, transition !== 'finished');
      assert.equal(visible.answer, transition === 'continued' ? 'Checking both changes. Almost done.'
        : transition === 'finished' ? 'Both changes passed.' : 'Checking the next change.');
      assert.equal(wire.rows, transition === 'continued' ? 0 : transition === 'finished' ? 1 : 2);
      assert.ok(wire.reused >= 386 && wire.validatorBytes <= 4096);
      yield { name: theme + '-reopened-' + transition, inspect: [viewport, 'ex-composer'], metadata: { visible, wire, after } };
    }
  }
}
