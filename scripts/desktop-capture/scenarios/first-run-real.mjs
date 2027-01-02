import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { app, BrowserWindow, Menu } from 'electron';
import { Capture } from '../driver.mjs';
import { play, serveModel, textOf } from '../scripted-agent.mjs';

/**
 * The first run with a real engine: from an empty computer to an accepted goal over two
 * repositories. The app gets a home folder of its own, so nothing of the person is looked through or
 * changed. The real Pi has to be installed. It asks a scripted model, so nothing is paid for.
 * Every part begins with a new computer, so each is a run of its own. They can go side by side.
 *   FIRST_RUN_PART=goal pnpm desktop:capture scripts/desktop-capture/scenarios/first-run-real.mjs --engine <elevenex-engine>
 */
const PARTS = { first, early, nothing, clone, trouble, goal, remote }, part = process.env.FIRST_RUN_PART || 'first';
const field = 'ex-start-chat textarea', home = { folder: '', git: '', out: '' };
const code = (...names) => join(home.folder, 'code', ...names);

/** Before the app starts. Pi would load programs of its own into a new home folder. */
export function prepare({ temporary, out }) {
  home.folder = join(temporary, 'home'); home.out = out;
  home.git = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['git'], { encoding: 'utf8' }).split(/\r?\n/u)[0];
  mkdirSync(home.folder, { recursive: true });
  const remotes = join(temporary, 'remotes').replaceAll('\\', '/');
  writeFileSync(join(home.folder, '.gitconfig'), `[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n[commit]\n\tgpgsign = false
[protocol "file"]\n\tallow = always\n[url "file:///${remotes.replace(/^\//u, '')}/"]\n\tinsteadOf = https://git.example.com/\n[filter "slow"]\n\tsmudge = sleep 4 && cat\n\tclean = cat\n`);
  for (const name of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'PI_CODING_AGENT_DIR', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME']) delete process.env[name];
  Object.assign(process.env, { HOME: home.folder, USERPROFILE: home.folder, GIT_CONFIG_GLOBAL: join(home.folder, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1', PI_OFFLINE: '1' });
  if (part !== 'nothing') for (const name of ['shop', 'shop-api']) repository(code(name));
  if (part === 'clone') for (const name of ['analytics', 'reports']) git(temporary, 'clone', '-q', '--bare', repository(join(temporary, 'work', name)), join(temporary, 'remotes/team', name + '.git'));
  if (part === 'trouble') { repository(code('broken')); repository(code('slow'), { '.gitattributes': 'src/* filter=slow\n' }); }
  serveModel(join(home.folder, '.pi/agent'), (messages, tools) => {
    const said = messages.filter(message => message.role !== 'system');
    // One line for each time somebody spoke to an agent, without what the agent did since.
    if (tools.length && said.at(-1).role === 'user') appendFileSync(join(out, 'heard.jsonl'), JSON.stringify(textOf(said.at(-1))) + '\n');
    return play(messages, tools);
  });
  app.on('web-contents-created', (_event, contents) => contents.on('dom-ready', () => void contents.executeJavaScript("addEventListener('focusin', () => { window.focusedAt ??= Date.now(); }, true)")));
}
function git(folder, ...args) { return execFileSync(home.git, args, { cwd: folder, encoding: 'utf8' }).trim(); }
function repository(folder, files = {}) {
  mkdirSync(join(folder, 'src'), { recursive: true });
  for (const [name, text] of Object.entries({ 'README.md': '# Example\n', 'src/main.js': 'export const answer = 42;\n', ...files })) writeFileSync(join(folder, name), text);
  git(folder, 'init', '-q'); git(folder, 'add', '.'); git(folder, 'commit', '-q', '-m', 'Begin');
  return folder;
}

const rest = time => new Promise(done => setTimeout(done, time));
async function eventually(seconds, holds) {
  for (const end = Date.now() + seconds * 1000; ;) {
    const found = await holds();
    if (found) return found;
    if (Date.now() > end) throw new Error('This never happened: ' + holds);
    await rest(50);
  }
}
const store = (capture, work, data) => capture.component('ex-machine-workspace', work, data);
const placed = capture => eventually(30, () => capture.evaluate(() => !!document.querySelector('ex-start-place button')));
const focused = capture => eventually(30, () => capture.evaluate(field => document.activeElement?.matches(field), field));
/** One card of the agents that are installed. Pi is the one that costs nothing. */
const choose = (capture, agent = 'Pi') => press(capture, 'ex-session-welcome button', agent);
/** The first of these buttons that says this. */
const press = (capture, buttons, says) => capture.evaluate((buttons, says) => [...document.querySelectorAll(buttons)].find(button => button.textContent.includes(says)).click(), buttons, says);
const turnSays = (capture, words, seconds = 30) => eventually(seconds, () => capture.evaluate(words => document.querySelector('ex-turn')?.textContent.includes(words), words));
/** A second chat, from the keyboard. */
async function another(capture) {
  await capture.evaluate(() => document.activeElement?.blur()); await capture.press('n'); await focused(capture); await placed(capture); await rest(300);
}
async function pick(capture, place) {
  await capture.click('ex-start-place button'); await eventually(5, () => capture.evaluate(() => document.activeElement?.matches('.menu input')));
  await capture.cdp('Input.insertText', { text: place }); await rest(150);
}
/** Follows a message from Enter: when it is on screen, its conversation opens and the lead says its first word. */
async function send(capture, text) {
  await capture.fill(field, text);
  await capture.evaluate(text => {
    const seen = window.seen = { gaps: 0, lines: [] }, at = element => element && Math.round(element.getBoundingClientRect().top);
    window.addEventListener('keydown', () => { seen.enter = performance.now(); }, { capture: true, once: true });
    let before;
    const look = now => {
      if (seen.enter) {
        const over = document.querySelector('ex-start-chat'), chat = over ?? document.querySelector('ex-session-chat');
        const message = [...chat?.querySelectorAll('ex-message') ?? []].find(element => element.textContent.includes(text));
        if (message) seen.message ??= now; else if (seen.message) seen.gaps++;
        if (!over) seen.conversation ??= now;
        const line = chat?.querySelector('ex-turn .work-label')?.textContent.trim().replace(/\s+for .*/u, '');
        if (line && line !== seen.lines.at(-1)?.[1]) seen.lines.push([Math.round(now - seen.enter), line]);
        if (chat?.querySelector('ex-turn ex-markdown')?.textContent.trim()) seen.word ??= now;
        const top = at(message);
        if (before !== undefined && top !== undefined) seen.step = Math.max(seen.step ?? 0, Math.abs(top - before));
        before = top;
      }
      if (!seen.word) requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  }, text);
  await capture.press('Enter');
}
async function times(capture) {
  const seen = await capture.evaluate(() => { const { enter, message, conversation, word, gaps, step, lines } = window.seen, since = at => at && Math.round(at - enter); return { message: since(message), conversation: since(conversation), word: since(word), gaps, step, lines }; });
  assert.equal(seen.gaps, 0, 'the message is on screen in every frame');
  return seen;
}
const answered = (capture, seconds = 40) => eventually(seconds, () => capture.evaluate(() => !!window.seen.word));
const tasks = capture => store(capture, async ({ store }) => (await store.api.workspaceTasks(store.scopeId(), { projectId: null })).value.items);

export default async function* (capture) {
  assert(PARTS[part], 'FIRST_RUN_PART is one of ' + Object.keys(PARTS).join(', '));
  yield* PARTS[part](capture);
}

/** An unknown computer with two repositories. */
async function* first(capture) {
  await focused(capture);
  // From the start of the process, before anything of the app is loaded.
  const field = Math.round(await capture.evaluate(() => window.focusedAt) - process.getCreationTime());
  yield { name: 'first-before-ready', metadata: { appToField: field } };
  const spot = () => capture.evaluate(() => Math.round(document.querySelector('ex-start-chat textarea').getBoundingClientRect().top)), before = await spot();
  await placed(capture); await rest(300);
  assert.equal(await spot(), before, 'what comes later does not move the field');
  yield { name: 'first-ready' };
  await choose(capture);
  await send(capture, 'What is in this project?');
  for (const time of [60, 250, 500, 700]) { await rest(time); yield { name: 'first-sent-' + time }; }
  await answered(capture); await rest(900);
  yield { name: 'first-answered', metadata: await times(capture) };
  // The same in the dark and in a narrow window, with the keyboard alone.
  await capture.theme('dark'); await another(capture); await rest(300);
  yield { name: 'first-dark' };
  await capture.viewport(480, 760); await rest(700);
  yield { name: 'first-dark-narrow' };
  await send(capture, 'And what is new since yesterday?'); await answered(capture); await rest(900);
  yield { name: 'first-dark-narrow-answered' };
}

/** A computer without any repository. Later its window closes right after Enter. */
async function* nothing(capture) {
  await placed(capture); await choose(capture);
  await eventually(20, () => capture.evaluate(() => document.querySelector('ex-start-place').textContent.includes('a new repository')));
  await paste(capture);
  yield { name: 'nothing-picture' };
  await send(capture, 'Make a small page that shows this picture.');
  await rest(300); yield { name: 'nothing-sent' };
  await answered(capture); await rest(600);
  yield { name: 'nothing-answered', metadata: { ...await times(capture), folders: readdirSync(code()) } };
  assert.match(heard().at(-1), /sketch[^"]*\.png/u, 'the agent was told where the picture is');
  const asked = heard().length;
  await another(capture); await eventually(5, () => capture.evaluate(() => document.querySelector('ex-start-place').textContent.includes('small-page-that-shows')));
  yield { name: 'nothing-second' };
  await capture.fill(field, 'And write down how to start it.');
  // Another window keeps the app alive. This one goes before anything has answered.
  const shut = BrowserWindow.getAllWindows()[0];
  Menu.getApplicationMenu().items.find(item => item.label === 'File').submenu.items[0].click();
  const next = await eventually(10, () => BrowserWindow.getAllWindows().find(window => window !== shut && !window.webContents.isLoading()));
  await capture.press('Enter'); shut.close();
  await eventually(10, () => shut.isDestroyed());
  await follow(capture, next);
  await eventually(20, () => heard().length > asked); await rest(1500);
  const made = await eventually(20, async () => { const rows = await tasks(capture); return rows.length === 2 && rows; });
  yield { name: 'nothing-other-window', metadata: { tasks: made.map(task => [task.name, task.state, task.start ?? null]) } };
}

/** An address in the list of places, and one in the text. Neither is ever cloned twice. */
async function* clone(capture) {
  await placed(capture); await rest(300); await choose(capture);
  await pick(capture, 'https://git.example.com/team/analytics.git');
  await eventually(10, () => capture.evaluate(() => !!document.querySelector('[role="listbox"][aria-label^="Folders"] [role="option"]')));
  yield { name: 'clone-address' };
  await capture.press('Enter'); await focused(capture); await rest(200);
  yield { name: 'clone-chosen' };
  await send(capture, 'What does analytics measure?'); await rest(250);
  yield { name: 'clone-sent' };
  await answered(capture); await rest(600);
  yield { name: 'clone-answered', metadata: await times(capture) };
  for (const [name, text] of [['again', 'Compare it with https://git.example.com/team/analytics.git once more'], ['text', 'Read https://git.example.com/team/reports.git and tell me what it is']]) {
    await another(capture); await capture.fill(field, text); await rest(200); yield { name: 'clone-written-' + name };
    await send(capture, text); await answered(capture); await rest(400);
    yield { name: 'clone-' + name, metadata: await times(capture) };
  }
  assert.deepEqual((await tasks(capture)).map(task => task.projectName).sort(), ['analytics', 'analytics', 'reports']);
  const folders = readdirSync(code()).filter(name => !name.startsWith('.'));
  assert.deepEqual(folders.sort(), ['analytics', 'reports', 'shop', 'shop-api'], 'each address is cloned once');
}

/** An agent that is signed out, a checkout that fails, an engine that dies and a window that reloads. */
async function* trouble(capture) {
  await placed(capture); await rest(300); await choose(capture, 'Claude Code');
  await send(capture, 'Is anything broken here?');
  await eventually(30, () => capture.evaluate(() => /not signed in/u.test(document.querySelector('ex-session-chat')?.textContent ?? ''))); await rest(900);
  assert.equal(await capture.evaluate(() => [...document.querySelectorAll('ex-session-chat ex-turn .error, .undelivered, .feedback.error')].filter(element => element.textContent.includes('not signed in')).length), 1, 'it is said once');
  yield { name: 'trouble-signed-out' };
  const start = async (place, text) => {
    await another(capture); await choose(capture);
    await pick(capture, place); await capture.press('Enter'); await focused(capture); await rest(200);
    await send(capture, text);
  };
  const object = git(code('broken'), 'rev-parse', 'HEAD:src/main.js'), file = code('broken', '.git/objects', object.slice(0, 2), object.slice(2));
  renameSync(file, file + '.away');
  await start('broken', 'Repair what is broken.');
  await eventually(30, () => capture.evaluate(() => !!document.querySelector('ex-turn .error button'))); await rest(900);
  yield { name: 'trouble-setup-failed', metadata: await times(capture) };
  renameSync(file + '.away', file);
  await capture.evaluate(() => document.querySelector('ex-turn .error button').click());
  await rest(150); yield { name: 'trouble-setup-again' };
  await answered(capture); await rest(600);
  yield { name: 'trouble-setup-repaired', metadata: await times(capture) };

  await start('slow', 'Wait for the slow checkout.');
  await turnSays(capture, 'Preparing'); await rest(500);
  process.kill(engine(), 'SIGKILL');
  for (const time of [200, 600, 900]) { await rest(time); yield { name: 'trouble-engine-gone-' + time }; }
  await turnSays(capture, 'nothing is broken', 40); await rest(600);
  yield { name: 'trouble-engine-back', metadata: await times(capture) };
  assert.equal(heard().filter(text => text.startsWith('Wait for the slow')).length, 1, 'the agent got it once');

  await start('slow', 'Keep this through a reload.');
  await turnSays(capture, 'Preparing');
  await capture.evaluate(() => { window.before = true; });
  await capture.cdp('Page.reload');
  await eventually(20, () => capture.evaluate(() => !window.before && !!document.querySelector('ex-message')).catch(() => false)); await rest(200);
  yield { name: 'trouble-reloaded' };
  await turnSays(capture, 'nothing is broken', 40); await rest(600);
  yield { name: 'trouble-reload-answered' };
  assert.equal(heard().filter(text => text.startsWith('Keep this through')).length, 1, 'the agent got it once');
  forgive(capture);
}

/** Somebody who was here before writes while the engine still starts, and the engine dies in the first turn. */
async function* early(capture) {
  await placed(capture);
  const database = new DatabaseSync(join(home.folder, '../runtime/engine/engine.db'));
  database.prepare('INSERT INTO setting (key, value, revision, updated_at) VALUES (?, ?, 1, ?)').run('session.presets', JSON.stringify({ harness: 'pi', defaults: { pi: 'mine' },
    presets: [{ id: 'mine', name: 'Small', harness: 'pi', selection: { model: 'scripted/small', effort: null, fast: false } }] }), Date.now());
  database.close();
  await capture.evaluate(() => { window.before = true; });
  process.kill(engine(), 'SIGKILL'); await capture.cdp('Page.reload');
  await eventually(20, () => capture.evaluate(field => !window.before && document.activeElement?.matches(field), field).catch(() => false));
  await send(capture, 'Is there anything to clean up here?');
  yield { name: 'early-waits' };
  await answered(capture); await rest(700);
  yield { name: 'early-answered', metadata: await times(capture) };

  await another(capture); await send(capture, 'Think slowly about this.');
  await turnSays(capture, 'Working'); await rest(800);
  process.kill(engine(), 'SIGKILL');
  await turnSays(capture, 'The agent stopped before it answered', 40); await rest(400);
  yield { name: 'early-engine-died' };
  await press(capture, 'ex-session-chat ex-turn .error button', 'Edit and send'); await rest(400);
  assert.equal(await capture.evaluate(() => document.querySelector('ex-session-chat textarea').value), 'Think slowly about this.');
  yield { name: 'early-given-back' };
  forgive(capture);
}

/** A server that cannot be reached: writing works, and the message waits. */
async function* remote(capture) {
  await placed(capture); await capture.component('ex-machine-app', app => app.home()); await rest(700);
  yield { name: 'remote-home' };
  await press(capture, 'ex-machine-home button', 'Add a server');
  await eventually(5, () => capture.evaluate(() => !!document.querySelector('ex-add-machine input'))); await rest(500);
  await capture.fill('ex-add-machine input', 'nobody@127.0.0.1:9'); await rest(300);
  yield { name: 'remote-add' };
  await capture.press('Enter'); await rest(300); await capture.press('Enter');
  await focused(capture); await rest(900);
  await send(capture, 'What runs on this server?'); await rest(600);
  yield { name: 'remote-sent' };
  await turnSays(capture, 'refused the SSH connection'); await rest(400);
  yield { name: 'remote-refused' };
  // The message goes back to the field, and the place under it says the same.
  await capture.evaluate(() => document.querySelector('ex-start-chat ex-message button[aria-label^="Edit"]').click()); await rest(600);
  assert.match(await capture.evaluate(() => document.querySelector('ex-start-chat .notice').textContent), /could not be reached yet\. The server refused the SSH connection\. Trying again/u);
  yield { name: 'remote-given-back' };
  forgive(capture);
}

/** Two repositories, a question, a result, and the end of it. */
async function* goal(capture) {
  await placed(capture); await rest(300); await choose(capture);
  await send(capture, 'Show the price on the site and serve it from the API, both today.');
  await answered(capture); await rest(500);
  yield { name: 'goal-begins', metadata: await times(capture) };
  await eventually(40, () => capture.evaluate(() => !!document.querySelector('ex-lead-dock .question'))); await rest(700);
  yield { name: 'goal-question' };
  await capture.evaluate(() => document.activeElement?.blur()); await capture.press('1'); await rest(200);
  await press(capture, 'ex-lead-answer button', 'With the currency sign');
  await rest(700); yield { name: 'goal-answered' };
  await eventually(40, () => capture.evaluate(() => /Ready to review/u.test(document.querySelector('ex-lead-dock')?.textContent ?? ''))); await rest(900);
  assert(await capture.evaluate(() => { const { scrollHeight, scrollTop, clientHeight } = document.querySelector('ex-chat-scroll .viewport'); return scrollHeight - scrollTop - clientHeight <= 1; }), 'the conversation is at its end');
  yield { name: 'goal-ready' };
  await press(capture, 'ex-lead-dock button', 'Review'); await rest(900);
  yield { name: 'goal-result' };
  await press(capture, 'ex-lead-result button', 'Accept'); await rest(1200);
  yield { name: 'goal-accepted', metadata: { troubles: await store(capture, ({ leads }) => leads.cards()[0].troubles ?? []) } };
  await press(capture, 'ex-lead-result button', 'Close goal'); await rest(700);
  yield { name: 'goal-closing' };
  await press(capture, '[role=dialog] button', 'Close goal');
  await eventually(20, async () => !(await tasks(capture)).length); await rest(700);
  // Nothing was pushed or merged. The price is on a branch of its own in each repository.
  for (const name of ['shop', 'shop-api']) assert.equal(git(code(name), 'log', '--all', '--format=%h', '--', 'src/price.js').split('\n').length > 0 && git(code(name), 'log', 'main', '--format=%h', '--', 'src/price.js'), '');
  yield { name: 'goal-closed' };
}

/** Everything that reached an agent, in this order. */
function heard() {
  const file = join(home.out, 'heard.jsonl');
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
}
function engine() {
  if (process.platform !== 'win32') return Number(execFileSync('pgrep', ['-P', String(process.pid), 'elevenex-engine'], { encoding: 'utf8' }));
  const script = `(Get-CimInstance Win32_Process -Filter "ParentProcessId = ${process.pid} and Name = 'elevenex-engine.exe'").ProcessId`;
  return Number(execFileSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf8' }));
}
/** What the page had asked for when the engine or the machine was gone was never answered. */
function forgive(capture) {
  const { errors } = capture.connection.report;
  assert(errors.every(error => /net::ERR_(?:FAILED|BLOCKED_BY_CLIENT)/u.test(error)), errors.join('\n'));
  errors.length = 0;
}
/** The capture goes on with another window of the app. */
async function follow(capture, window) {
  const next = new Capture(window, capture.nativeTheme, capture.options, capture.connection.report);
  await next.initialize();
  Object.assign(capture, { window: next.window, connection: next.connection, input: next.input, motion: next.motion });
  await eventually(20, () => capture.evaluate(() => !!document.querySelector('ex-machine-workspace') || void document.querySelector('[data-machine="local"]')?.click()));
}
/** A picture, as if it was copied somewhere else. */
async function paste(capture) {
  await capture.evaluate(async field => {
    const canvas = Object.assign(document.createElement('canvas'), { width: 320, height: 200 }), paint = canvas.getContext('2d');
    paint.fillStyle = '#0f766e'; paint.fillRect(0, 0, 320, 200); paint.fillStyle = '#f0fdfa'; paint.fillRect(24, 24, 180, 28);
    const picture = await new Promise(done => canvas.toBlob(done, 'image/png')), data = new window.DataTransfer();
    data.items.add(new window.File([picture], 'sketch.png', { type: 'image/png' }));
    document.querySelector(field).dispatchEvent(new window.ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, field);
  await eventually(5, () => capture.evaluate(() => !!document.querySelector('ex-start-chat ex-composer .thumbnail'))); await rest(200);
}
