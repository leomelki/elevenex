const { createRequire } = require('node:module');
const { execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { mkdirSync, writeFileSync } = require('node:fs');
const { dirname, join } = require('node:path');
const assert = require('node:assert/strict');
const { app, BrowserWindow, clipboard, ClipboardItem, Menu, nativeImage, nativeTheme, net } = require('electron');

/**
 * The built app with a real engine: the security settings of its windows, the
 * bridge, what survives a restart of the engine, and an orderly end. What a
 * person does with a task is in scripts/desktop-capture/scenarios/real-engine.mjs.
 *   ELEVENEX_DESKTOP_DEV_ENGINE=<elevenex-engine> electron test/electron-smoke.cjs [--browser]
 */
process.env.ELEVENEX_DESKTOP_DEV_ENGINE ??= join(dirname(require.resolve('../package.json')), '../engine/target/debug', process.platform === 'win32' ? 'elevenex-engine.exe' : 'elevenex-engine');
const root = require('./disposable-folder.cjs')('electron-smoke');
process.env.ELEVENEX_TASK_APP_RUNTIME_DIR = root;
// The first window looks for repositories and agents at once, and not in the home folder of whoever runs this.
for (const name of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'PI_CODING_AGENT_DIR', 'XDG_DATA_HOME']) delete process.env[name];
process.env.HOME = process.env.USERPROFILE = join(root, 'home');
// Codex finds the folder of the person whatever the home folder is, and on a Mac Claude Code asks the keychain.
for (const [name, folder] of [['CODEX_HOME', '.codex'], ['CLAUDE_CONFIG_DIR', '.claude']]) mkdirSync(process.env[name] = join(process.env.HOME, folder), { recursive: true });
app.setPath('appData', root);

const repository = join(root, 'repository');
mkdirSync(repository);
writeFileSync(join(repository, 'README.md'), '# Example\n');
for (const args of [['init', '-q', '-b', 'main'], ['config', 'user.name', 'Test'], ['config', 'user.email', 'test@example.com'], ['config', 'commit.gpgsign', 'false'], ['add', '.'], ['commit', '-q', '-m', 'Begin']])
  execFileSync('git', args, { cwd: repository, stdio: 'ignore' });

// The app gets the engine it would get anyway; this only sees each one end.
const engines = [];
const engineModule = require('../dist/backend/engine');
const { startEngine } = engineModule;
engineModule.startEngine = async (...args) => {
  const engine = await startEngine(...args);
  engines.push(engine);
  return engine;
};

const renderer = createRequire(require.resolve('../../renderer/package.json'));
const { build } = createRequire(renderer.resolve('@angular/build/package.json'))('esbuild');
/** The page's own HTTP client, for this test only: the bridge does not offer it. */
async function installHttpClient(window) {
  const bundle = await build({
    bundle: true, write: false, platform: 'browser', format: 'iife',
    stdin: {
      resolveDir: dirname(renderer.resolve('./src/app/backend/http/api.ts')),
      contents: `
        import { createBackendApi } from './api';
        import { HttpClient } from './client';
        import { desktopTransport } from './desktop-transport';
        const client = new HttpClient(desktopTransport());
        const stop = window.elevenex.onBackendClientChanged(state => client.select(state.scope));
        addEventListener('pagehide', () => { stop(); client.dispose(); }, { once: true });
        window.smokeReady = window.elevenex.backendClientState().then(state => {
          client.select(state.scope);
          window.smokeApi = Object.fromEntries(Object.entries(createBackendApi(client))
            .map(([key, call]) => [key, async (...args) => call(...args)]));
        });
      `,
    },
  });
  await window.webContents.executeJavaScript(bundle.outputFiles[0].text + '\nwindow.smokeReady');
}

const timeout = setTimeout(() => { console.error('Electron smoke test timed out'); for(const window of BrowserWindow.getAllWindows())window.destroy(); app.exit(1); }, 180000);
function nextWindow() {
  return new Promise((resolve, reject) => {
    app.once('browser-window-created', (_event, window) => {
      window.webContents.once('did-finish-load', () => resolve(window));
      window.webContents.once('did-fail-load', (_event, code, message) => reject(new Error(`${code}: ${message}`)));
    });
  });
}
async function until(holds) {
  for (const end = Date.now() + 30000; !await holds();) {
    assert.ok(Date.now() < end, 'This never happened: ' + holds);
    await new Promise(done => setTimeout(done, 50));
  }
}
const firstWindow = nextWindow();
require('../dist/main.js');

