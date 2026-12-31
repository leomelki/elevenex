import assert from 'node:assert/strict';
import { deskPage, deskTrial } from '../../../apps/renderer/preview/phone/desk/desk-trial.ts';

/** Run only on the component gallery. No forwarding of lead or chat commands, even on failure. */
async function install(capture, image) {
  const details = deskTrial(), page = deskPage(details);
  await capture.component('ex-phone-demo', async (demo, snapshot) => {
    const { hub } = window.ng.getComponent(document.querySelector('ex-phone-shell'));
    if (!demo.fixture || hub.connection.machine()?.machineId !== 'phone-preview' || !hub.scope()?.startsWith('preview-'))
      throw new Error('Requires the isolated phone preview');
    const trial = demo.fixture.desk = { ...snapshot, requests: [], mode: 'ok', queue: false };
    const plan = task => trial.details.find(row => row.goal.task === task);
    const card = task => trial.page.items.find(row => row.task === task);
    const ok = value => ({ ok: true, value: window.structuredClone(value) });
    const check = scope => {
      if (!scope?.startsWith('preview-') || hub.scope() !== scope) throw new Error('Preview lease changed');
    };
    hub.api.workspaceLeads = async scope => {
      check(scope);
      return ok(trial.page);
    };
    hub.api.workspaceLead = async (scope, task) => {
      check(scope);
      if (trial.mode === 'loading') await new Promise(resolve => { trial.release = resolve; });
      if (trial.mode === 'error') return { ok: false, error: { code: 'http', status: 409, message: 'The plan changed. Read it again.' } };
      return ok(plan(task));
    };
    hub.api.workspaceChangeLead = async (scope, request) => {
      check(scope);
      const { task, revision, command } = request;
      const detail = plan(task), goal = detail.goal, row = card(task);
      if (revision !== goal.revision || !request.requestId || trial.requests.some(item => item.requestId === request.requestId))
        throw new Error('Stale or repeated trial request');
      trial.requests.push(request);
      if (trial.mode === 'uncertain') return { ok: false, error: { code: 'outcome-unknown', message: 'Unknown' } };
      if (trial.mode === 'hold') await new Promise(resolve => { trial.release = resolve; });
      let prompt = null;
      if (command.action === 'decide') {
        trial.choice = { detail: goal.question, card: row.question };
        goal.question = row.question = null;
        goal.chosen = trial.choice.detail.choice.options[command.answer.index]?.title;
        goal.canUndo = command.answer.kind === 'option';
        demo.fixture.update(goal.session, 'done');
      } else if (command.action === 'undo') {
        goal.question = trial.choice.detail;
        row.question = trial.choice.card;
        goal.canUndo = false;
        demo.fixture.update(goal.session, 'attention');
      } else if (command.action === 'tell') {
        prompt = window.crypto.randomUUID();
        detail.talks = [{ id: prompt, text: command.text, at: Date.now(), state: 'waiting', tasks: [], reply: '' },
          ...(detail.talks ?? []).filter(talk => talk.id !== command.replyTo)];
        row.talks = [detail.talks.find(talk => talk.state === 'answered') ?? detail.talks[0]];
      } else if (command.action === 'defer') {
        goal.question.deferred = row.question.deferred = !row.question.deferred;
      } else if (command.action === 'accept') {
        if (goal.proof.stale || goal.candidate !== command.candidate) throw new Error('Stale trial result');
        goal.proof.accepted = row.accepted = true;
        detail.remote = 'origin';
      } else throw new Error('Unexpected trial command: ' + command.action);
      goal.revision = row.revision = revision + 1;
      return ok({ task, session: goal.session, revision: goal.revision, child: null, prompt, delivery: prompt ? 'queued' : null });
    };
    const read = hub.api.sessionChatRead;
    hub.api.sessionChatRead = async (scope, request) => {
      check(scope);
      const reply = await read(scope, request);
      if (!reply.ok) return reply;
      const state = reply.value.state;
      state.presets = [{ id: 'check', name: 'Careful review', modelLabel: 'Codex' }];
      if (request.taskId === 21) {
        const held = plan(21).talks[0];
        state.queueHeld = 'waiting';
        state.queue = [{ id: held.id, text: held.text }];
      }
      return reply;
    };
    hub.api.sessionChatCommand = async () => ({ ok: false, error: { code: 'http', status: 403, message: 'Read-only trial' } });
    const engine = hub.connection.engine, original = engine.request.bind(engine);
    engine.request = async (target, resource, decode, options) => {
      check(target.scopeId);
      if (resource.kind !== 'artefacts' || resource.id !== 'retry-summary') return original(target, resource, decode, options);
      if (target.taskId !== 18 || resource.revision !== 7) throw new Error('Incorrect evidence address');
      const artefact = { taskId: 18, id: resource.id, sessionId: 108, revision: 7, format: 'image',
        title: 'Retry summary', bytes: window.atob(trial.image).length, folder: [], parts: [], entry: true,
        publishedAt: '2026-12-29T02:03:04.000Z' };
      return ok(decode({ artefact, content: 'data:image/png;base64,' + trial.image }));
    };
    await hub.leads.retry();
  }, { details, page, image });
}

