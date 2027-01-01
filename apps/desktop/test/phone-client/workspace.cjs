const assert = require('node:assert/strict');
const { probe, blankTab, scopedJson } = require('./lease.cjs');
const { checkEditor, checkShell, planForLater } = require('./coding.cjs');

const screen = name => '[data-screen="' + name + '"]:not([inert]) ';
const tab = name => 'button[data-tab="' + name + '"]';
const row = ({ session }) => screen('threads') + '[data-thread="' + session + '"]';
const chat = ({ task, session }) => '/api/desktop-workspace/tasks/' + task + '/sessions/' + session + '/chat';
const composer = screen('thread') + '[data-focus=composer]';
const send = screen('thread') + '[aria-label="Send message"]';

async function route({ page, evaluate, traffic }) {
  const url = new URL(page.getURL());
  if (!traffic.proof) return url;
  assert.equal(url.href, url.origin + '/phone/');
  const path = await evaluate(doc => doc.defaultView.history.state.phone.path);
  assert.ok(path.startsWith('/'));
  return new URL(path, url);
}

async function newTask(browser, { first, second }) {
  const { fill, click, wait } = browser;
  await click(screen('desk') + '[aria-label="New work"]');
  await fill(screen('new') + '[data-focus=brief]', second.brief);
  await click(screen('new') + 'footer button[data-variant=primary]');
  await wait(screen('thread') + 'ex-markdown', second.brief);
  const match = /^\/threads\/(\d+)\/(\d+)$/.exec((await route(browser)).pathname);
  assert.ok(match, 'Expected the new conversation to open.');
  const task = Number(match[1]), session = Number(match[2]);
  assert.notEqual(task, first.task);
  assert.notEqual(session, first.session);
  console.log('Desk created a second task and delivered its opening brief.');
  return { task, session, prompt: second.prompt };
}

async function threadStatuses(browser, targets) {
  const ids = targets.map(target => target.session).join('.');
  const page = await scopedJson(browser, '/api/desktop-workspace/threads?view=all&ids=' + ids);
  assert.equal(page.nextCursor, null);
  assert.equal(page.items.length, targets.length);
  return page.items.map(({ task, session }, index) => {
    const expected = targets[index];
    assert.equal(session.id, expected.session);
    assert.equal(session.taskId, expected.task);
    assert.equal(task.id, expected.task);
    return session.status;
  });
}

async function runningThreads(browser, targets) {
  // Echo is paused in both tasks. Query the global directory through Angular's
  // existing lease independently of how the current Threads page fills its rows.
  const page = await scopedJson(browser, '/api/desktop-workspace/threads?view=running&limit=2');
  assert.equal(page.nextCursor, null);
  assert.equal(page.items.length, targets.length);
  for (const { task, session } of targets) {
    const item = page.items.find(item => item.session.id === session);
    assert.equal(item?.task.id, task);
    assert.equal(item.session.taskId, task);
    assert.equal(item.session.status, 'running');
  }
  // One of the two orders must oppose the directory's latest-update order.
  for (const order of [targets, targets.toReversed()]) {
    assert.deepEqual(await threadStatuses(browser, order), ['running', 'running']);
  }
  console.log('The scoped Threads directory and both ID orders returned the two running Echo sessions and their tasks.');
}

async function conversations(browser, work) {
  const { page, click, wait, fill, evaluate, until, traffic } = browser;
  const first = work.first, second = await newTask(browser, work);
  const draft = (text) => until('the current draft', () => evaluate((doc, css, expected) =>
    doc.querySelector(css)?.value === expected, composer, text));
  const directory = async () => {
    await click(tab('threads'));
    await wait(row(first));
    await wait(row(second));
  };
  const open = async (target, text) => {
    await click(row(target));
    await wait(composer);
    assert.equal((await route(browser)).pathname, '/threads/' + target.task + '/' + target.session);
    await draft(text);
    await until('one workspace stream and the selected chat stream', () => {
      const active = [...traffic.streams.values()];
      return active.length === 2 && active.includes('/api/desktop-workspace/events') &&
        active.includes(chat(target) + '/events');
    });
  };
  const start = async (target, next) => {
    await open(target, target.prompt);
    await click(send);
    await draft('');
    await wait(screen('thread') + '[aria-label="Queue message"]');
    await until('the partial Echo answer', () => evaluate((doc, css) =>
      [...doc.querySelectorAll(css)].some(item => item.textContent.trim() === 'Echo:'), screen('thread') + 'ex-markdown'));
    await fill(composer, next);
    await directory();
    await wait(row(target), next);
  };
  const completed = async (target, next) => {
    await wait(screen('thread') + 'ex-markdown', 'Echo: ' + target.prompt);
    await wait(send + ':enabled');
    await draft(next);
  };

  await directory();
  const scope = traffic.scope();
  const terminal = await probe(browser, first.task, scope, false);
  for (const target of [first, second]) {
    await open(target, '');
    await fill(composer, target.prompt);
    await wait(send + ':enabled');
    await directory();
    await wait(row(target), target.prompt);
  }
  // Only the HTTPS invitation supports reload. Connect re-enters through
  // Machines with a new native launch after exercising the task tools.
  if (!traffic.proof) {
    await page.loadURL(page.getURL());
    for (const target of [first, second]) await wait(row(target), target.prompt);
    assert.deepEqual(traffic.statuses('/phone/open'), [401, 200, 200]);
    assert.equal(traffic.documents.size, 2);
    assert.equal(traffic.scopes.size, 2);
    assert.notEqual(traffic.scope(), scope);
    await probe(browser, first.task, scope, true);
    console.log('Task, preview and WSS used the Angular lease. Reload retired it and restored both drafts.');
  }
  assert.deepEqual(traffic.sends, [chat(second)], 'Only the initial task brief may have been sent.');

  const firstDraft = 'First unsent follow-up', secondDraft = 'Second unsent follow-up';
  await start(first, firstDraft);
  await start(second, secondDraft);
  for (const target of [first, second]) await wait(row(target) + ' [data-state=running]');
  if (traffic.proof) await runningThreads(browser, [first, second]);
  await open(second, secondDraft);
  // The Rust fixture releases the paused agent turns on this signal.
  process.stdout.write('ECHO_CONTINUE\n');
  await completed(second, secondDraft);
  await directory();
  await open(first, firstDraft);
  await completed(first, firstDraft);
  if (traffic.proof) {
    await until('both Echo completions in Threads', async () => {
      const statuses = await threadStatuses(browser, [first, second]);
      // The read receipt can arrive on either side of the lookup.
      return statuses.every(status => status === 'review' || status === 'done');
    });
    console.log('The same two thread IDs showed completed Echo turns.');
  }
  assert.deepEqual(traffic.sends, [chat(second), chat(first), chat(second)]);
  console.log('Each explicit send streamed into its own thread and left its follow-up intact.');
  return { terminal, drafts: [{ ...first, draft: firstDraft }, { ...second, draft: secondDraft }] };
}

