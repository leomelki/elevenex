const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const { createHash, webcrypto } = require('node:crypto');
const vm = require('node:vm');
const digest = text => createHash('sha256').update(text).digest('hex');

// Exercise the web extension through the actual VS Code provider/command APIs.
// Only the upstream host, durable memento and unreliable transport are controlled.
async function mount(persisted, disk, options = {}) {
  let provider, document, writes = 0;
  const imports = [];
  const commands = new Map(), choices = [], comparisons = [], disposables = [], opened = [], themes = [];
  class Uri {
    constructor(value) { Object.assign(this, { scheme: 'elevenex-task', authority: 'task', path: '/', query: '', fragment: '' }, value); }
    with(value) { return new Uri({ ...this, ...value }); }
    toString() { return `${this.scheme}://${this.authority}${this.path}`; }
    static from(value) { return new Uri(value); }
    static joinPath(base, ...parts) { return base.with({ path: '/' + parts.join('/') }); }
  }
  class FileError extends Error {
    constructor(message, code) { super(message); this.code = code; }
    static Unavailable(message) { return new FileError(message, 'Unavailable'); }
    static NoPermissions(message) { return new FileError(message, 'NoPermissions'); }
    static FileNotFound() { return new FileError('missing', 'FileNotFound'); }
    static FileExists() { return new FileError('exists', 'FileExists'); }
  }
  class Disposable { constructor(dispose) { this.dispose = dispose; } }
  class Emitter {
    constructor() { this.listeners = new Set(); this.event = listener => { this.listeners.add(listener); return new Disposable(() => this.listeners.delete(listener)); }; }
    fire(value) { for (const listener of this.listeners) listener(value); }
    dispose() { this.listeners.clear(); }
  }
  class Range { constructor(...args) { this.args = args; } }
  const root = new Uri(), subscriptions = [];
  const documents = [];
  const vscode = {
    __esModule: true, Uri, Disposable, EventEmitter: Emitter, FileSystemError: FileError, Range,
    ConfigurationTarget: { Global: 1 }, StatusBarAlignment: { Left: 1 }, FileType: { File: 1 }, FileChangeType: { Changed: 1, Created: 2, Deleted: 3 },
    window: { tabGroups: {activeTabGroup:{tabs:[]},all:[],onDidChangeTabs:()=>new Disposable(()=>{})}, onDidChangeActiveTextEditor:()=>new Disposable(()=>{}), createTreeView: () => new Disposable(() => {}), createStatusBarItem: () => ({ show() {}, dispose() {} }), showWarningMessage: async () => choices.shift(), showTextDocument: async (uri, options) => { opened.push({ uri, options }); }, activeTextEditor: null },
    workspace: { getConfiguration: () => ({ update: async (key, value) => { themes.push({ key, value }); } }), workspaceFolders: [{ uri: root }], textDocuments: documents, fs: { stat: uri => provider.stat(uri) }, registerFileSystemProvider: (scheme, value) => { if (scheme === 'elevenex-task') provider = value; return new Disposable(() => {}); }, registerTextDocumentContentProvider: () => new Disposable(() => {}), registerFileSearchProvider: () => new Disposable(() => {}), registerTextSearchProvider: () => new Disposable(() => {}), onDidOpenTextDocument: () => new Disposable(() => {}), onDidChangeTextDocument: () => new Disposable(() => {}), onDidSaveTextDocument: () => new Disposable(() => {}) },
    commands: { registerCommand: (name, fn) => { commands.set(name, fn); return new Disposable(() => {}); }, executeCommand: async (command, ...args) => {
      if (command === 'vscode.open') opened.push({ uri: args[0], options: args[1] });
      if (command === 'vscode.diff' || command === 'workbench.action.quickOpen') comparisons.push([command, ...args]);
    } },
  };
  const code = await readFile(require.resolve('../dist/code/web/extension.js'), 'utf8');
  const module = { exports: {} };
  const generation = disk.generation ?? 'a'.repeat(64);
  const json = value => globalThis.Response.json({ generation, transportRevision: options.transportRevision ?? 0, ...(options.dark === undefined ? {} : { dark: options.dark }), ...value });
  const fetch = async (url, request) => {
    const address = new URL(url), operation = address.pathname.split('/').at(-1);
    if (operation === 'import-file') {
      imports.push({ path: address.searchParams.get('path'), content: Buffer.from(request.body) });
      if (options.importFailure) return globalThis.Response.json({ error: 'Upload ended before all bytes arrived.' }, { status: 422 });
      disk.exists = true;
      return json({ accepted: true });
    }
    const body = JSON.parse(request.body);
    if (operation === 'presentation') return json({accepted:true});
    if (operation === 'ready') return json({ accepted: true });
    if (operation === 'changes') return json({ sequence: 0, reset: false, paths: [], paused: options.pausedChanges ?? true });
    if (operation === 'stat') {
      if (body.path !== '/' && options.statFailure) return new globalThis.Response(null, { status: options.statFailure });
      return body.path !== '/' && disk.exists === false ? new globalThis.Response(null, { status: 404 }) : json({ type: body.path === '/' ? 2 : 1, size: disk.text.length, ctime: 1, mtime: 1 });
    }
    if (operation === 'read') {
      if (disk.exists === false) return new globalThis.Response(null, { status: 404 });
      if (options.unreachable) return new globalThis.Response(null, { status: 503 });
      return json({ content: Buffer.from(disk.text).toString('base64'), revision: digest(disk.text) });
    }
    if (operation === 'write') {
      writes++;
      if (options.dropWrite) return new globalThis.Response(null, { status: 503 });
      if (options.rejectWrite === 503) return globalThis.Response.json({ error: 'unavailable' }, { status: 503 });
      if (options.rejectWrite?.error) return globalThis.Response.json(options.rejectWrite, { status: 409 });
      if (options.rejectWrite) return new globalThis.Response(null, { status: options.rejectWrite });
      if (body.revision !== (disk.exists === false ? null : digest(disk.text))) return globalThis.Response.json({ error: 'file-conflict' }, { status: 409 });
      disk.exists = true;
      disk.text = Buffer.from(body.content, 'base64').toString();
      return json({ revision: digest(disk.text) });
    }
    if (operation === 'delete') { disk.exists = false; return json({ accepted: true }); }
    if (operation === 'rename') return json({ accepted: true });
    throw new Error('Unexpected provider operation ' + operation);
  };
  vm.runInNewContext(code, { module, exports: module.exports, require: name => { assert.equal(name, 'vscode'); return vscode; }, fetch, URL, URLSearchParams: globalThis.URLSearchParams, ArrayBuffer, Uint8Array, TextEncoder: globalThis.TextEncoder, TextDecoder: globalThis.TextDecoder, AbortController, AbortSignal, crypto: webcrypto, atob: globalThis.atob, btoa: globalThis.btoa, setTimeout, clearTimeout, console });
  const workspaceState = {
    get: (_key, fallback) => globalThis.structuredClone(persisted.value ?? fallback),
    update: async (_key, value) => {
      if (options.barrier) await options.barrier;
      if (options.rejectStorage) throw new Error('Storage unavailable');
      persisted.value = globalThis.structuredClone(value);
    },
  };
  await module.exports.activate({ extensionUri: new Uri({ scheme: 'https', authority: 'code.example.invalid', path: '/extension' }), workspaceState, subscriptions });
  disposables.push(...subscriptions);
  const uri = root.with({ path: '/file.ts' });
  document = { uri, isDirty: false, getText: () => document.text, text: disk.text, save: async () => { await provider.writeFile(uri, Buffer.from(document.text), { create: true, overwrite: true }); document.isDirty = false; return true; } };
  documents.push(document); vscode.window.activeTextEditor = { document };
  return { provider, uri, document, commands, choices, comparisons, opened, themes, imports, writes: () => writes, close: () => { for (const disposable of disposables.reverse()) disposable.dispose(); } };
}