export default async function* phoneDesk(capture) {
  const page = '.page:not([inert])';
  const at = id => page + ' [data-focus="' + id + '"]';
  const tab = id => '[data-tab="' + id + '"]';
  const wait = selector => capture.waitFor(css => !!document.querySelector(css), selector);
  const state = async (screen, selector = '') => {
    await wait(page + '[data-screen="' + screen + '"]');
    if (selector) await wait(selector);
    await capture.motion.finish();
    await capture.settle();
    await capture.waitFor(() => document.querySelectorAll('ex-phone-shell .page').length === 1);
  };
  const scroll = async selector => {
    await capture.motion.finish();
    await capture.settle();
    await capture.evaluate(css => document.querySelector(css).scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' }), selector);
    await capture.settle();
  };
  const click = async selector => {
    await wait(selector + ':enabled');
    await scroll(selector);
    await capture.click(selector);
    await capture.settle();
  };
  const tap = id => click(at(id));
  const back = async (screen, selector = '') => {
    await click(page + ' [aria-label="Back"]');
    await state(screen, selector);
  };
  const navigate = async (id, screen, selector = '') => {
    await tap(id);
    await state(screen, selector);
  };
  const resize = async (width, height) => {
    await capture.viewport(width, height);
    await capture.waitFor((w, h) => Math.abs(innerWidth - w) < 2 && Math.abs(innerHeight - h) < 2, width, height);
    await capture.settle();
  };
  const insets = async (top = 0, right = 0, bottom = 0, left = 0) => {
    await capture.cdp('Emulation.setSafeAreaInsetsOverride', { insets: { top, right, bottom, left } });
    await capture.waitFor(expected => {
      const style = window.getComputedStyle(document.querySelector('ex-phone'));
      return ['Top', 'Right', 'Bottom', 'Left'].every((side, i) => Number.parseFloat(style['padding' + side]) === expected[i]);
    }, [top, right, bottom, left]);
  };
  const theme = async name => {
    await capture.theme(name);
    await capture.waitFor(expected => document.documentElement.dataset.theme === expected, name);
    await capture.motion.finish();
  };
  const keyboard = async height => {
    await capture.evaluate(h => {
      if (h) Object.defineProperty(window.visualViewport, 'height', { configurable: true, value: h });
      else delete window.visualViewport.height;
      window.visualViewport.dispatchEvent(new window.Event('resize'));
    }, height);
    await capture.waitFor(h => document.querySelector('ex-phone').classList.contains('keyboard') === !!h, height);
    await capture.settle();
  };
  const frame = async (name, inspect = []) => {
    await capture.motion.finish();
    await capture.settle();
    const layout = await capture.evaluate(selector => {
      const current = document.querySelector(selector);
      const all = [...current.querySelectorAll('main,header,footer,.ph-group,.ph-stack,.tabs'), document.body];
      const overflow = all.filter(el => el.scrollWidth > el.clientWidth + 2 && !el.closest('[inert]')).map(el =>
        [el.className || el.localName, el.scrollWidth, el.clientWidth]);
      const small = [...current.querySelectorAll('button,textarea,select,input,summary')].flatMap(el => {
        if (el.closest('[inert]')) return [];
        const { width, height } = el.getBoundingClientRect();
        return width && (width < 43.9 || height < 43.9) ? [[el.textContent.trim().slice(0, 25), width, height]] : [];
      });
      const focus = [...current.querySelectorAll('[data-focus]')].filter(el => !el.closest('[inert]')).map(el => el.dataset.focus);
      return { overflow, small, active: document.activeElement?.dataset.focus, screen: current.dataset.screen,
        width: innerWidth, height: innerHeight, main: current.querySelector('main').clientHeight,
        duplicates: focus.filter((id, i) => focus.indexOf(id) !== i), pages: document.querySelectorAll(selector).length };
    }, page);
    assert.deepEqual(layout.overflow, [], name + ' overflow ' + JSON.stringify(layout.overflow));
    assert.deepEqual(layout.small, [], name + ' undersized ' + JSON.stringify(layout.small));
    assert.deepEqual(layout.duplicates, [], name + ' repeated focus key ' + layout.duplicates);
    assert.equal(layout.pages, 1);
    assert(layout.main > 50, name + ' lost the scroll area');
    return { name, inspect: [page, page + ' main', page + ' footer', 'ex-phone-shell nav', ...inspect], metadata: layout };
  };
  const preview = (mode = '') => capture.component('ex-phone-demo', (demo, next) => {
    const trial = demo.fixture.desk;
    if (next === 'release') { trial.mode = 'ok'; trial.release(); }
    else if (next === 'stale') trial.details.find(d => d.goal.task === 11).goal.proof.stale = true;
    else if (next) trial.mode = next;
    return trial.requests;
  }, mode);

  await capture.viewport(390, 844);
  await capture.theme('light');
  await capture.reducedMotion(false);
  await capture.waitFor(() => document.readyState === 'complete' && document.querySelector('ex-root .preview > nav'));
  await capture.settle();
  await capture.evaluate(() => {
    window.history.pushState(null, '', '/phone');
    window.dispatchEvent(new window.PopStateEvent('popstate'));
  });
  await state('desk', at('lead-12'));
  await capture.waitFor(() => !document.activeViewTransition);
  await click(tab('threads'));
  await state('threads', at('thread-101'));
  await navigate('thread-101', 'thread', at('composer'));
  const picture = await capture.cdp('Page.captureScreenshot', { format: 'png' });
  assert(picture.data.length < 900000);
  const draft = 'Return here after the decision.';
  await capture.fill(at('composer'), draft);
  await click(tab('desk'));
  await state('desk', at('lead-12'));
  await install(capture, picture.data);
  await wait(at('lead-19'));
  yield await frame('multiple-leads', [at('lead-12'), at('lead-19'), at('request-105')]);

  // A cancelled touch has no command or navigation. A trusted tap goes one level deeper.
  await capture.cdp('Emulation.setTouchEmulationEnabled', { enabled: true });
  const point = await capture.evaluate(css => {
    const r = document.querySelector(css).getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  }, at('lead-12'));
  const touch = (type, points) => capture.cdp('Input.dispatchTouchEvent', { type, touchPoints: points });
  await touch('touchStart', [point]);
  await touch('touchCancel', []);
  await capture.settle();
  await wait(at('lead-12'));
  await touch('touchStart', [point]);
  await touch('touchEnd', []);
  await state('lead', at('option-1'));
  await capture.cdp('Emulation.setTouchEmulationEnabled', { enabled: false });
  yield await frame('lead-question', [at('option-0'), at('answer')]);
  await resize(320, 640);
  await theme('dark');
  await insets(28, 0, 20, 0);
  await capture.evaluate(() => document.documentElement.style.fontSize = '20px');
  await tap('option-2');
  await scroll(at('option-2'));
  yield await frame('insets-large-text', [at('option-2'), at('answer')]);
  await capture.evaluate(() => document.documentElement.style.removeProperty('font-size'));
  await insets();
  await tap('option-0');
  await tap('compare');
  await scroll(at('metric-1-1'));
  yield await frame('measures-320', [at('metric-0-0'), at('metric-1-1')]);
  await tap('metric-2-1');
  await scroll(at('impact-13'));
  yield await frame('affected-tasks');
  await tap('mode-2');
  await capture.fill(at('note-Ask lead'), 'How much space is left?');
  await keyboard(306);
  await capture.waitFor(() => {
    const field = document.activeElement.getBoundingClientRect(), main = document.querySelector('ex-phone-page main').getBoundingClientRect();
    return field.top >= main.top - 1 && field.bottom <= main.bottom + 1;
  });
  yield await frame('ask-keyboard', [at('note-Ask lead'), at('answer')]);
  await keyboard(0);
  await tap('mode-0');
  await preview('hold');
  await tap('answer');
  await capture.waitFor(() => window.ng.getComponent(document.querySelector('ex-phone-demo')).fixture.desk.requests.length === 1);
  assert.equal(await capture.evaluate(css => document.querySelector(css).disabled, at('answer')), true);
  yield await frame('sending');
  await preview('release');
  await state('desk', page + ' [role=status]');
  assert.equal((await preview())[0].command.answer.index, 1);
  yield await frame('receipt-320');
  await click(tab('threads'));
  await state('thread', at('composer'));
  assert.equal(await capture.evaluate(css => document.querySelector(css).value, at('composer')), draft);
  yield await frame('thread-resumed');
  await click(tab('desk'));
  await state('desk', at('lead-19'));
  await click(page + ' .receipt .ph-link');
  await state('lead', at('option-1'));
  assert.equal((await preview()).at(-1).command.action, 'undo');
  await back('desk', at('request-105'));
  await navigate('request-105', 'thread', at('composer'));
  assert.equal(await capture.evaluate(() => location.pathname), '/phone/desk/threads/15/105');
  await back('desk', at('reply-14'));
  await resize(390, 844);
  await theme('light');
  await navigate('reply-14', 'lead', at('follow-up'));
  yield await frame('reply', [at('started-17')]);
  await tap('follow-up');
  const replyId = await capture.evaluate(() => document.querySelector('[data-exchange]').dataset.exchange);
  const field = at('follow-' + replyId);
  assert.equal(await capture.evaluate(css => document.activeElement === document.querySelector(css), field), true);
  await capture.fill(field, 'Please check the import order too.');
  await keyboard(364);
  yield await frame('reply-keyboard', [field]);
  await keyboard(0);
  await navigate('started-17', 'thread', at('composer'));
  assert.equal(await capture.evaluate(() => location.pathname), '/phone/desk/threads/17/107');
  await back('lead', field);
  assert.equal(await capture.evaluate(css => document.querySelector(css).value, field), 'Please check the import order too.');
  await click(page + ' [aria-label="Send follow-up"]');
  await wait(at('message'));
  assert.equal((await preview()).at(-1).command.replyTo, replyId);
  await click(page + ' [aria-label="Dismiss confirmation"]');
  await tap('tab-Team');
  await wait(at('details-17'));
  yield await frame('team', [at('worker-17'), at('worker-22')]);
  await tap('group-workers');
  yield await frame('team-by-group');
  await navigate('moment-4', 'thread', at('composer'));
  assert.equal(await capture.evaluate(() => location.pathname), '/phone/desk/threads/25/115');
  await back('lead', at('group-workers'));
  assert.match(await capture.evaluate(css => document.querySelector(css).textContent, at('group-workers')), /Show by status/);
  await tap('group-workers');
  await tap('details-17');
  await tap('take-17');
  await scroll(at('take-confirm-17'));
  yield await frame('take-review');
  await tap('cancel-take-17');
  await tap('details-22');
  await wait(at('handoff-22'));
  await scroll(at('handoff-22'));
  await capture.fill(at('handoff-22'), 'Continue from the local checkpoint.');
  yield await frame('hand-back', [at('handback-22')]);
  await tap('tab-Manage');
  await wait(at('parallel'));
  await tap('pause');
  yield await frame('pause-review');
  await tap('cancel-control');
  await capture.fill(at('parallel'), '65');
  await capture.press('Tab');
  assert.equal(await capture.evaluate(css => document.querySelector(css).matches(':focus-visible'), at('assignments')), true);
  yield await frame('limits-focus', [at('assignments'), at('save-limits')]);
  await resize(740, 320);
  await insets(0, 32, 12, 32);
  await scroll(at('preset-builder'));
  yield await frame('manage-landscape');
  await insets();
  await resize(390, 844);
  await back('desk', at('held-21'));
  await navigate('held-21', 'lead', at('inspect-queue'));
  await tap('inspect-queue');
  await wait(at('resume-queue'));
  yield await frame('queue-review');
  await capture.component('ex-phone-demo', async demo => {
    demo.fixture.desk.page.optionalLeadLimits = false;
    await window.ng.getComponent(document.querySelector('ex-phone-shell')).hub.leads.refresh();
  });
  await tap('tab-Manage');
  await wait(at('parallel'));
  assert.equal(await capture.evaluate(css => document.querySelector(css).value, at('parallel')), '3');
  assert.equal(await capture.evaluate(css => document.querySelector(css).value, at('assignments')), '24');
  await resize(320, 640);
  await capture.fill(at('parallel'), '13');
  await scroll(at('assignments'));
  yield await frame('legacy-budget');
  await resize(390, 844);
  await back('desk', at('review-11'));
  await preview('loading');
  await navigate('review-11', 'lead', page + ' .ph-empty');
  yield await frame('reading-plan');
  await preview('release');
  await wait(at('check-2'));
  await capture.settle();
  yield await frame('checked-result');
  await tap('check-1');
  await scroll(at('check-1'));
  yield await frame('measurement');
  await tap('check-2');
  await wait(page + ' ex-phone-evidence-image img');
  await scroll(page + ' ex-phone-evidence-image');
  yield await frame('image-proof', [at('shot-18-retry-summary-7')]);
  await navigate('shot-18-retry-summary-7', 'artefacts', page + ' ex-phone-artefact-image img');
  await capture.waitFor(css => document.querySelector(css)?.naturalWidth > 0, page + ' ex-phone-artefact-image img');
  assert.equal(await capture.evaluate(() => location.pathname + location.search), '/phone/tools/18/artefacts?id=retry-summary&revision=7');
  await back('lead', at('result'));
  await navigate('result', 'artefacts', page + ' article ex-markdown');
  assert.equal(await capture.evaluate(() => location.pathname + location.search), '/phone/tools/11/artefacts?id=retry-strategy&revision=2');
  await back('lead', at('review-changes'));
  await navigate('review-changes', 'changes');
  assert.equal(await capture.evaluate(() => location.pathname + location.search), '/phone/tools/11/changes?comparison=branch');
  await back('lead', at('accept'));
  await tap('accept');
  await wait(at('confirm-finish'));
  yield await frame('accept-review');
  await tap('confirm-finish');
  await wait(at('finish-local'));
  assert.equal((await preview()).at(-1).command.action, 'accept');
  await tap('finish-local');
  await wait(at('confirm-finish'));
  yield await frame('finish-local');
  await tap('cancel-finish');
  await tap('finish-remote');
  await wait(at('publish-consent'));
  assert.equal(await capture.evaluate(css => document.querySelector(css).disabled, at('confirm-finish')), true);
  await scroll(at('publish-consent'));
  yield await frame('remote-not-selected');
  await tap('cancel-finish');
  await preview('stale');
  await click(tab('desk'));
  await state('desk', at('goal-11'));
  await theme('dark');
  await capture.reducedMotion(true);
  await resize(320, 640);
  await navigate('goal-11', 'lead', at('recheck'));
  assert.equal(await capture.evaluate(css => !!document.querySelector(css), at('finish-local')), false);
  yield await frame('stale-proof-reduced');
  await back('desk', at('finished-28'));
  await navigate('finished-28', 'lead', at('reopen'));
  await tap('reopen');
  await wait(at('confirm-finish'));
  yield await frame('reopen-published');
  await back('desk', at('lead-19'));
  await preview('error');
  await navigate('lead-19', 'lead', page + ' [role=alert]');
  yield await frame('read-error');
  await preview('ok');
  await click(page + ' .ph-empty button');
  await wait(at('option-1'));
  await tap('mode-1');
  await capture.fill(at('note-My answer'), 'Use travel time, then the road name.');
  await preview('uncertain');
  await tap('answer');
  await wait(at('check-delivery'));
  assert.equal(await capture.evaluate(css => document.querySelector(css).disabled, at('answer')), true);
  yield await frame('uncertain');
  await capture.reducedMotion(false);
  await resize(430, 932);
  await capture.motion.freeze();
  await capture.click(tab('threads'));
  await wait(page + '[data-screen=thread]');
  await capture.motion.seek(70);
  await capture.click(tab('projects'));
  await capture.click(tab('desk'));
  await capture.motion.finish();
  await capture.motion.play();
  await state('lead', at('check-delivery'));
  assert.equal(await capture.evaluate(css => document.querySelector(css).value, at('note-My answer')), 'Use travel time, then the road name.');
  yield await frame('interrupted-return');
  await tap('check-delivery');
  await preview('ok');
  await click(tab('desk'));
  await state('desk', at('lead-12'));
  await capture.waitFor(() => window.ng.getComponent(document.querySelector('ex-phone-demo')).fixture.events.has('workspace'));
  await capture.component('ex-phone-demo', async demo => {
    const { hub } = window.ng.getComponent(document.querySelector('ex-phone-shell'));
    for (const id of [101, 102, 103, 104, 105]) demo.fixture.update(id, 'done');
    Object.assign(demo.fixture.desk.page, { items: [], requests: [], closed: [], started: {}, running: [] });
    await hub.leads.latest();
    hub.store.activity.set({ running: 0, attention: 0, projects: {} });
  });
  await capture.waitFor(() => !window.ng.getComponent(document.querySelector('ex-phone-shell')).hub.attention() &&
    document.querySelector('ex-phone-desk .ph-empty')?.textContent.includes('Nothing waiting'));
  yield await frame('empty-desk');
  const commands = await preview();
  assert.deepEqual(commands.map(row => row.command.action), ['decide', 'undo', 'tell', 'accept', 'decide']);
  assert.equal(await capture.component('ex-phone-demo', demo => demo.fixture.sent.length), 0);
}
