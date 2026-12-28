// Starts the engine's binary on a folder of its own and measures it with the
// agents installed on this machine. Sends no prompt.
//   node measure.mjs <binary> <repository to clone>
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';

const [binary, source] = process.argv.slice(2).map(path => resolve(path));
const folder = mkdtempSync(join(tmpdir(), 'engine-measure-'));
const key = randomBytes(32).toString('hex');
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(ELEVENEX|ELECTRON)_/.test(name)));
let url;

/** The engine says on one line when it can be used, and where. */
async function start() {
  const began = performance.now();
  const child = spawn(binary, { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true, env });
  child.stdin.write(JSON.stringify({ data: join(folder, 'data'), key, listen: { port: 0 } }) + '\n');
  const { value } = await createInterface(child.stdout)[Symbol.asyncIterator]().next();
  url = 'http://127.0.0.1:' + JSON.parse(value).port;
  return { child, took: performance.now() - began, exited: new Promise(done => child.once('exit', done)) };
}
/** Resident and private MiB, CPU seconds, and the names of child processes. */
function look(pid) {
  if (process.platform !== 'win32') {
    const [rss, time] = execFileSync('ps', ['-o', 'rss=,time=', '-p', String(pid)], { encoding: 'utf8' }).trim().split(/\s+/);
    return { rss: Math.round(rss / 1024), time };
  }
  const script = `$p = Get-Process -Id ${pid}; $c = Get-CimInstance Win32_Process -Filter "ParentProcessId=${pid}"; ` +
    `ConvertTo-Json @{ rss = $p.WorkingSet64; private = $p.PrivateMemorySize64; cpu = $p.TotalProcessorTime.TotalSeconds; threads = $p.Threads.Count; children = @($c | ForEach-Object { $_.Name }) }`;
  const seen = JSON.parse(execFileSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf8' }));
  const mib = bytes => Math.round(bytes / 1048576 * 10) / 10;
  return { ...seen, rss: mib(seen.rss), private: mib(seen.private) };
}
async function call(path, body, method = body ? 'POST' : 'GET') {
  const response = await fetch(url + path, { method, headers: { 'X-Elevenex-Key': key,
    ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body && JSON.stringify(body) });
  const text = await response.text();
  if (!response.ok) throw new Error(method + ' ' + path + ': ' + response.status + ' ' + text);
  return text ? JSON.parse(text) : null;
}
/** Follow a stream: `next()` gives its events in turn. */
async function follow(path) {
  const stop = new AbortController();
  const { body } = await fetch(url + path, { signal: stop.signal, headers: { 'X-Elevenex-Key': key } });
  const pieces = body.pipeThrough(new TextDecoderStream())[Symbol.asyncIterator]();
  let text = '';
  return {
    stop: () => stop.abort(),
    async next() {
      for (;;) {
        const end = text.indexOf('\n\n');
        if (end < 0) { const { value, done } = await pieces.next(); if (done) throw new Error(path + ' ended'); text += value; continue; }
        const event = text.slice(0, end); text = text.slice(end + 2);
        const data = event.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5)).join('\n');
        if (data) return JSON.parse(data);
      }
    },
  };
}
async function time(name, path, body, runs = 200) {
  const took = [];
  for (let n = 0; n < runs; n++) { const began = performance.now(); await call(path, body); took.push(performance.now() - began); }
  const first = took[0];
  took.sort((a, b) => a - b);
  const at = share => took[Math.min(runs - 1, Math.floor(runs * share))].toFixed(2);
  console.log(name.padEnd(28), 'first', first.toFixed(1).padStart(7), ' p50', at(0.5).padStart(7), ' p95', at(0.95).padStart(7), 'ms');
}