test('the native Find file action opens upstream Quick Open without a platform request', async () => {
  const editor = await mount({}, { text: 'original' });
  try {
    await editor.commands.get('elevenex.code.find-file')();
    assert.equal(editor.comparisons.length, 1);
    assert.equal(editor.comparisons[0][0], 'workbench.action.quickOpen');
    assert.equal(editor.writes(), 0);
  } finally { editor.close(); }
});

test('deleting and recreating a file clears its obsolete save baseline across restart', async () => {
  const persisted = {}, disk = { text: 'original' };
  let editor = await mount(persisted, disk);
  try {
    await editor.provider.readFile(editor.uri);
    await editor.provider.delete(editor.uri);
    editor.close();
    editor = await mount(persisted, disk);
    await editor.provider.writeFile(editor.uri, Buffer.from('recreated'), { create: true, overwrite: false });
    assert.equal(disk.text, 'recreated');
    assert.equal(editor.writes(), 1);
    assert.equal(persisted.value[0].revision, digest('recreated'));
  } finally { editor.close(); }
});

test('renaming a folder carries retained file revisions to their new paths and frees the old paths', async () => {
  const persisted = {}, disk = { text: 'original' };
  const editor = await mount(persisted, disk);
  try {
    const oldFile = editor.uri.with({ path: '/folder/file.ts' });
    await editor.provider.readFile(oldFile);
    await editor.provider.rename(editor.uri.with({ path: '/folder' }), editor.uri.with({ path: '/renamed' }), { overwrite: false });
    assert.equal(persisted.value.some(entry => entry.path === oldFile.path), false);
    assert.equal(persisted.value.find(entry => entry.path === '/renamed/file.ts')?.revision, digest('original'));
    await editor.provider.writeFile(editor.uri.with({ path: '/renamed/file.ts' }), Buffer.from('saved after rename'), { create: true, overwrite: true });
    assert.equal(disk.text, 'saved after rename');
  } finally { editor.close(); }
});

