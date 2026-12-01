import assert from 'node:assert/strict';

/** Reproduce six turns with many short tool receipts and a still-running tail. */
export default async function* (capture) {
  await capture.waitFor(() => document.querySelector('ex-root router-outlet'));
  const select = id => capture.component('ex-machine-workspace', (owner, id) =>
    owner.store.selectSession({ taskId: '11', sessionId: id }), id);
  const snapshot = () => capture.evaluate(() => {
    const owner = window.ng.getComponent(document.querySelector('ex-session-chat'));
    const viewport = document.querySelector('ex-chat-scroll .viewport');
    return {
      prompts: [...viewport.querySelectorAll('[data-user-message]')].map(node => node.dataset.userMessage),
      records: owner.store.items().length, before: owner.store.before(), running: owner.store.running(),
      gap: Math.abs(viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop),
      confirming: owner.store.confirmingLiveState(),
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
    yield { name: theme + '-cached-start', inspect: [viewport, '[data-user-message="prompt-0"]'], metadata: cached };
  }
}