let engine = await start();
try {
  console.log('first start            ', engine.took.toFixed(0), 'ms');
  await sleep(5000);
  console.log('idle                   ', JSON.stringify(look(engine.child.pid)));
  const repository = join(folder, 'repository');
  execFileSync('git', ['clone', '-q', '--no-hardlinks', source, repository]);
  const root = '/api/desktop-workspace';
  const project = await call(root + '/projects', { name: 'Measured', path: repository });
  const repoId = project.repositories.items[0].id;
  let began = performance.now();
  const { id: task } = await call(root + '/tasks', { repoId, name: 'Measure', requestId: randomUUID() });
  while ((await call(root + '/tasks/' + task)).state === 'preparing') await sleep(20);
  console.log('new task ready         ', (performance.now() - began).toFixed(0), 'ms');
  const session = (await call(`${root}/tasks/${task}/sessions?view=roots`)).items[0].id;
  const chat = `${root}/tasks/${task}/sessions/${session}/chat`;
  await time('info', '/api/info');
  await time('projects', root + '/projects?limit=50');
  await time('tasks', root + '/tasks?limit=50&state=active');
  await time('sessions', `${root}/tasks/${task}/sessions?view=roots&limit=20`);
  await time('git summary', `${root}/tasks/${task}/git`);
  await time('branches', `${root}/branches?repoId=${repoId}&includeRemote=true`);
  await time('conversation', chat, undefined, 100);
  const worktrees = execFileSync('git', ['-C', repository, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' });
  const checkout = worktrees.split('\n').filter(line => line.startsWith('worktree ')).at(-1).slice(9).trim();
  writeFileSync(join(checkout, 'measured.txt'), 'one\n');
  const reviews = async who => {
    await time('review files, ' + who, `${root}/tasks/${task}/review/files?comparison=branch`, undefined, 50);
    await time('commit preview, ' + who, `${root}/tasks/${task}/commit-preview`, { includeUnstaged: true }, 50);
  };
  await reviews('unwatched');
  // A window that shows the task has it watched, and is told what changes.
  began = performance.now();
  const window = await follow(`${root}/events?task=${task}`);
  const git = async () => { for (;;) { const { git } = await window.next(); if (git) return git; } };
  let { changesRevision } = await git();
  console.log('window has the summary ', (performance.now() - began).toFixed(0), 'ms');
  await reviews('watched');
  const told = [];
  for (let n = 0; n < 10; n++) {
    await sleep(300);
    began = performance.now();
    writeFileSync(join(checkout, 'measured.txt'), 'two\n'.repeat(n + 2));
    for (let now = changesRevision; now === changesRevision; now = (await git()).changesRevision) ;
    told.push(performance.now() - began);
  }
  console.log('an edit is announced   ', told.map(ms => ms.toFixed(0)).join(' '), 'ms');
  await reviews('after edits');
  window.stop();
  const code = '/api/code-workspaces/' + task, { identity } = await call(code);
  await time('editor directory', code + '/directory', { identity, path: '/' }, 100);
  await time('editor file names', code + '/filenames', { identity, query: 'readme' }, 50);
  began = performance.now();
  const known = await call(chat + '/catalog?provider=claude').catch(error => error.message);
  console.log('models of Claude Code  ', (performance.now() - began).toFixed(0), 'ms', known.models?.length ?? known);
  console.log('after opening          ', JSON.stringify(look(engine.child.pid)));
  await sleep(110_000);
  const before = look(engine.child.pid);
  await sleep(60_000);
  const after = look(engine.child.pid);
  console.log('nobody looks           ', JSON.stringify(after));
  console.log('CPU in an idle minute  ', ((after.cpu - before.cpu) * 1000).toFixed(0), 'ms');
  began = performance.now();
  engine.child.stdin.end();
  const code0 = await engine.exited;
  console.log('closed                 ', (performance.now() - began).toFixed(0), 'ms, exit code', code0);
  engine = await start();
  console.log('second start           ', engine.took.toFixed(0), 'ms');
} finally {
  engine.child.stdin.end();
  await Promise.race([engine.exited, sleep(8000).then(() => engine.child.kill())]);
  rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