test('a folder with an unconfirmed child save cannot be renamed around the recovery guard', async () => {
  const persisted = { value: [{ path: '/folder/file.ts', generation: 'a'.repeat(64), revision: digest('original'), pending: digest('retained'), dirty: true }] };
  const editor = await mount(persisted, { text: 'original' });
  try {
    await assert.rejects(editor.provider.rename(editor.uri.with({ path: '/folder' }), editor.uri.with({ path: '/renamed' }), { overwrite: false }), /Inspect/);
    assert.equal(persisted.value[0].path, '/folder/file.ts');
  } finally { editor.close(); }
});

test('provider write options forbid overwriting existing files and creating missing files', async () => {
  const disk = { text: 'original' }, editor = await mount({}, disk);
  try {
    await editor.provider.readFile(editor.uri);
    await assert.rejects(editor.provider.writeFile(editor.uri, Buffer.from('replacement'), { create: true, overwrite: false }), { code: 'FileExists' });
    disk.exists = false;
    await assert.rejects(editor.provider.writeFile(editor.uri.with({ path: '/missing.ts' }), Buffer.from('created'), { create: false, overwrite: true }), { code: 'FileNotFound' });
    assert.equal(editor.writes(), 0);
    assert.equal(disk.text, 'original');
  } finally { editor.close(); }
});

test('a save cannot leave the workbench before its durable sending claim is confirmed', async () => {
  const persisted = {}, disk = { text: 'original' }, options = {};
  const editor = await mount(persisted, disk, options);
  try {
    await editor.provider.readFile(editor.uri);
    let release; options.barrier = new Promise(resolve => { release = resolve; });
    const saving = editor.provider.writeFile(editor.uri, Buffer.from('new version'), { create: true, overwrite: true });
    await new Promise(resolve => setTimeout(resolve, 10)); assert.equal(editor.writes(), 0);
    release(); await saving;
    assert.equal(editor.writes(), 1); assert.equal(disk.text, 'new version');
    assert.equal(persisted.value[0].pending, null);
  } finally { editor.close(); }
});

test('confirmed editor rejections preserve the baseline and allow an explicit retry', async () => {
  const busy = { error: 'file-busy', message: 'Another program is using this file. Try again.' };
  for (const rejectWrite of [400, 403, 404, 413, 429, 503, busy, { error: 'target-exists', message: 'It exists.' }]) {
    const persisted = {}, disk = { text: 'original' }, options = { rejectWrite };
    const editor = await mount(persisted, disk, options);
    try {
      await editor.provider.readFile(editor.uri);
      await assert.rejects(editor.provider.writeFile(editor.uri, Buffer.from('retained edits'), { create: true, overwrite: true }), rejectWrite === busy ? { message: busy.message } : { name: 'Error' });
      assert.equal(persisted.value[0].pending, null);
      assert.equal(persisted.value[0].revision, digest('original'));
      assert.equal(disk.text, 'original');
      options.rejectWrite = undefined;
      await editor.provider.writeFile(editor.uri, Buffer.from('retained edits'), { create: true, overwrite: true });
      assert.equal(disk.text, 'retained edits');
    } finally { editor.close(); }
  }
});

