import assert from 'node:assert/strict';

/**
 * Messages from other agents continue the turn as quoted events instead of new
 * prompts. Elevenex sessions and harness subagents read the same way.
 */
export default async function* (capture) {
  await capture.evaluate(() => { if (location.pathname !== '/connected-workspace') location.href = '/connected-workspace'; });
  await capture.waitFor(() => !!document.querySelector('ex-workspace-navigation ex-task-list'));
  // Window focus asks the navigation for its revision, like returning to the app.
  const phase = async scene => {
    await capture.component('ex-connected-workspace-demo', (c, scene) => c.fixture.delegationScene(scene), scene);
    await capture.evaluate(() => window.dispatchEvent(new window.Event('focus')));
  };
  const select = id => capture.component('ex-machine-workspace', (c, id) =>
    c.store.selectSession({ taskId: '11', sessionId: id }), String(id));
  const finish = () => capture.waitFor(() => document.getAnimations().every(animation =>
    !Number.isFinite(animation.effect?.getComputedTiming().endTime) || animation.playState !== 'running'));
  const conversation = () => capture.evaluate(() => {
    const chat = document.querySelector('.parent-conversation ex-chat');
    return {
      turns: chat?.querySelectorAll('ex-turn').length ?? 0,
      prompts: chat?.querySelectorAll('ex-message[role="user"], ex-message.user').length ?? 0,
      senders: chat?.querySelectorAll('.message-sender').length ?? 0,
      // Replies the parent read itself end in "replied"; the rest were delivered to the turn.
      cards: [...(chat?.querySelectorAll('ex-agent-work-reply .inbound') ?? [])].map(card => card.getAttribute('aria-label'))
        .filter(label => !label?.endsWith(' replied')),
      work: chat?.querySelector('ex-turn .work-label')?.textContent.replace(/\s+/g, ' ').trim() ?? '',
      raw: chat?.textContent.includes('[Elevenex') || chat?.textContent.includes('Session #203: completed') ||
        chat?.textContent.includes('Received a') || chat?.textContent.includes('message body is unavailable'),
    };
  });
  // Trusted keyboard activation; focusing brings the control into view inside the chat scroller.
  const activate = async selector => {
    await capture.waitFor(selector => {
      document.querySelector(selector)?.focus();
      return document.activeElement?.matches(selector);
    }, selector);
    await capture.press('Enter');
  };
  const expandWork = async () => {
    if (await capture.evaluate(() => document.querySelector('ex-turn .work')?.getAttribute('aria-expanded') === 'false'))
      await activate('ex-turn .work');
    await capture.waitFor(() => document.querySelector('ex-agent-work-reply .inbound')?.checkVisibility());
  };
  const events = '.parent-conversation ex-work-timeline .group-fold:not([inert]) button.group[aria-expanded="false"][aria-label*="event"]';
  const openEvents = async () => {
    if (!await capture.evaluate(selector => !!document.querySelector(selector), events)) return;
    await finish();
    await activate(events);
  };
  const card = label => `ex-agent-work-reply .inbound[aria-label="${label}"]`;
  const show = selector => capture.evaluate(selector => document.querySelector(selector)?.scrollIntoView({ block: 'center' }), selector);
  const collected = card('Review the retry boundary replied');

  await capture.viewport(1360, 920);
  await capture.theme('light');
  await phase('resumed');
  await capture.waitFor(() => document.querySelector('[data-session-id="101"] .title')?.textContent.includes('Coordinate'));
  await select(101);
  await capture.waitFor(() => document.querySelectorAll('.parent-conversation ex-agent-work-reply .inbound').length >= 4);
  let state = await conversation();
  assert.equal(state.turns, 1, 'agent messages must not start turns');
  assert.equal(state.senders, 0, 'agent messages must not render as prompts');
  assert.equal(state.raw, false, 'transport text must stay hidden');
  assert.deepEqual(state.cards, [
    'Write regression tests finished', 'Check provider documentation sent a message', 'Audit the callback paths finished',
  ]);
  assert.deepEqual(await capture.evaluate(selector => {
    const row = document.querySelector('ex-agent-work-board [data-agent-source="202"]');
    const replies = document.querySelectorAll(selector);
    return { status: row?.getAttribute('data-state'), boardExcerpt: !!row?.querySelector('.activity'),
      replies: replies.length, hasText: replies[0]?.textContent.includes('Both requests can reach the provider') };
  }, collected), { status: 'completed', boardExcerpt: false, replies: 1, hasText: true });
  // The harness subagent's reply reads its body in place, under its launch title.
  assert.match(await capture.evaluate(selector => document.querySelector(selector)?.textContent ?? '', card('Audit the callback paths finished')),
    /original retry key/);
  // Four minutes before the parent settled, then about two and a half since the update arrived.
  assert.match(state.work, /^Working for 6m/);
  await show(card('Write regression tests finished'));
  await finish();
  yield { name: 'light-resumed-turn', inspect: ['ex-turn .work-row', 'ex-agent-work-reply', 'ex-agent-work-reply .mark'] };

  await phase('messages');
  await capture.waitFor(() => document.querySelector('.parent-conversation ex-turn .work-label')?.textContent.includes('Worked'));
  state = await conversation();
  assert.equal(state.turns, 1);
  assert.match(state.work, /^Worked for 6m/, 'the wait before the update is not work');
  await expandWork();
  // Settled activity folds between replies; the messages count as its events.
  await capture.waitFor(selector => !!document.querySelector(selector), events);
  assert.match(await capture.evaluate(selector => document.querySelector(selector)?.getAttribute('aria-label') ?? '', events), /3 events/);
  await finish();
  await activate(events);
  await capture.waitFor(() => document.querySelector('ex-agent-work-reply [data-agent-session="204"]')?.checkVisibility());
  await show(card('Check provider documentation sent a message'));
  await finish();
  yield { name: 'light-settled-expanded', inspect: ['ex-agent-work-reply', 'ex-turn'] };

  await capture.theme('dark');
  await capture.waitFor(() => {
    document.querySelector('ex-agent-work-reply [data-agent-session="204"] button')?.focus();
    return document.activeElement?.matches('[data-agent-session="204"] button');
  });
  await finish();
  yield { name: 'dark-settled-focus', inspect: ['ex-agent-work-reply', '[data-agent-session="204"] button'] };

  // The delegated child reads its parent's follow-up inside the assignment turn.
  await select(202);
  await capture.waitFor(() => document.querySelector('.delegation-breadcrumb')?.textContent.includes('Coordinate the retry fix'));
  await expandWork();
  state = await conversation();
  assert.equal(state.turns, 1);
  assert.equal(state.senders, 0);
  assert.deepEqual(state.cards, ['Coordinate the retry fix sent a message']);
  assert.equal(await capture.evaluate(() => !!document.querySelector('.handoff')), true, 'the returned reply keeps its handoff');
  await show('ex-agent-work-reply');
  await finish();
  yield { name: 'dark-child-follow-up', inspect: ['ex-agent-assignment', 'ex-agent-work-reply', '.handoff'] };

  // Codex subagents: an encrypted message names its sender, and a long report is clamped with one control.
  await capture.theme('light');
  await phase('native-done');
  await select(101);
  await capture.waitFor(() => document.querySelector('.parent-conversation ex-turn .work-label')?.textContent.includes('Worked'));
  await expandWork();
  await openEvents();
  const report = card('Map checkout sessions finished');
  await capture.waitFor(selector => document.querySelector(selector)?.checkVisibility(), report);
  state = await conversation();
  assert.equal(state.raw, false, 'provider envelopes must stay hidden');
  assert.deepEqual(state.cards, ['Map checkout sessions sent a message', 'Map checkout sessions finished']);
  assert.equal(await capture.evaluate(selector => document.querySelector(selector)?.textContent.includes('isn’t available'),
    card('Map checkout sessions sent a message')), true);
  assert.equal(await capture.evaluate(selector => document.querySelector(selector)?.classList.contains('clamped'), report), true);
  await show(card('Map checkout sessions sent a message'));
  await finish();
  yield { name: 'light-native-clamped', inspect: [report, report + ' footer .more', card('Map checkout sessions sent a message')] };

  // Keyboard activation: focus brings the control into view.
  await activate(report + ' footer .more');
  await capture.waitFor(selector => !document.querySelector(selector)?.classList.contains('clamped'), report);
  assert.equal(await capture.evaluate(selector => document.querySelector(selector + ' footer .more')?.getAttribute('aria-expanded'), report), 'true');
  await show(report);
  await finish();
  yield { name: 'light-native-expanded', inspect: [report, report + ' footer .more'] };

  await capture.theme('dark');
  await finish();
  yield { name: 'dark-native-expanded-focus', inspect: [report, report + ' footer .more'] };

  await capture.viewport(850, 860);
  await capture.reducedMotion(true);
  await capture.theme('light');
  // A narrow thread keeps each heading on one line.
  await capture.waitFor(() => [...document.querySelectorAll('ex-agent-work-reply header')].every(header => header.getBoundingClientRect().height < 32));
  await show(card('Map checkout sessions sent a message'));
  await finish();
  yield { name: 'light-narrow-reduced', inspect: [card('Map checkout sessions sent a message'), report] };
}