async function taskTools(browser, { first, branch, app }, terminal) {
  const { click, wait, traffic } = browser;
  const root = '/tools/' + first.task;
  const resource = async (name, query) => {
    const current = await route(browser);
    assert.equal(current.pathname, root + '/' + name);
    for (const [key, value] of Object.entries(query)) assert.equal(current.searchParams.get(key), value);
    return current.searchParams;
  };
  const tool = async name => {
    await click(tab('tools'));
    const control = screen('tools') + '[data-tool="' + name + '"]';
    await wait(control);
    assert.equal((await route(browser)).pathname, root);
    await click(control);
  };
  await click(screen('thread') + '[aria-label="Review task changes"]');
  await click(screen('changes') + '[data-focus="diff-edited.txt"]');
  await wait(screen('changes') + '[data-kind=add]', 'edited');
  const diff = await resource('changes', { comparison: 'uncommitted', path: 'edited.txt' });
  assert.match(diff.get('revision'), /^[0-9a-f]{64}$/);
  await click(screen('changes') + '[data-focus=open-file]');
  await wait(screen('files') + 'pre', 'edited');
  await resource('files', { path: 'edited.txt' });
  await tool('files');
  await click(screen('files') + '[data-focus="entry-src"]');
  await click(screen('files') + '[data-focus="entry-src/main.rs"]');
  await wait(screen('files') + 'pre', 'fn main() {}');
  await resource('files', { path: 'src/main.rs' });
  await checkEditor(browser, first.task);
  await tool('git');
  await wait(screen('git') + 'main', branch);
  await resource('git', {});
  console.log('The revision-bound diff, edited file, tracked source and Git branch matched the task.');

  await tool('terminal');
  const shell = screen('terminal') + '[data-focus="terminal-' + terminal.id + '"]';
  await click(shell);
  await wait(shell + '[aria-current=true]');
  await resource('terminal', { runId: terminal.generation });
  await checkShell(browser, first.task, terminal);
  const viewer = async (name, query, destination) => {
    await tool(name);
    await click(screen(name) + '[data-focus^=viewer-]');
    await wait(screen(name) + destination);
    await resource(name, query);
  };
  await viewer('apps', { runId: app }, 'ex-phone-apps .title h2');
  await wait(screen('apps') + '.title [role=status]', 'Running');
  await click(screen('apps') + '[data-focus=toggle-output]');
  await wait(screen('apps') + '[data-focus=app-output]', 'run ' + app);
  assert.ok(traffic.statuses('/api/desktop-workspace/tasks/' + first.task + '/apps/' + app + '/output').includes(200));
  await viewer('browser', { tabId: await blankTab(browser, first.task) }, '[data-focus=browser-address]');
  await wait(screen('browser') + 'strong', 'New tab');
  await viewer('artefacts', { id: 'plan', revision: '1' }, 'ex-phone-artefacts article');
  await wait(screen('artefacts') + 'article pre', 'On the phone');
  assert.ok(traffic.statuses('/api/desktop-browser/runtime/tasks/' + first.task + '/initial').includes(200));
  console.log('Selected the exact task shell, app, blank browser tab and saved artefact revision.');
}

async function disconnect({ click, wait, evaluate, traffic }) {
  await click(tab('desk'));
  await click(screen('desk') + '[data-focus=machine]');
  await click(screen('machine') + 'button[data-variant=secondary]');
  assert.equal(traffic.statuses('/phone/logout').length, 0);
  await click(screen('machine') + 'button[data-variant=danger]');
  await wait('ex-phone-pairing form [role=status]');
  assert.ok(await evaluate(doc => !doc.cookie && doc.defaultView.localStorage.length === 0));
}

async function workspace(browser, work) {
  const { terminal, drafts } = await conversations(browser, work);
  // Exercise the same touch controls with full motion after the reduced-motion
  // pairing and reload. A moving control must settle before a real tap.
  await browser.page.debugger.sendCommand('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
  });
  await taskTools(browser, work, terminal);
  await planForLater(browser);
  if (!browser.traffic.proof) await disconnect(browser);
  return drafts;
}

module.exports = { workspace, row, route, composer };