test('a journal failure before dispatch can be retried after storage recovers', async () => {
  const persisted = {}, disk = { text: 'original' }, options = {};
  const editor = await mount(persisted, disk, options);
  try {
    await editor.provider.readFile(editor.uri);
    options.rejectStorage = true;
    const save = () => editor.provider.writeFile(editor.uri, Buffer.from('retained edits'), { create: true, overwrite: true });
    await assert.rejects(save(), /Storage unavailable/);
    assert.equal(editor.writes(), 0);
    assert.equal(persisted.value[0].pending, null);
    options.rejectStorage = false;
    await save();
    assert.equal(disk.text, 'retained edits');
  } finally { editor.close(); }
});

test('a large binary import can retry after both a legacy size failure and an interrupted transfer', async () => {
  const path = '/trace elevenex desktop.gz', generation = 'a'.repeat(64);
  const persisted = { value: [{ path, generation, revision: null, pending: digest('rejected archive'), dirty: false }] };
  const disk = { text: '', exists: false }, options = { importFailure: true };
  const editor = await mount(persisted, disk, options);
  try {
    const uri = editor.uri.with({ path }), content = Buffer.alloc(8 * 1024 * 1024 + 1, 219);
    const flags = { create: true, overwrite: true };
    await assert.rejects(editor.provider.writeFile(uri, content, flags), /before all bytes/);
    assert.deepEqual(persisted.value, []);
    assert.equal(disk.exists, false);
    options.importFailure = false;
    await editor.provider.writeFile(uri, content, flags);
    assert.equal(editor.imports.length, 2);
    assert.equal(editor.imports[1].path, path);
    assert.deepEqual(editor.imports[1].content, content);
    assert.equal(editor.writes(), 0);
    await assert.rejects(editor.provider.writeFile(uri, content, flags), { code: 'FileExists' });
    assert.equal(editor.imports.length, 2);
  } finally { editor.close(); }
});

test('an oversized text save retains its baseline and sends no bytes', async () => {
  const persisted = {}, editor = await mount(persisted, { text: 'original' });
  try {
    await editor.provider.readFile(editor.uri);
    editor.document.isDirty = true;
    await assert.rejects(editor.provider.writeFile(editor.uri, Buffer.alloc(8 * 1024 * 1024 + 1), { create: true, overwrite: true }), /8 MiB editor limit/);
    assert.equal(persisted.value[0].pending, null);
    assert.equal(persisted.value[0].revision, digest('original'));
    assert.equal(editor.writes(), 0);
    assert.equal(editor.imports.length, 0);
  } finally { editor.close(); }
});

test('a genuinely unconfirmed creation can be reviewed and saved against an absent disk file', async () => {
  const persisted = { value: [{ path: '/file.ts', generation: 'a'.repeat(64), revision: null, pending: digest('new file'), dirty: true }] };
  const disk = { text: '', exists: false }, editor = await mount(persisted, disk);
  try {
    editor.document.text = 'new file';
    editor.document.isDirty = true;
    editor.choices.push('Compare with disk', 'Save my version');
    await editor.commands.get('elevenex.code.reconcile-save')();
    assert.equal(editor.comparisons[0][0], 'vscode.diff');
    assert.equal(disk.text, 'new file');
    assert.equal(persisted.value[0].pending, null);
  } finally { editor.close(); }
});

test('unknown writes remain blocked after an extension/workbench restart until explicit revision reconciliation', async () => {
  const persisted = {}, disk = { text: 'original' }, options = { dropWrite: true };
  let editor = await mount(persisted, disk, options);
  await editor.provider.readFile(editor.uri); editor.document.isDirty = true;
  await assert.rejects(editor.provider.writeFile(editor.uri, Buffer.from('my edits'), { create: true, overwrite: true }));
  assert.ok(persisted.value[0].pending); assert.equal(editor.writes(), 1); editor.close();
  disk.text = 'external changes';
  editor = await mount(persisted, disk);
  try {
    editor.document.text = 'my retained edits'; editor.document.isDirty = true;
    await editor.provider.readFile(editor.uri);
    await assert.rejects(editor.provider.writeFile(editor.uri, Buffer.from('my retained edits'), { create: true, overwrite: true }), /Inspect/);
    assert.equal(editor.writes(), 0); assert.equal(disk.text, 'external changes');
    editor.choices.push('Compare with disk', 'Save my version');
    await editor.commands.get('elevenex.code.reconcile-save')();
    assert.equal(editor.comparisons[0][0], 'vscode.diff');
    assert.equal(disk.text, 'my retained edits'); assert.equal(editor.writes(), 1); assert.equal(persisted.value[0].pending, null);
  } finally { editor.close(); }
});