void (async () => {
  const window = await firstWindow;
  assert.equal(app.name, 'Elevenex Desktop Development');
  assert.equal(app.getPath('userData'), root);
  assert.equal(app.getPath('sessionData'), app.getPath('userData'));
  assert.equal(app.hasSingleInstanceLock(), true);
  for (const [file, size] of [['icon.png', 512], ['trayTemplate.png', 22], ['trayTemplate@2x.png', 22]]) {
    const icon = nativeImage.createFromPath(require.resolve(`../assets/icons/${file}`));
    assert.equal(icon.isEmpty(), false);
    assert.deepEqual(icon.getSize(), { width: size, height: size });
  }
  const prefs = window.webContents.getLastWebPreferences();
  assert.equal(prefs.contextIsolation, true);
  assert.equal(prefs.nodeIntegration, false);
  assert.equal(prefs.sandbox, true);
  if (process.platform === 'win32') assert.equal(window.isWindowMessageHooked(0x00a1), true); // WM_NCLBUTTONDOWN
  // Real app:// + sandboxed preload + native clipboard, with browser clipboard
  // permissions denied. Native formats that Electron cannot read cannot be
  // restored, so leave that clipboard untouched and skip only the round-trip.
  const clipboardItems = await clipboard.read();
  if (clipboardItems.every(item => item.types.length > 0)) {
    const savedClipboard = await Promise.all(clipboardItems.map(async item =>
      new ClipboardItem(Object.fromEntries(await Promise.all(item.types.map(async type => [type, await item.getType(type)]))))));
    try {
      for (const text of ['fix/clipboard', '  café 👩🏽‍💻\n\t代码\n', 'first\r\nsecond\r\n', '', 'large output\n'.repeat(10000)]) {
        await window.webContents.executeJavaScript(`window.elevenex.writeClipboardText(${JSON.stringify(text)})`);
        const copied = await clipboard.readText();
        // Windows normalizes plain-text newlines to CRLF for native applications.
        assert.equal(copied.replaceAll('\r\n', '\n'), text.replaceAll('\r\n', '\n'));
      }
    } finally {
      await clipboard.write(savedClipboard);
    }
  } else {
    console.warn('Skipping native clipboard round-trip: clipboard contains unreadable formats.');
  }
  assert.equal(await window.webContents.executeJavaScript('window.elevenex.writeClipboardText({html:"bad"}).then(()=>false,()=>true)'), true);
  const bridge = await window.webContents.executeJavaScript(`(async () => ({
    node: typeof require,
    keys: Object.keys(window.elevenex).sort(),
    version: await window.elevenex.appVersion(),
    updates: (await window.elevenex.desktopUpdate()).phase,
    invalidSetting: await window.elevenex.setAutomaticUpdateChecks(1).then(() => false, () => true),
    status: await window.elevenex.gitStatus('/mock/workspace'),
    invalidRejected: await window.elevenex.gitStatus('').then(() => false, () => true),
  }))()`);
  assert.equal(bridge.node, 'undefined');
  assert.equal(bridge.updates, 'disabled');
  assert.equal(bridge.invalidSetting, true);
  assert.deepEqual(bridge.keys, require('./preload-contract.cjs'));
  assert.equal(typeof bridge.version, 'string');
  assert.deepEqual(bridge.status, { path: '/mock/workspace', branch: 'main', staged: [], modified: ['README.md'], untracked: [], mock: true });
  assert.equal(bridge.invalidRejected, true);
  // The first run opens this computer by itself. Nobody had to choose it.
  await until(async () => (await window.webContents.executeJavaScript('window.elevenex.machineState()')).hasOpenedMachine);
  window.show();
  assert.equal(await window.webContents.executeJavaScript('window.elevenex.windowHidden()'), false);
  const hidden = window.webContents.executeJavaScript(`new Promise(resolve => {
    const stop = window.elevenex.onWindowHiddenChanged(value => { if (value) { stop(); resolve(value); } });
  })`);
  // An IPC round trip lets the preload install its listener before the OS event.
  await window.webContents.executeJavaScript('window.elevenex.windowHidden()');
  if (process.platform === 'win32') window.minimize();
  else window.hide();
  assert.equal(await hidden, true);
  assert.equal(await window.webContents.executeJavaScript('window.elevenex.windowHidden()'), true);
  if (window.isMinimized()) window.restore();
  window.show();
  assert.equal(await window.webContents.executeJavaScript('window.elevenex.windowHidden()'), false);
  await window.webContents.executeJavaScript('window.elevenex.selectEnvironment({kind:"local"})');
  assert.notEqual(await window.webContents.executeJavaScript('window.elevenex.backendStatus().then(status => status.phase)'), 'idle');
  const backend = await window.webContents.executeJavaScript('window.elevenex.retryBackend()');
  assert.equal(backend.phase, 'ready');
  assert.match(backend.version, /^[a-f0-9]{40}$/);
  assert.equal(new URL(backend.url).hostname, '127.0.0.1');
  // Not even another program on this computer gets in without the key, and the page is never told it.
  assert.equal((await net.fetch(`${backend.url}/api/desktop-workspace/projects`)).status, 403);
  assert.ok(!('key' in backend));
  const machine = await window.webContents.executeJavaScript('window.elevenex.machineState()');
  assert.equal(machine.hasOpenedMachine, true);
  assert.equal(machine.connect.phase, 'signed-out');
  assert.equal(await window.webContents.executeJavaScript('window.elevenex.connectAction({kind:"set-sharing",id:"wrong",enabled:"yes"}).then(()=>false,()=>true)'), true);
  assert.equal(machine.localBackend.phase, 'ready');
  const opened = await window.webContents.executeJavaScript('window.elevenex.markMachineOpened({kind:"local"})');
  assert.equal(opened.hasOpenedMachine, true);
  const edited = await window.webContents.executeJavaScript('window.elevenex.editMachine({kind:"local"},{name:"My Mac",hue:"rose"})');
  assert.deepEqual(edited.localAppearance, { name: 'My Mac', hue: 'rose' });
  assert.equal(await window.webContents.executeJavaScript('window.elevenex.editMachine({kind:"local"},{name:"bad",hue:"rose",host:"evil"}).then(()=>false,()=>true)'), true);
  const undo = await window.webContents.executeJavaScript(`(async () => {
    const host = await window.elevenex.saveRemoteHost({name:'Saved test machine',host:'unused-test-host',hue:'plum'},null);
    const removed = await window.elevenex.removeMachine(host.id,false);
    const restored = await window.elevenex.undoRemoveMachine(removed.undoToken);
    const again = await window.elevenex.removeMachine(host.id,false);
    await window.elevenex.dismissMachineRemoval(again.undoToken);
    return {id:host.id,removed:removed.state.hosts.length,restored:restored.hosts[0]};
  })()`);
  assert.equal(undo.removed, 0); assert.equal(undo.restored.id, undo.id); assert.equal(undo.restored.hue, 'plum');
  assert.equal(await window.webContents.executeJavaScript('window.elevenex.openMachineWindow({kind:"remote",hostId:"unknown"}).then(()=>false,()=>true)'), true);
  await installHttpClient(window);
  const firstScope = await window.webContents.executeJavaScript('window.elevenex.backendClientState()');
  assert.equal(firstScope.scope.environment.kind, 'local');
  /** A call of the page: `smokeApi` over HTTP, `elevenex` over the bridge. */
  const ask = (api, method, ...args) => window.webContents.executeJavaScript(`window.${api}.${method}(...${JSON.stringify(args)})`);
  const must = async (api, method, ...args) => {
    const reply = await ask(api, method, ...args);
    assert.equal(reply.ok, true, `${method}: ${JSON.stringify(reply)}`);
    return reply.value;
  };
  const refused = (api, method, ...args) => assert.rejects(ask(api, method, ...args), undefined, `${method} must refuse ${JSON.stringify(args)}`);
  const scope = firstScope.scope.id;

  await window.webContents.executeJavaScript(`
    window.httpMeasures = [];
    window.httpObserver = new PerformanceObserver(list => {
      for (const entry of list.getEntriesByName('elevenex.backend.http')) window.httpMeasures.push(entry.detail);
    });
    window.httpObserver.observe({ type: 'measure' });
  `);
  const project = await must('smokeApi', 'workspaceCreateProject', scope, { name: 'Example', path: repository });
  assert.equal((await must('smokeApi', 'backendInfo', scope)).backendSha, backend.version);
  const task = await must('smokeApi', 'workspaceCreateTask', scope, {
    requestId: 'smoke-task', repoId: project.repositories.items[0].id, name: 'Look around', branchName: 'look-around', mode: 'new',
  });
  const taskId = task.id;
  for (let state = task.state; state !== 'ready';) {
    assert.notEqual(state, 'failed');
    await new Promise(done => setTimeout(done, 50));
    state = (await must('smokeApi', 'workspaceTask', scope, taskId)).state;
  }
  const samples = await window.webContents.executeJavaScript(`(async () => {
    const until = performance.now() + 3000;
    while (!window.httpMeasures.some(sample => sample.route === '/api/info') && performance.now() < until)
      await new Promise(resolve => setTimeout(resolve, 20));
    window.httpObserver.disconnect();
    return window.httpMeasures;
  })()`);
  assert.ok(samples.some(sample => sample.route === '/api/info' && sample.bytes > 0));
  assert.ok(!JSON.stringify(samples).includes(scope), 'measures must not name the scope');
  console.log('A project and a task were created through app://.');

  // What the bridge offers for a task: its own scope only, and checked arguments.
  const nobody = '00000000-0000-4000-8000-000000000000';
  assert.deepEqual((await must('elevenex', 'taskArtefactList', scope, taskId)).items, []);
  assert.deepEqual(await must('elevenex', 'taskAppList', scope, taskId), []);
  for (const [method, ...args] of [['taskTerminalList', taskId], ['taskArtefactList', taskId], ['taskAppList', taskId], ['taskAppAct', taskId, nobody, 'allow']])
    assert.equal((await ask('elevenex', method, nobody, ...args)).error.code, 'stale-scope', method);
  await refused('elevenex', 'taskTerminalList', scope, 0);
  await refused('elevenex', 'taskTerminalCreate', scope, { taskId, command: 'whoami' });
  await refused('elevenex', 'taskReviewOpenWindow', scope, { taskId, taskName: 'Example', comparison: 'everything', repositoryAvailable: true });
  assert.equal((await ask('smokeApi', 'backendInfo', '')).error.code, 'stale-scope');

  const reviewReady = nextWindow();
  await ask('elevenex', 'taskReviewOpenWindow', scope, { taskId, taskName: 'Look around', comparison: 'last-commit', repositoryAvailable: true });
  const review = await reviewReady;
  assert.equal(new URL(review.webContents.getURL()).pathname, '/review-window');
  assert.equal(review.webContents.getLastWebPreferences().sandbox, true);
  const reviewed = await review.webContents.executeJavaScript(`(async () => {
    const until = Date.now() + 10000;
    while (!document.querySelector('ex-diff-file')) {
      if (Date.now() > until) throw new Error('The window for changes did not show the file');
      await new Promise(done => setTimeout(done, 25));
    }
    const { scope } = await window.elevenex.backendClientState();
    return { scope: scope.id, ...await window.elevenex.taskReviewWindow(scope.id) };
  })()`);
  assert.equal(reviewed.taskId, taskId);
  assert.notEqual(reviewed.scope, scope, 'every window has a scope of its own');
  review.destroy();
  console.log('Scopes, arguments and the window for changes passed.');

  if (process.argv.includes('--browser')) {
    for (const part of ['picker', 'order', 'machine', 'local', 'code', 'playwright']) await require(`./browser-${part}-native.cjs`)();
    console.log('The pages of the task browser passed.');
  }
  window.webContents.on('console-message', details => {
    if (details.level === 'error') console.error('Renderer failed', details.message.slice(0, 1000));
  });
  // Workspace preparation awaits two painted frames.
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
  // Exercise the production deferred workspace through app://, real IPC and HTTP.
  // This also catches missing style nonces when its lazy components are mounted.
  await window.webContents.executeJavaScript(`new Promise((resolve, reject) => {
    const until = Date.now() + 10000;
    window.painted = 0; requestAnimationFrame(() => { window.painted++; requestAnimationFrame(() => window.painted++); });
    const open = () => {
      const card = document.querySelector('[data-machine="local"]');
      if (card && !card.disabled) { card.click(); resolve(); }
      else if (Date.now() > until) reject(new Error('Machine Home did not render'));
      else setTimeout(open, 25);
    };
    open();
  })`);
  const workspace = await window.webContents.executeJavaScript(`new Promise((resolve, reject) => {
    const until = Date.now() + 30000;
    const inspect = () => {
      const task = document.querySelector('ex-machine-workspace ex-task-group');
      const shell = document.querySelector('ex-machine-workspace ex-app-shell');
      const opened = document.querySelector('ex-machine-launch .launch.open ex-machine-workspace:not([inert])');
      if (task && shell && opened) resolve({ titles: document.querySelectorAll('ex-title-bar').length,
        display: getComputedStyle(shell).display, task: getComputedStyle(task).display,
        inert: document.querySelector('.workspace-frame').hasAttribute('inert') });
      else if (Date.now() > until) reject(new Error('Connected workspace did not render ' + JSON.stringify({ task: !!task, shell: !!shell, opened: !!opened, visibility: document.visibilityState, painted: window.painted })));
      else setTimeout(inspect, 25);
    };
    inspect();
  })`);
  assert.deepEqual(workspace, { titles: 1, display: 'flex', task: 'block', inert: false });
  await window.webContents.executeJavaScript(`window.smokeClientEvents = [];
    window.smokeStopClient = window.elevenex.onBackendClientChanged(state => window.smokeClientEvents.push(state)); void 0;`);
  const remote = await window.webContents.executeJavaScript(`(async () => {
    const hosts = await window.elevenex.remoteHosts();
    const state = await window.elevenex.environmentStatus();
    const invalid = await window.elevenex.saveRemoteHost({name:'bad',host:'-oProxyCommand=evil'},null).then(()=>false,()=>true);
    const workspace = {panel:'browser',panelOpen:true,wideReview:false,closed:false,filter:null};
    await window.elevenex.saveEnvironmentContext({projectId:null,taskId:null,sessionId:null,draft:'unsent',cursor:'cursor',workspace}, {kind:'local'});
    const saved = await window.elevenex.environmentStatus();
    const invalidLayout = await window.elevenex.saveEnvironmentContext({...saved.context,workspace:{...workspace,panel:'invalid'}}, {kind:'local'}).then(()=>false,()=>true);
    return {hosts,state,invalid,saved,invalidLayout};
  })()`);
  assert.deepEqual(remote.hosts, []); assert.equal(remote.state.selection.kind, 'local'); assert.equal(remote.invalid, true);
  assert.equal(remote.saved.context.workspace.panel, 'browser'); assert.equal(remote.saved.context.workspace.panelOpen, true);
  assert.equal(remote.invalidLayout, true);
  await window.webContents.executeJavaScript(`window.smokeBackendReady = new Promise(resolve => {
    window.smokeBackendUnsubscribe = window.elevenex.onBackendChanged(status => { if (status.phase === 'ready') resolve(status); });
  }); void 0;`);
  await window.webContents.executeJavaScript('window.elevenex.restartBackend()');
  assert.equal((await window.webContents.executeJavaScript('window.smokeBackendReady')).phase, 'ready');
  await window.webContents.executeJavaScript('window.smokeBackendUnsubscribe()');
  const restartedScope = await window.webContents.executeJavaScript('window.elevenex.backendClientState()');
  assert.notEqual(restartedScope.scope.id, firstScope.scope.id);
  assert.equal((await window.webContents.executeJavaScript(`window.smokeApi.backendInfo('${firstScope.scope.id}')`)).error.code, 'stale-scope');
  const clientEvents = await window.webContents.executeJavaScript('window.smokeClientEvents');
  assert.ok(clientEvents.some(state => state.scope === null));
  assert.equal(clientEvents.at(-1).scope.id, restartedScope.scope.id);
  await window.webContents.executeJavaScript('window.smokeStopClient()');

  await window.webContents.executeJavaScript('window.smokeThemeReady = new Promise(resolve => { window.smokeUnsubscribe = window.elevenex.onThemeChanged(resolve); }); void 0;');
  const theme = nativeTheme.shouldUseDarkColors ? 'light' : 'dark';
  const updated = new Promise((resolve) => nativeTheme.once('updated', resolve));
  nativeTheme.themeSource = theme;
  await updated;
  assert.equal(await window.webContents.executeJavaScript('window.smokeThemeReady'), theme);
  await window.webContents.executeJavaScript('window.smokeUnsubscribe()');
  nativeTheme.themeSource = 'system';

  const devTools = Menu.getApplicationMenu().items.find(item => item.label === 'View').submenu.items.find(item => item.role === 'toggledevtools');
  for (const change of ['devtools-opened', 'devtools-closed']) {
    const changed = once(window.webContents, change);
    devTools.click({}, window, window.webContents);
    await changed;
  }

  const secondWindow = nextWindow();
  const newWindow = Menu.getApplicationMenu().items.find(item => item.label === 'File').submenu.items.find(item => item.label === 'New Window');
  assert.equal(newWindow.accelerator, 'CmdOrCtrl+Shift+N');
  newWindow.click();
  const second = await secondWindow;
  assert.equal(BrowserWindow.getAllWindows().length, 2);
  assert.equal((await second.webContents.executeJavaScript('window.elevenex.environmentStatus()')).context.draft, '');
  assert.equal((await window.webContents.executeJavaScript('window.elevenex.environmentStatus()')).context.draft, 'unsent');
  await installHttpClient(second);
  assert.equal((await second.webContents.executeJavaScript(`window.smokeApi.backendInfo('${restartedScope.scope.id}')`)).error.code, 'stale-scope');

  // Closing one of several windows ends no shell. The last one, or the app, ends them all.
  const terminal = await must('elevenex', 'taskTerminalCreate', restartedScope.scope.id, { taskId, size: { cols: 80, rows: 24 } });
  second.destroy();
  await new Promise(done => setTimeout(done, 200));
  assert.deepEqual((await must('elevenex', 'taskTerminalList', restartedScope.scope.id, taskId)).terminals.map(row => row.id), [terminal.id]);

  const journal = await window.webContents.executeJavaScript('window.elevenex.workspaceWaitingRead({kind:"local"})');
  assert.match(journal.identity, /^[a-f0-9]{64}$/);
  await window.webContents.executeJavaScript(`window.elevenex.workspaceWaitingSave({kind:"local"}, '${journal.identity}', { chat: [{ id: 'smoke-waiting', taskId: 1, sessionId: 2, action: { type: 'send', text: 'Saved, not sent', queue: false }, label: 'Saved, not sent', turnId: null, status: 'waiting' }], tasks: [] })`);
  assert.equal((await window.webContents.executeJavaScript('window.elevenex.workspaceWaitingRead({kind:"local"})')).chat[0].status, 'waiting');
  assert.equal(await window.webContents.executeJavaScript(`window.elevenex.workspaceWaitingSave({kind:"local"}, '${journal.identity}', { chat: [{ id: 'bad', taskId: 1, sessionId: 2, action: { type: 'credential', answer: 'forbidden' }, label: '', turnId: null, status: 'waiting' }], tasks: [] }).then(() => false, () => true)`), true);
  await window.webContents.executeJavaScript(`window.elevenex.workspaceWaitingSave({kind:"local"}, '${journal.identity}', { chat: [], tasks: [] })`);

  // The first message of new work, before there is a conversation. Only what one has gets through.
  const startWriting = (method, ...args) => window.webContents.executeJavaScript(`window.elevenex.${method}({kind:"local"}${args.map(value => ', ' + JSON.stringify(value)).join('')})`);
  const { identity: startIdentity, ...startEmpty } = await startWriting('startWritingRead');
  assert.equal(startIdentity, journal.identity); assert.deepEqual(startEmpty, { draft: '', files: [], attempt: null });
  const startKept = { draft: 'next', files: ['a.png'], attempt: { request: { requestId: 'smoke', text: 'Kept,\nnot sent' }, sent: false, place: null } };
  await startWriting('startWritingSave', startIdentity, startKept);
  assert.deepEqual(await startWriting('startWritingRead'), { identity: startIdentity, ...startKept });
  for (const [identity, wrong] of [['another', startKept], [startIdentity, { ...startKept, secret: 'forbidden' }]]) await assert.rejects(startWriting('startWritingSave', identity, wrong));
  await startWriting('startWritingSave', startIdentity, startEmpty);

  const draftTarget = { taskId: 1, sessionId: 2 };
  const draftText = '  A local draft\nwith café and 👩🏽‍💻  ';
  const readDraft = (target) => window.webContents.executeJavaScript(`window.elevenex.sessionChatDraftRead({kind:"local"}, ${JSON.stringify(target)})`);
  const { identity: draftIdentity } = await readDraft(draftTarget);
  const edit = { target: draftTarget, draft: { text: draftText } };
  const saveDraft = (identity, edit) => window.webContents.executeJavaScript(
    `window.elevenex.sessionChatDraftSave({kind:"local"}, ${JSON.stringify(identity)}, ${JSON.stringify(edit)})`);
  await assert.rejects(saveDraft('stale-identity', edit), /machine changed/);
  await saveDraft(draftIdentity, edit);
  assert.deepEqual((await readDraft({ ...draftTarget, sessionId: 3 })).draft, { text: '' });

  await window.loadURL('app://elevenex/smoke/history');
  assert.equal(window.webContents.getURL(), 'app://elevenex/smoke/history');
  assert.equal(await window.webContents.executeJavaScript('typeof window.elevenex.gitStatus'), 'function');
  assert.notEqual((await window.webContents.executeJavaScript('window.elevenex.backendClientState()')).scope.id, restartedScope.scope.id);
  assert.deepEqual((await readDraft(draftTarget)).draft, { text: draftText });
  await saveDraft(draftIdentity, { target: draftTarget, draft: { text: '' } });
  assert.deepEqual((await readDraft(draftTarget)).draft, { text: '' });
  const assets = await window.webContents.executeJavaScript(`(async () => {
    const index = await fetch('/');
    const missing = await fetch('/missing-asset.js');
    const icon = await fetch('/icons/icon.svg');
    const favicon = await fetch('/icons/favicon.ico');
    return { csp: index.headers.get('Content-Security-Policy'), missing: missing.status,
      icon: icon.status, iconType: icon.headers.get('Content-Type'), favicon: favicon.status };
  })()`);
  assert.ok(assets.csp.includes("script-src 'self'"));
  assert.ok(!assets.csp.includes('unsafe-inline'));
  assert.equal(assets.missing, 404);
  assert.equal(assets.icon, 200);
  assert.equal(assets.iconType, 'image/svg+xml');
  assert.equal(assets.favicon, 200);
  if (process.platform === 'darwin') {
    const closed = new Promise(done => window.once('closed', done));
    window.close();
    await closed;
    const reopened = nextWindow();
    newWindow.click();
    const fresh = await reopened;
    const terminals = await fresh.webContents.executeJavaScript(`(async () => {
      const { scope } = await window.elevenex.backendClientState();
      return window.elevenex.taskTerminalList(scope.id, ${taskId});
    })()`);
    assert.deepEqual(terminals.value.terminals, []);
  }
  // Two engines so far: the first one and the one after the restart. Neither may outlive the app.
  assert.equal(engines.length, 2);
  await engines[0].exited;
  let ended = false;
  void engines[1].exited.then(() => { ended = true; });
  app.once('will-quit', () => assert.equal(ended, true, 'the engine ends before the app'));
  console.log('Electron smoke passed: sandbox, bridge, scopes, native theme, several windows, app:// history and CSP, restart of the engine.');
  clearTimeout(timeout);
  app.quit();
})().catch((error) => {
  console.error(error);
  clearTimeout(timeout);
  for(const window of BrowserWindow.getAllWindows())window.destroy();
  app.exit(1);
});
