// The built app on a real engine: an editor with unsaved text moves to a window of its
// own, outlives the window it came from, and saves.
//   ELEVENEX_DESKTOP_DEV_ENGINE=<elevenex-engine> ELEVENEX_CODE_SMOKE_CACHE=<folder with an
//   installed editor> electron test/code-window-smoke.cjs
const profile = require('./disposable-folder.cjs')('code-window');
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdirSync, writeFileSync } = require('node:fs');
const { cp, mkdir, readFile } = require('node:fs/promises');
const { dirname, join } = require('node:path');
const cache = process.env.ELEVENEX_CODE_SMOKE_CACHE;
if (!cache) throw new Error('Set ELEVENEX_CODE_SMOKE_CACHE to a folder with an installed editor.');
process.env.ELEVENEX_DESKTOP_DEV_ENGINE ??= join(dirname(require.resolve('../package.json')), '../engine/target/debug', process.platform === 'win32' ? 'elevenex-engine.exe' : 'elevenex-engine');
process.env.ELEVENEX_TASK_APP_RUNTIME_DIR = profile;
app.setPath('appData', profile);
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
const repository = join(profile, 'repository');
mkdirSync(join(repository, 'src'), { recursive: true });
writeFileSync(join(repository, 'src/workspace.ts'), 'export const first = 1;\n');
for (const args of [['init', '-q', '-b', 'main'], ['config', 'user.name', 'Test'], ['config', 'user.email', 'test@example.com'], ['config', 'commit.gpgsign', 'false'], ['config', 'core.autocrlf', 'false'], ['add', '.'], ['commit', '-q', '-m', 'Begin']])
  execFileSync('git', args, { cwd: repository, stdio: 'ignore' });