test('restored dirty text cannot save into a replacement checkout generation without comparison', async () => {
  const persisted = {}, disk = { text: 'original', generation: 'a'.repeat(64) };
  let editor = await mount(persisted, disk);
  await editor.provider.readFile(editor.uri); editor.document.isDirty = true; editor.close();
  disk.generation = 'b'.repeat(64); disk.text = 'replacement checkout';
  editor = await mount(persisted, disk);
  try {
    editor.document.isDirty = true; editor.document.text = 'retained original edits';
    await editor.provider.readFile(editor.uri);
    await assert.rejects(editor.provider.writeFile(editor.uri, Buffer.from(editor.document.text), { create: true, overwrite: true }), /Workspace changed/);
    assert.equal(editor.writes(), 0); assert.equal(disk.text, 'replacement checkout');
    editor.choices.push('Compare with disk', 'Save my version');
    await editor.commands.get('elevenex.code.reconcile-save')();
    assert.equal(disk.text, 'retained original edits'); assert.equal(persisted.value[0].generation, 'b'.repeat(64));
  } finally { editor.close(); }
});

test('an upstream hot-exit document can save its retained baseline without rereading and adopting disk', async () => {
  const persisted = {}, disk = { text: 'original' };
  let editor = await mount(persisted, disk);
  await editor.provider.readFile(editor.uri); editor.close();
  editor = await mount(persisted, disk);
  try {
    editor.document.isDirty = true; editor.document.text = 'hot-exit buffer';
    await editor.provider.writeFile(editor.uri, Buffer.from(editor.document.text), { create: true, overwrite: true });
    assert.equal(disk.text, 'hot-exit buffer'); assert.equal(editor.writes(), 1);
  } finally { editor.close(); }
});


test('host file intents use task URIs and supported zero-based ranges; shell theme updates the workbench', async () => {
  const options = { dark: false };
  const editor = await mount({}, { text: 'original' }, options);
  try {
    assert.equal(editor.themes.at(-1).value, 'Light Modern');
    await editor.commands.get('elevenex.code.open-file')('src/unicode é.ts', 7, 3);
    assert.equal(editor.opened.at(-1).uri.path, '/src/unicode é.ts');
    assert.deepEqual(Array.from(editor.opened.at(-1).options.selection.args), [6, 2, 6, 2]);
    await assert.rejects(editor.commands.get('elevenex.code.open-file')('../escape', 1, 1));
    options.dark = true; await editor.provider.stat(editor.uri);
    assert.equal(editor.themes.at(-1).value, 'Dark Modern');
  } finally { editor.close(); }
});


test('a reattached transport reconciles Explorer once without a filesystem change or a whole-tree snapshot', async () => {
  const options = { transportRevision: 0, pausedChanges: false };
  const editor = await mount({}, { text: 'original' }, options);
  const events = [], listener = editor.provider.onDidChangeFile(changes => events.push(...changes));
  try {
    options.transportRevision = 1;
    await editor.commands.get('elevenex.code.reconnect')();
    assert.ok(events.some(event => event.uri.path === '/'));
    events.length = 0;
    await editor.commands.get('elevenex.code.reconnect')();
    assert.equal(events.filter(event => event.uri.path === '/').length, 0);
  } finally { listener.dispose(); editor.close(); }
});

test('a transient open-file stat failure retains the file; an authoritative 404 still reports deletion', async () => {
  const options = { pausedChanges: false };
  const editor = await mount({}, { text: 'original' }, options);
  const events = [], listener = editor.provider.onDidChangeFile(changes => events.push(...changes));
  try {
    await editor.provider.stat(editor.uri);
    options.statFailure = 503;
    await editor.commands.get('elevenex.code.reconnect')();
    assert.equal(events.some(event => event.type === 3 && event.uri.path === editor.uri.path), false);
    options.statFailure = 404;
    await editor.commands.get('elevenex.code.reconnect')();
    assert.equal(events.some(event => event.type === 3 && event.uri.path === editor.uri.path), true);
  } finally { listener.dispose(); editor.close(); }
});
