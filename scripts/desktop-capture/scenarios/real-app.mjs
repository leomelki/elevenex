import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { app } from 'electron';

/**
 * An app of a task in the product, with the real engine and helper: it is
 * allowed, seen, used, resized, lost with a crash of the engine, started again
 * and ended with its task. Windows only. It shows a small window on the screen
 * for some seconds and needs one that is not locked. `app-host` has to be beside
 * the engine, as in `apps/desktop/.stage/engine/<version>`.
 *   pnpm desktop:capture scripts/desktop-capture/scenarios/real-app.mjs --engine <elevenex-engine>
 */
const id = '79899b23-e16c-435d-9a57-22b0c5b407ce';
const pause = ms => new Promise(done => setTimeout(done, ms));

async function eventually(seconds, holds) {
  for (const end = Date.now() + seconds * 1000; ;) {
    const found = await holds();
    if (found) return found;
    if (Date.now() > end) throw new Error('This never happened: ' + holds);
    await pause(50);
  }
}
function repository() {
  const folder = join(app.getPath('userData'), 'repository');
  mkdirSync(folder, { recursive: true });
  copyFileSync(resolve('apps/engine/crates/apps/tests/window.ps1'), join(folder, 'window.ps1'));
  const git = (...args) => execFileSync('git', args, { cwd: folder, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  for (const [name, value] of [['user.name', 'Test'], ['user.email', 'test@example.com'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) git('config', name, value);
  git('add', '.');
  git('commit', '-q', '-m', 'Begin');
  return folder;
}
function find(folder, name) {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isFile() && entry.name === name) return path;
    const inside = entry.isDirectory() && find(path, name);
    if (inside) return inside;
  }
  return null;
}
const powershell = script => execFileSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf8', maxBuffer: 16 << 20 }).trim();
const engine = () => Number(powershell(`(Get-CimInstance Win32_Process -Filter "ParentProcessId = ${process.pid} and Name = 'elevenex-engine.exe'").ProcessId`));
const alive = ids => powershell(`@(Get-Process -Id ${ids.join(',')} -ErrorAction SilentlyContinue).Count`) !== '0';

export default async function* (capture) {
  assert.equal(process.platform, 'win32', 'This scenario opens a Windows app.');
  const folder = repository(), times = {};
  await capture.waitFor(() => document.querySelector('[data-machine="local"]'));
  await capture.evaluate(() => {
    window.phases = [];
    window.elevenex.onBackendChanged(status => window.phases.push(status.phase));
    window.part = selector => { const element = document.querySelector(selector); return element && window.ng.getComponent(element); };
    window.output = async () => {
      const { scopeId, taskId, selected } = window.part('ex-task-apps');
      const reply = await window.elevenex.taskAppOutput(scopeId(), taskId(), selected(), 0);
      return reply.ok ? reply.value.text : '';
    };
  });
  await capture.click('[data-machine="local"]');
  const ready = () => eventually(30, () => capture.evaluate(() => window.phases.at(-1) === 'ready'));
  await ready();
  const workspace = (work, data) => capture.component('ex-machine-workspace', work, data);
  await capture.waitFor(() => document.querySelector('ex-new-project input'));
  await workspace((component, path) => component.store.createProject({ project: { name: 'Example', look: 'letters', hue: 'ocean', repos: [{ path }] } }), folder);
  await capture.waitFor(() => !document.querySelector('ex-new-project'));
  await workspace(component => component.store.openNewTask());
  await workspace(component => component.store.createTask({ title: 'Look around', branch: 'look-around', existing: false, base: null, workspace: 'auto' }));
  await eventually(30, () => workspace(component => component.store.selected() && component.readyTargetId()));
  const task = await workspace(component => component.readyTargetId());

  // As if an agent had asked for it before the engine was started: nothing else can without a real one.
  const database = new DatabaseSync(find(app.getPath('userData'), 'engine.db'));
  const command = ['powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'window.ps1'];
  database.prepare('INSERT INTO app_run (id, task_id, request_id, digest, launch, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, task, 'request', 'digest', JSON.stringify({ name: 'Window', what: { program: command } }), 'asking', Date.now());
  database.close();
  const restart = async () => {
    const scope = () => workspace(({ store, readyTargetId }) => !store.offline() && readyTargetId() && store.scopeId());
    const before = await scope();
    await capture.evaluate(() => { window.phases.length = 0; });
    process.kill(engine(), 'SIGKILL');
    await ready();
    await eventually(30, async () => { const now = await scope(); return now && now !== before; });
    await pause(1000);
  };
  await restart();
  const link = runId => workspace((component, runId) => component.store.openApp({ ...component.store.selected(), runId }), runId);
  await link(id);
  // The panel slides in.
  await eventually(10, () => capture.evaluate(() => {
    const box = document.querySelector('ex-task-apps .command')?.getBoundingClientRect();
    const still = !!box && box.width > 200 && box.left === window.left;
    window.left = box?.left;
    return still;
  }));
  assert.equal(await capture.evaluate(() => document.querySelector('ex-task-apps .command').textContent), command.join(' '));
  yield { name: 'asks' };

  const live = () => eventually(30, () => capture.evaluate(() => window.part('ex-app-stream')?.live()));
  const printed = async words => eventually(20, async () => (await capture.evaluate(() => window.output())).includes(words));
  const processes = async () => {
    await printed('up ');
    return (await capture.evaluate(() => window.output())).split(/\r?\n/).find(line => line.startsWith('up ')).split(' ').slice(1).map(Number);
  };
  let began = performance.now();
  await capture.click('ex-task-apps .actions button[data-variant=primary]');
  await live();
  times.launch = Math.round(performance.now() - began);
  const first = await processes();
  await pause(300);
  yield { name: 'runs' };

  // The window is 400 wide and 300 high without its frame, whatever the screen makes of that.
  const size = () => capture.evaluate(() => { const { width, height } = document.querySelector('ex-app-stream canvas'); return { width, height }; });
  const before = await size(), scale = before.width / 402, title = before.height - 301 * scale;
  const place = (x, y) => capture.evaluate(({ x, y }) => {
    const canvas = document.querySelector('ex-app-stream canvas'), box = canvas.getBoundingClientRect();
    return { x: box.left + x * box.width / canvas.width, y: box.top + y * box.height / canvas.height };
  }, { x: x * scale, y: title + y * scale });
  const click = async (x, y) => {
    const point = await place(x, y);
    await capture.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
    for (const type of ['mousePressed', 'mouseReleased']) await capture.cdp('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
  };
  const color = async (x, y) => capture.evaluate(({ x, y }) => [...document.querySelector('ex-app-stream canvas').getContext('2d').getImageData(x, y, 1, 1).data.slice(0, 3)],
    { x: Math.round(x * scale), y: Math.round(title + y * scale) });
  const red = await color(200, 200);
  assert(red.every((part, index) => Math.abs(part - [200, 40, 40][index]) <= 6), `(200, 40, 40) is shown as (${red})`);

  await click(100, 30);
  for (const key of 'hey') {
    await capture.cdp('Input.dispatchKeyEvent', { type: 'keyDown', key, code: 'Key' + key.toUpperCase(), text: key });
    await capture.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key, code: 'Key' + key.toUpperCase() });
  }
  await printed('text 3');
  // One click from here to the app and back as a picture is what a person feels.
  await capture.evaluate(() => {
    const canvas = document.querySelector('ex-app-stream canvas'), context = canvas.getContext('2d'), draw = context.drawImage.bind(context);
    context.drawImage = (...args) => { draw(...args); window.drawn = performance.now(); };
  });
  const answers = [];
  for (let count = 0; count < 5; count++) {
    await pause(300);
    const clicked = await capture.evaluate(() => performance.now());
    await capture.cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', text: 'a' });
    answers.push(Math.round(await eventually(5, () => capture.evaluate(clicked => window.drawn > clicked && window.drawn - clicked, clicked))));
  }
  times.keyToPicture = answers;
  await click(60, 110);
  await pause(500);
  yield { name: 'list-open' };
  await click(40, 142);
  await printed('chose ');
  // A click for a picture that has just been replaced is refused.
  await pause(500);
  await click(150, 72);
  await printed('grown');
  await eventually(10, async () => (await size()).width > before.width);
  await pause(300);
  await capture.click('ex-task-apps button[aria-label=Logs]');
  await capture.waitFor(() => document.querySelector('ex-task-apps .logs pre')?.textContent.includes('grown'));
  await pause(700);
  yield { name: 'larger-with-output' };

  // The engine dies. The app goes with it, and nobody says otherwise.
  await restart();
  await eventually(20, () => capture.evaluate(() => window.part('ex-task-apps')?.run()?.state === 'lost'));
  assert.equal(alive(first), false, 'the app outlived the engine');
  yield { name: 'lost' };
  began = performance.now();
  await capture.evaluate(() => [...document.querySelectorAll('ex-task-apps .ended button')].find(button => button.textContent.includes('Launch again')).click());
  await live();
  times.again = Math.round(performance.now() - began);
  const second = await processes();
  assert(alive(second));

  // Finishing the task ends it.
  const finished = await workspace(({ store }, taskId) => store.api.workspaceFinishTask(store.scopeId(), { taskId, confirmStop: true, confirmedApps: 1 }), task);
  assert(finished.ok, JSON.stringify(finished));
  assert.equal(alive(second), false, 'the app outlived its task');
  // What the page had asked for while the engine died was never answered.
  const { errors } = capture.connection.report;
  assert(errors.every(error => error.includes('net::ERR_FAILED')), errors.join('\n'));
  errors.length = 0;
  yield { name: 'ended', metadata: { times } };
}