const deadline = setTimeout(() => { console.error('Code window smoke deadline'); app.exit(1); }, 120_000);
async function wait(check, message, ms = 30_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { const result = await check(); if (result) return result; } catch { /* It is not there yet. */ } await new Promise(resolve => setTimeout(resolve, 40)); }
  throw new Error(message);
}
// The engine that the app starts is asked for a project and a task as well.
const engineModule = require('../dist/backend/engine');
const { startEngine } = engineModule;
let engine;
engineModule.startEngine = async (...args) => engine = await startEngine(...args);
async function ask(path, body) {
  const response = await fetch(engine.url + path, { method: body ? 'POST' : 'GET', headers: { 'X-Elevenex-Key': engine.key, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  const value = await response.json();
  assert.equal(response.ok, true, path + ': ' + JSON.stringify(value));
  return value;
}
require('../dist/main');
app.whenReady().then(async () => {
  await mkdir(join(app.getPath('userData'), 'code-runtimes'), { recursive: true });
  await cp(join(cache, '1.144.0'), join(app.getPath('userData'), 'code-runtimes/1.144.0'), { recursive: true });
  const parent = await wait(() => BrowserWindow.getAllWindows().find(window => window.webContents.getURL().startsWith('app://')), 'Workspace did not open');
  await wait(() => parent.webContents.executeJavaScript('typeof window.elevenex === "object"'), 'Real preload missing');
  await parent.webContents.executeJavaScript('window.elevenex.selectEnvironment({kind:"local"})');
  const state = await wait(() => parent.webContents.executeJavaScript('window.elevenex.backendClientState().then(state=>state.scope?state:null)'), 'Backend not ready');
  const project = await ask('/api/desktop-workspace/projects', { name: 'Code', path: repository, additionalPaths: [] });
  const { id: taskId } = await ask('/api/desktop-workspace/tasks', { repoId: project.repositories.items[0].id, name: 'Code', requestId: 'code', branchName: 'code', mode: 'new' });
  await wait(async () => (await ask('/api/desktop-workspace/tasks/' + taskId)).state === 'ready', 'The task was not prepared');
  const workspace = /^worktree (.+)\nHEAD .+\nbranch refs\/heads\/code$/m.exec(execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repository, encoding: 'utf8' }))[1];
  const target = { scopeId: state.scope.id, taskId };
  const opened = await parent.webContents.executeJavaScript(`window.elevenex.codeOpen(${JSON.stringify(target)})`);
  assert.equal(opened.ok, true, JSON.stringify(opened));
  await parent.webContents.executeJavaScript(`{const frame=document.createElement('iframe');frame.src=${JSON.stringify(opened.value.frameUrl)};frame.sandbox='allow-scripts allow-same-origin';frame.style.width='1000px';frame.style.height='700px';document.body.append(frame);}`);
  const original = await wait(() => parent.webContents.mainFrame.frames.find(frame => frame.url === opened.value.frameUrl), 'Source iframe missing');
  assert.equal((await parent.webContents.executeJavaScript(`window.elevenex.codeOpenFile(${JSON.stringify(target)},{path:"src/workspace.ts",line:7})`)).ok,true);
  await wait(() => original.executeJavaScript('!!document.querySelector("textarea.inputarea")'), 'Source file missing');
  const path = join(workspace, 'src/workspace.ts');
  await original.executeJavaScript(`import('/assets/out/vs/workbench/workbench.web.main.internal.js').then(async ({commands}) => {
    await commands.executeCommand('workbench.action.toggleAutoSave');
    await commands.executeCommand('editor.action.selectAll');
    await commands.executeCommand('editor.action.insertSnippet', { snippet: 'export const detachedLeaseVerified = true;\\n' });
  })`);
  await wait(()=>original.executeJavaScript('!!document.querySelector(".tab.dirty")'),'Source dirty text missing');
  await parent.webContents.executeJavaScript(`window.elevenex.codeDetach(${JSON.stringify(target)})`);
  const editor = await wait(() => BrowserWindow.getAllWindows().find(window => window !== parent && window.webContents.getURL().endsWith('/code-window')), 'Dedicated Code window did not load');
  await wait(() => editor.webContents.executeJavaScript('!!document.querySelector("ex-code-panel .editor-surface.loaded")'), 'Dedicated window did not connect');
  const childState = await editor.webContents.executeJavaScript('window.elevenex.backendClientState()');
  assert.notEqual(childState.scope.id, state.scope.id, 'Detached window must own another backend lease');
  const childTarget = { scopeId: childState.scope.id, taskId };
  const file = await editor.webContents.executeJavaScript(`window.elevenex.codeOpenFile(${JSON.stringify(childTarget)},{path:"src/workspace.ts",line:7})`);
  assert.equal(file.ok, true, JSON.stringify(file));
  const frame = await wait(() => editor.webContents.mainFrame.frames.find(frame => frame.url === opened.value.frameUrl), 'Editor iframe is not visible');
  assert.notEqual(frame, original, 'Window handoff must restore a new browsing context');
  await wait(() => frame.executeJavaScript('document.querySelector(".monaco-editor")?.textContent.includes("detachedLeaseVerified") && !!document.querySelector(".tab.dirty")'), 'Unsaved handoff text was not restored');
  assert.equal(await frame.executeJavaScript('typeof window.elevenex'), 'undefined');
  assert.equal(editor.contentView.children.length,0);
  parent.close();
  await wait(() => parent.isDestroyed(), 'Parent did not close');
  assert.equal((await editor.webContents.executeJavaScript('window.elevenex.backendClientState()')).scope.id, childState.scope.id, 'Parent close invalidated detached lease');
  editor.show(); editor.focus();
  await editor.webContents.executeJavaScript(`window.elevenex.codeFocus(${JSON.stringify(childTarget)})`);
  // The panel of the window presents its editor when it has been laid out.
  await wait(() => editor.webContents.executeJavaScript(`window.elevenex.codeAction(${JSON.stringify(childTarget)},'save').then(() => true)`), 'The editor in the window never became visible');
  await wait(async () => (await readFile(path, 'utf8')) === 'export const detachedLeaseVerified = true;\n', 'Detached editor could not save after parent close');
  await wait(() => frame.executeJavaScript('!document.querySelector(".tab.dirty")'), 'Save not acknowledged');
  clearTimeout(deadline);
  console.log('CODE_WINDOW_PRODUCTION_SMOKE_PASSED');
  editor.close(); app.quit();
}).catch(error => { console.error(error); clearTimeout(deadline); app.exit(1); });
