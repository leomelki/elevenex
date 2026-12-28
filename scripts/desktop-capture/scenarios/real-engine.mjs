import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { app } from 'electron';

/**
 * The product with a real engine: from a folder to a task, its terminal through
 * a reload and a crash of the engine, and its editor. Sends no prompt. The first
 * run downloads the editor and keeps it in `artifacts` for the next one.
 *   pnpm desktop:capture scripts/desktop-capture/scenarios/real-engine.mjs --engine <elevenex-engine>
 */
const windows = process.platform === 'win32';

function repository() {
  const folder = join(app.getPath('userData'), 'repository');
  mkdirSync(join(folder, 'src'), { recursive: true });
  writeFileSync(join(folder, 'README.md'), '# Example\n\nSee [the answer](src/main.ts).\n');
  writeFileSync(join(folder, 'src/main.ts'), 'export const answer = 42;\n');
  writeFileSync(join(folder, 'package.json'), JSON.stringify({ name: 'example', scripts: { greet: 'node -e "console.log(\'hello from a script\')"' } }, null, 2) + '\n');
  const git = (...args) => execFileSync('git', args, { cwd: folder, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  for (const [name, value] of [['user.name', 'Test'], ['user.email', 'test@example.com'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) git('config', name, value);
  git('add', '.');
  git('commit', '-q', '-m', 'Begin');
  return folder;
}
/** Our engine and everything it started: name, id and memory in MiB. */
function processes() {
  if (!windows) {
    const all = execFileSync('ps', ['-eo', 'pid=,ppid=,rss=,comm='], { encoding: 'utf8' }).trim().split('\n')
      .map(line => line.trim().split(/\s+/)).map(([id, parent, rss, ...name]) => ({ id: +id, parent: +parent, mib: rss / 1024, name: name.join(' ') }));
    return tree(all);
  }
  const script = 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,WorkingSetSize,PrivatePageCount | ConvertTo-Json -Compress';
  const rows = JSON.parse(execFileSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf8', maxBuffer: 16 << 20 }));
  return tree(rows.map(row => ({ id: row.ProcessId, parent: row.ParentProcessId, name: row.Name, mib: row.WorkingSetSize / 1048576, privateMib: row.PrivatePageCount / 1048576 })));
}
function tree(all) {
  const engine = all.find(row => row.parent === process.pid && /elevenex-engine/.test(row.name));
  if (!engine) return [];
  const found = [engine];
  for (const row of found) found.push(...all.filter(other => other.parent === row.id && !found.includes(other)));
  return found.map(({ id, name, mib, privateMib }) => ({ id, name, mib: Math.round(mib * 10) / 10, privateMib: Math.round(privateMib * 10) / 10 }));
}

/** What the page is asked for all the time. A reload takes it away. */
const helpers = `
  window.part = selector => { const element = document.querySelector(selector); return element && window.ng?.getComponent ? window.ng.getComponent(element) : null; };
  window.terminalText = () => {
    const active = window.part('ex-task-terminal')?.attached?.surface.terminal.buffer.active;
    return active ? Array.from({ length: active.length }, (_, row) => active.getLine(row)?.translateToString(true)).join('\\n').trim() : '';
  };`;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function eventually(seconds, holds) {
  for (const end = Date.now() + seconds * 1000; ;) {
    const found = await holds();
    if (found) return found;
    if (Date.now() > end) throw new Error('This never happened: ' + holds);
    await pause(50);
  }
}
const shows = (capture, text) => capture.waitFor(text => window.terminalText().includes(text), text);
async function type(capture, text) {
  for (const key of text) {
    await capture.cdp('Input.dispatchKeyEvent', { type: 'keyDown', key, text: key, unmodifiedText: key });
    await capture.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key });
  }
}

export default async function* (capture) {
  const folder = repository(), times = {};
  const timed = async (name, work) => { const began = performance.now(); const result = await work(); times[name] = Math.round(performance.now() - began); return result; };
  await capture.waitFor(() => document.querySelector('[data-machine="local"]'));
  const equip = () => capture.cdp('Runtime.evaluate', { expression: helpers });
  await equip();
  await capture.evaluate(() => {
    window.phases = [];
    window.elevenex.onBackendChanged(status => window.phases.push([status.phase, performance.now()]));
  });
  await capture.click('[data-machine="local"]');
  await capture.waitFor(() => window.phases.at(-1)?.[0] === 'ready');
  times.engineStart = await capture.evaluate(() => Math.round(window.phases.find(([phase]) => phase === 'ready')[1] - window.phases.find(([phase]) => phase === 'starting')[1]));
  const workspace = (work, data) => capture.component('ex-machine-workspace', work, data);
  await capture.waitFor(() => document.querySelector('ex-new-project input'));
  await timed('createProject', () => workspace((component, path) => component.store.createProject({ project: { name: 'Example', look: 'letters', hue: 'ocean', repos: [{ path }] } }), folder));
  await capture.waitFor(() => !document.querySelector('ex-new-project'));
  await workspace(component => component.store.openNewTask());
  await timed('createTask', async () => {
    await workspace(component => component.store.createTask({ title: 'Look around', branch: 'look-around', existing: false, base: null, workspace: 'auto' }));
    await capture.waitFor(() => window.part('ex-machine-workspace').store.selectedTask()?.state === 'ready');
  });

  await timed('openTerminal', async () => {
    await workspace(component => component.access.tool('terminal'));
    await capture.waitFor(() => window.part('ex-task-terminal')?.current()?.status === 'idle');
  });
  await capture.click('.surface .xterm');
  // How long a key takes until the shell has echoed it and it is on screen.
  const keys = await capture.component('ex-task-terminal', async component => {
    const { terminal } = component.attached.surface, took = [];
    for (const key of 'echo typed-by-hand') {
      const before = terminal.buffer.active.cursorX, began = performance.now();
      terminal.input(key, true);
      while (terminal.buffer.active.cursorX === before) await new Promise(resolve => { const parsed = terminal.onWriteParsed(() => { parsed.dispose(); resolve(); }); setTimeout(resolve, 1000); });
      took.push(performance.now() - began);
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    return took.sort((a, b) => a - b).map(ms => Math.round(ms * 10) / 10);
  });
  await capture.press('Enter');
  await shows(capture, 'echo typed-by-hand\ntyped-by-hand');
  const memory = processes(), checkout = await capture.evaluate(() => window.part('ex-task-terminal').current().cwd);
  yield { name: 'terminal', metadata: { times, echo: { median: keys[keys.length >> 1], slowest: keys.at(-1) }, memory } };

  // Reload the window while a program prints. It goes on, and nothing is lost.
  await type(capture, 'node -e "let n=0;const t=setInterval(()=>{console.log(\'line \'+ ++n);if(n===200){clearInterval(t);console.log(\'all\'+\'-done\')}},10)"');
  await capture.press('Enter');
  await shows(capture, 'line 20\n');
  await capture.evaluate(() => { window.before = true; });
  await capture.cdp('Page.reload');
  await capture.waitFor(() => !window.before && document.querySelector('[data-machine="local"], ex-machine-workspace'));
  await equip();
  await capture.waitFor(() => !!window.part('ex-machine-workspace') || void document.querySelector('[data-machine="local"]')?.click());
  await capture.waitFor(() => window.part('ex-machine-workspace').store.selectedTask()?.state === 'ready');
  if (!await capture.evaluate(() => !!window.part('ex-task-terminal'))) await workspace(component => component.access.tool('terminal'));
  await shows(capture, 'all-done');
  const lines = (await capture.evaluate(() => window.terminalText())).match(/^line \d+$/gm).map(line => +line.slice(5));
  assert.deepEqual(lines, lines.map((_, index) => lines[0] + index), 'every line is there once');
  assert.equal(lines.at(-1), 200);
  yield { name: 'terminal-after-reload', metadata: { lines: lines.length } };
  await capture.theme('light');
  yield 'terminal-light';

  // The editor, in the same task. It measures itself, so it needs the real scale of this screen.
  await capture.cdp('Emulation.clearDeviceMetricsOverride');
  const installed = join(app.getPath('userData'), 'code-runtimes'), kept = resolve('artifacts/desktop-capture/code-runtimes');
  if (existsSync(kept)) cpSync(kept, installed, { recursive: true });
  await timed('openEditor', async () => {
    await workspace(component => component.access.tool('code'));
    await eventually(120, () => capture.evaluate(() => window.part('ex-code-panel')?.store.state()?.phase === 'ready'));
  });
  if (!existsSync(kept)) cpSync(installed, kept, { recursive: true });
  const code = () => capture.window.webContents.mainFrame.framesInSubtree.find(frame => frame.url.startsWith('https://') && frame.parent === capture.window.webContents.mainFrame);
  const inEditor = expression => code().executeJavaScript(expression);
  await capture.component('ex-code-panel', component => component.store.openFile({ path: 'src/main.ts', line: 1 }));
  await eventually(10, () => inEditor("document.querySelector('.view-lines')?.textContent.replace(/\\u00a0/g, ' ').includes('answer = 42')"));
  await eventually(10, () => capture.component('ex-code-panel', component => !component.frameLoading()));
  const notice = () => capture.component('ex-code-panel', component => component.store.error());
  yield { name: 'editor', metadata: { times, notice: await notice() } };

  // The editor saves by itself, in the checkout of the task.
  // A command of the editor, because only a window in front of all others gets keys into a frame.
  await inEditor("import('/assets/out/vs/workbench/workbench.web.main.internal.js').then(({ commands }) => commands.executeCommand('editor.action.commentLine'))");
  await eventually(10, () => readFileSync(join(checkout, 'src/main.ts'), 'utf8') === '// export const answer = 42;\n');
  yield { name: 'editor-saved', metadata: { notice: await notice() } };
  await capture.theme('dark');
  await pause(1000); // Colours fade, in the editor's own frame as well.
  yield 'editor-dark';

  // The engine dies. The app starts another, and everything is there again.
  await workspace(component => component.access.tool('terminal'));
  const [engine] = processes();
  await capture.evaluate(() => { window.phases = []; window.elevenex.onBackendChanged(status => window.phases.push([status.phase, performance.now()])); });
  process.kill(engine.id, 'SIGKILL');
  await eventually(20, () => capture.evaluate(() => window.phases.at(-1)?.[0] === 'ready'));
  await eventually(20, () => capture.evaluate(() => window.part('ex-task-terminal')?.current()?.status === 'idle'));
  await capture.waitFor(() => window.terminalText());
  // What the page had asked for while the engine died or the page was reloaded was never answered.
  const { errors } = capture.connection.report;
  assert(errors.every(error => error.includes('net::ERR_FAILED')), errors.join('\n'));
  errors.length = 0;
  yield { name: 'after-a-crash', metadata: { phases: await capture.evaluate(() => window.phases.map(([phase, at]) => [phase, Math.round(at - window.phases[0][1])])), engine: processes()[0] } };
}
