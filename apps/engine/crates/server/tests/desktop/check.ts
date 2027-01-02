/**
 * The desktop's own client against a running engine: the renderer's requests
 * and validators, sent through the main process's gateway with a real window
 * credential. A reply the desktop would refuse fails the test.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  taskTerminal, taskTerminalFrame, taskTerminalList,
  type BackendApi, type BackendResult, type DesktopClientSession, type LeadCommand, type SessionChatStreamUpdate, type TaskTerminalFrame, type TaskTerminalMessage, type WorkspaceChange,
} from '@elevenex/shared';
import { artefactDocument, artefactPage } from '../../../../../desktop/src/artefacts/validation';
import { forwardBackendRequest } from '../../../../../desktop/src/backend-client/gateway-fetch';
import { terminalsPath } from '../../../../../desktop/src/backend-client/terminal-validation';
import { connectTerminalView } from '../../../../../desktop/src/backend-client/terminal-view';
import { requestBackendJson } from '../../../../../desktop/src/backend-client/transport';
import { transferReply } from '../../../../../desktop/src/code/transfer-contracts';
import { descriptor, reply as codeReply, type CodeOperation } from '../../../../../desktop/src/code/validation';
import { createBackendApi } from '../../../../../renderer/src/app/backend/http/api';
import { HttpClient } from '../../../../../renderer/src/app/backend/http/client';
import type { HttpTransport } from '../../../../../renderer/src/app/backend/http/transport';

const url = process.env['ENGINE_URL']!, key = process.env['ENGINE_KEY']!, folder = process.env['ENGINE_FOLDER']!;
const remote = process.env['ENGINE_REMOTE'] === '1';
const native = { 'X-Elevenex-Key': key };
const scope = randomUUID();
const environment = remote ? { kind: 'remote', hostId: 'test' } as const : { kind: 'local' } as const;
const sha = '1234567890'.repeat(4);

async function open(role: object): Promise<DesktopClientSession> {
  const response = await fetch(url + '/api/desktop-client/sessions', {
    method: 'POST', headers: { ...native, 'Content-Type': 'application/json' },
    body: JSON.stringify({ scopeId: scope, ...role }),
  });
  assert.equal(response.status, 200);
  return await response.json() as DesktopClientSession;
}

/** What the main process does with a request of the renderer. */
function gateway(session: DesktopClientSession): HttpTransport {
  return {
    baseUrl: () => 'https://backend.elevenex.invalid',
    async fetch(input, init) {
      // As in Electron, where a request has no signal of the page. Node's own
      // forgets the one it was made from at the next garbage collection.
      const { signal = new AbortController().signal, ...rest } = init ?? {};
      const request = new Request(input as string, rest);
      const target = new URL(request.url), path = target.pathname + target.search;
      const uploadBytes = init?.body ? Buffer.byteLength(init.body as string) : 0;
      const lease = {
        endpoint: { url, version: sha, headers: native, environment },
        signal, release() {},
      };
      return forwardBackendRequest(request, {
        method: request.method as 'GET', path, scope, session, lease: lease as never, uploadBytes,
        responseLimit: 28 * 1024 * 1024,
      }, 'app://elevenex', () => undefined);
    },
  };
}

const client = new HttpClient(gateway(await open({ role: 'workspace' })));
client.select({ id: scope, backendSha: sha, environment });
const api: BackendApi = createBackendApi(client);

let checked = 0;
// Something that keeps this program open is a mistake as well.
setTimeout(() => { console.error(`Still running after ${checked} replies`, process.getActiveResourcesInfo()); process.exit(1); }, 90_000).unref();
async function ok<T>(what: string, result: Promise<BackendResult<T>>): Promise<T> {
  const reply = await result;
  if (!reply.ok) throw new Error(what + ': ' + JSON.stringify(reply.error));
  checked++;
  return reply.value;
}
async function refused(what: string, result: Promise<BackendResult<unknown>>, status: number, message?: RegExp) {
  const reply = await result;
  assert(!reply.ok, what + ' was accepted');
  assert.equal(reply.error.status, status, what + ': ' + JSON.stringify(reply.error));
  if (message) assert.match(reply.error.message, message, what);
  checked++;
}
async function eventually<T>(what: string, look: () => Promise<T | undefined | false>): Promise<T> {
  for (const end = Date.now() + 20_000; Date.now() < end;) {
    const found = await look();
    if (found) return found;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error('Never happened: ' + what);
}
function repository(name: string): string {
  const path = join(folder, name);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'README.md'), '# ' + name + '\n');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: path });
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.com'); git('config', 'commit.gpgsign', 'false');
  git('add', '.'); git('commit', '-q', '-m', 'Begin');
  return path;
}

// Projects.
assert.equal((await ok('info', api.backendInfo(scope))).backendSha, sha);
const empty = await ok('no tasks', api.workspaceTasks(scope, { projectId: null }));
const news: WorkspaceChange[] = [];
let lost: unknown;
const follow = (after: string, task?: number) => api.workspaceEvents(scope, { after, ...(task === undefined ? {} : { task }) }, event => {
  if (event.type === 'change') { news.push(event.change); checked++; } else if (event.type === 'closed') lost = event.error;
});
follow(empty.changes);
/** The newest row that the stream brought. */
const task = (id: number) => news.flatMap(change => change.tasks).filter(row => row.id === id).at(-1);
const session = (id: number) => news.flatMap(change => change.sessions).filter(row => row.id === id).at(-1);
const first = repository('first'), second = repository('second');
// In the home folder, where nobody has linked them to anything.
repository('home/shop'); repository('home/kit');
assert.equal((await ok('name', api.workspaceProjectNameAvailability(scope, 'Desktop'))).available, true);
assert((await ok('folders', api.workspaceFolders(scope, { query: folder + '/f', limit: 20 }))).length > 0);
const created = await ok('create project', api.workspaceCreateProject(scope, {
  name: 'Desktop', path: first, appearance: { look: 'letters', hue: 'ocean' },
  repositorySetup: [{ path: first }],
}));
await eventually('the project is announced', async () => news.some(change => change.projects));
const projectId = created.project.id, repoId = created.repositories.items[0]!.id;
await ok('add repository', api.workspaceAddRepository(scope, { projectId, path: second }));
await ok('update project', api.workspaceUpdateProject(scope, { projectId, name: 'Desktop 2', agentInstructions: 'Be brief.' }));
const project = await ok('project', api.workspaceProject(scope, projectId));
assert.equal(project.repositories.items.length, 2);
assert.equal(project.project.agentInstructions, 'Be brief.');
const projects = await ok('projects', api.workspaceProjects(scope, { limit: 50 }));
assert.deepEqual(projects.items.map(item => item.id), [projectId]);
assert.deepEqual([projects.earlier, projects.activity], [false, { running: 0, attention: 0, projects: {} }]);
await refused('a second project of that name', api.workspaceCreateProject(scope, { name: 'Desktop 2', path: second }), 409);
await ok('branches', api.workspaceBranches(scope, { repoId, query: '', includeRemote: true }));

// Tasks.
const create = { repoId, name: 'Look at it', requestId: randomUUID() };
const taskId = (await ok('create task', api.workspaceCreateTask(scope, create))).id;
assert.equal((await ok('the same task', api.workspaceCreateTask(scope, create))).id, taskId);
assert.equal((await ok('task request', api.workspaceTaskRequest(scope, { repoId, requestId: create.requestId }))).task?.id, taskId);
await eventually('the task is ready', async () => task(taskId)?.state === 'ready');
await ok('rename task', api.workspaceRenameTask(scope, { taskId, name: 'Look closely' }));
await ok('stage', api.workspaceSetStage(scope, { taskId, stage: 'waiting' }));
const listed = await ok('tasks', api.workspaceTasks(scope, { projectId, state: 'active', task: taskId }));
assert.equal(listed.items.length, 1);
await eventually('the new name is announced', async () => task(taskId)?.name === 'Look closely' && task(taskId)?.stage === 'waiting');
// What the window shows is followed.
follow(news.at(-1)!.at, taskId);
await eventually('its checkout is described', async () => news.at(-1)?.git?.taskId === taskId);
assert.equal((await ok('all tasks', api.workspaceTasks(scope, { projectId: null, state: 'finished' }))).items.length, 0);
assert.equal((await ok('search', api.workspaceSearchTasks(scope, { projectId: null, query: 'closely', state: 'active' }))).length, 1);

// Conversations as rows.
const sessionId = listed.items[0]!.sessions.items[0]!.id;
const added: number[] = [];
for (const name of ['a', 'b', 'c']) added.push((await ok('create session', api.workspaceCreateSession(scope, { taskId, name }))).id);
await eventually('the new ones are announced', async () => added.every(id => session(id)?.status === 'queued'));
await ok('move', api.workspaceMoveSession(scope, { taskId, sessionId: added[0]!, parentSessionId: sessionId }));
await ok('move', api.workspaceMoveSession(scope, { taskId, sessionId: added[1]!, parentSessionId: sessionId }));
await eventually('the parent has two', async () => session(sessionId)?.childCount === 2);
const nested = { taskId, view: 'children', parentSessionId: sessionId, limit: 1 } as const;
const children = await ok('nested', api.workspaceSessions(scope, nested));
const more = await ok('more nested', api.workspaceSessions(scope, { ...nested, cursor: children.nextCursor! }));
assert.deepEqual([more.items[0]!.id, children.items[0]!.id], added.slice(0, 2), 'the newest page first');
const roots = await ok('roots', api.workspaceSessions(scope, { taskId, view: 'roots', limit: 1 }));
const older = await ok('more roots', api.workspaceSessions(scope, { taskId, view: 'roots', limit: 1, cursor: roots.nextCursor! }));
assert.deepEqual([roots.items[0]!.id, older.items[0]!.id, older.nextCursor], [added[2], sessionId, null]);
for (const id of added.slice(0, 2)) await ok('archive', api.workspaceArchiveSession(scope, { taskId, sessionId: id, confirmStop: false, includeChildren: false }));
await eventually('the archived are announced', async () => added.slice(0, 2).every(id => session(id)?.status === 'archived' && session(id)?.archivedAt));
const archive = { taskId, view: 'archived', limit: 1 } as const;
const archived = await ok('archived', api.workspaceSessions(scope, archive));
const earlier = await ok('more archived', api.workspaceSessions(scope, { ...archive, cursor: archived.nextCursor! }));
assert.deepEqual([archived.items[0]!.id, earlier.items[0]!.id].sort(), added.slice(0, 2).sort());
await ok('restore', api.workspaceRestoreSession(scope, { taskId, sessionId: added[0]! }));
await ok('delete', api.workspaceDeleteSession(scope, { taskId, sessionId: added[2]! }));
await eventually('the deleted one is gone', async () => news.some(change => change.gone.includes(added[2]!)));

// A conversation.
const chat = () => ({ taskId, sessionId, requestId: randomUUID() });
const opening = { loadingMode: 'progressive', summarizeCompleted: true, deferToolDetails: true, opening: true } as const;
const updates: SessionChatStreamUpdate[] = [];
const watch = { taskId, sessionId, watchId: randomUUID(), loadingMode: 'progressive', opening: true } as const;
let ended: unknown;
const stream = api.sessionChatStream(scope, watch, event => {
  if (event.type === 'page') updates.push(event.page); else if (event.type === 'closed') ended = event.error;
  return true;
});
await stream.started;
await eventually('the stream opens', async () => updates.length > 0);
const deliveryId = randomUUID();
await ok('send', api.sessionChatCommand(scope, { taskId, sessionId, action: { type: 'send', text: 'Please edit this.\n' + 'More. '.repeat(4000), queue: false }, deliveryId } as never));
await eventually('the prompt arrives', async () => (await ok('delivery', api.sessionChatDelivery(scope, { ...chat(), deliveryId }))).status === 'accepted');
const read = () => ok('read', api.sessionChatRead(scope, { ...chat(), ...opening }));
const page = await eventually('the turn is over', async () => {
  const page = await read();
  return page.items.some(item => 'completedTurn' in item) ? page : undefined;
}).catch(async (error: Error) => {
  const short = (_: string, value: unknown) => typeof value === 'string' ? value.slice(0, 80) : value;
  throw new Error(error.message + '\n' + JSON.stringify((await read()).items, short, 1).slice(0, 4000));
});
assert.equal(ended, undefined);
assert(updates.length > 1);

const records = page.items as unknown as Record<string, any>[];
const prompt = records.find(item => item['completedTurn'])!, turn = prompt['completedTurn'];
const answer = turn['reply'][0];
const whole = await ok('content', api.sessionChatContent(scope, { ...chat(), itemId: answer['id'], part: 'text', offset: 0, textSource: answer['textSource'] }));
assert.equal(whole.text.length, 16_000);
await ok('prompt edit', api.sessionChatPromptEdit(scope, { ...chat(), itemId: prompt['id'] }));
const turnId: string = prompt['id'];
const activity = await ok('turn work', api.sessionChatTurnWork(scope, {
  ...chat(), turnId, revision: turn['revision'], offset: 0,
}));
const call = (activity as any).timeline.find((row: any) => row?.kind === 'call');
assert.deepEqual([call.toolName, call.label], ['Write', 'edited.txt']);
const evidence = { turnId, item: { id: call.id, revision: turn['revision'] }, result: { id: call.resultId, revision: turn['revision'] } };
await ok('tool details', api.sessionChatToolDetails(scope, { ...chat(), ...evidence } as never));
// Just after a turn, what the checkout shows takes the place of what the agent reported.
const lines = await eventually('the changes of a turn hold still', async () => {
  const changes = await ok('changes', api.sessionChatChanges(scope, { ...chat(), turnId, offset: 0 }));
  assert.deepEqual(changes.files.map(file => file.path), ['edited.txt']);
  const reply = await api.sessionChatChanges(scope, { ...chat(), turnId, offset: 0, path: 'edited.txt', revision: changes.revision });
  return (reply.ok || reply.error.reason !== 'changes-moved') && ok('lines', Promise.resolve(reply));
});
assert.equal(lines.content?.lines.length, 1);
await ok('reported', api.sessionChatChanges(scope, { ...chat(), turnId, offset: 0, source: 'provider' }));
const catalog = await ok('catalog', api.sessionChatCatalog(scope, { ...chat(), provider: 'claude', refresh: true }));
assert.equal(catalog.models.length, 2);
await ok('slash', api.sessionChatSlash(scope, { ...chat(), provider: 'claude' }));
for (const action of [
  { type: 'model', model: 'small' }, { type: 'reasoning', effort: 'high' }, { type: 'plan', enabled: true }, { type: 'plan', enabled: false },
  { type: 'permission-mode', mode: 'auto' },
]) await ok('action ' + action.type, api.sessionChatCommand(scope, { taskId, sessionId, action } as never));
const data = Buffer.from('attached').toString('base64');
const upload = await ok('attachment', api.sessionChatUpload(scope, { ...chat(), id: randomUUID(), name: 'note.txt', size: 8, offset: 0, data }));
assert(upload.path?.endsWith('note.txt'));
await eventually('its turn is over in the list', async () => session(sessionId)?.status === 'review');
const activityNow = news.flatMap(change => change.activity ? [change.activity.running] : []);
// A turn this short may be over before its beginning is announced.
assert(activityNow.every(running => running <= 1) && activityNow.at(-1) === 0, 'activity: ' + activityNow);

// Its changes.
await eventually('the edit is announced', async () => news.some(change => change.git?.files === 1));
const git = await ok('git', api.workspaceGit(scope, taskId));
assert.equal(git.files, 1);
const list = await ok('review', api.taskReviewList(scope, { taskId, comparison: 'uncommitted', requestId: randomUUID(), offset: 0 }));
const exact = await ok('exact review', api.taskReviewList(scope, { taskId, comparison: 'uncommitted', requestId: randomUUID(), offset: 0, exact: true }));
assert.deepEqual([exact.settling ?? false, exact.uncounted ?? 0], [false, 0]);
// A list that still settles may get another revision, on a busy computer.
if (!list.settling) assert.equal(exact.revision, list.revision);
for (const comparison of ['last-commit', 'branch'] as const)
  await ok(comparison, api.taskReviewList(scope, { taskId, comparison, requestId: randomUUID(), offset: 0 }));
await ok('review file', api.taskReviewFile(scope, { taskId, comparison: 'uncommitted', requestId: randomUUID(), offset: 0, revision: exact.revision, path: 'edited.txt' }));
const selection = { includeUnstaged: true, excluded: [], includedSecrets: [] };
const preview = await ok('commit preview', api.workspaceCommitPreview(scope, { taskId, ...selection, query: '' }));
const commit = { taskId, type: 'commit', message: 'Edit', selection, revision: preview.revision } as const;
assert.equal((await ok('commit', api.workspaceGitAction(scope, commit))).files, 0);
await refused('the same commit again', api.workspaceGitAction(scope, commit), 409, /changed|commit/i);
await ok('rename branch', api.workspaceGitAction(scope, { taskId, type: 'rename-branch', branchName: 'renamed' }));
await refused('push without a remote', api.workspaceGitAction(scope, { taskId, type: 'push' }), 409);

// What only the main process asks for.
async function machine(path: string, body?: object): Promise<unknown> {
  const response = await fetch(url + path, {
    signal: AbortSignal.timeout(20_000), method: body ? 'POST' : 'GET', headers: { ...native, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body && JSON.stringify(body),
  });
  const value: unknown = await response.json();
  assert(response.ok, path + ': ' + JSON.stringify(value));
  checked++;
  return value;
}
const code = '/api/code-workspaces/' + taskId;
const about = descriptor(await machine(code), taskId);
const operate = async (operation: string, body: object) => machine(code + '/' + operation, { ...body, identity: about.identity });
const checkedCode = async (operation: CodeOperation, body: object) => codeReply(operation, await operate(operation, body)) as Record<string, any>;
await checkedCode('stat', { path: '/edited.txt' });
const text = await checkedCode('read', { path: '/edited.txt' });
await checkedCode('directory', { path: '/' });
await checkedCode('write', { path: '/edited.txt', content: data, revision: text['revision'] });
await checkedCode('mkdir', { path: '/docs' });
await checkedCode('rename', { path: '/docs', target: '/guides' });
await checkedCode('delete', { path: '/guides' });
await checkedCode('filenames', { query: 'edit' });
const search = await checkedCode('search', { query: 'attached' });
if (!search['done']) await checkedCode('search-page', { id: search['id'] });
await checkedCode('changes', { after: 0 });
const stat = transferReply('transfer-stat', await operate('transfer-stat', { path: '/edited.txt' })) as { revision: string };
transferReply('transfer-read', await operate('transfer-read', { path: '/edited.txt', offset: 0, revision: stat.revision }));
const begun = transferReply('upload-begin', await operate('upload-begin', { path: '/sent.txt', size: 8, revision: null })) as { id: string };
transferReply('upload-chunk', await operate('upload-chunk', { id: begun.id, offset: 0, content: data }));
transferReply('upload-commit', await operate('upload-commit', { id: begun.id }));

// Documents, which only an agent saves.
const documents = `/api/desktop-workspace/tasks/${taskId}/artefacts`;
assert.deepEqual(artefactPage(await machine(documents), taskId), { taskId, items: [], next: null });
/** What the agent of a conversation does with one of its tools. */
async function tool(session: number, name: string, input: object): Promise<any> {
  const token = join(folder, 'token-' + session);
  const reply = await eventually('an agent of ' + session + ' calls ' + name, async () => {
    const response = existsSync(token) && await fetch(url + '/api/mcp', {
      method: 'POST', signal: AbortSignal.timeout(20_000), headers: { Authorization: 'Bearer ' + readFileSync(token, 'utf8'), 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: input } }),
    });
    // It is just being started again.
    return response && response.status !== 401 && response;
  });
  // A call that takes some seconds is answered on a stream.
  const body = await reply.text(), last = body.split('\n').filter(line => line.startsWith('data: ')).at(-1)?.slice(6) ?? body;
  const { result } = JSON.parse(last) as { result?: { isError?: boolean; content: { text: string }[] } };
  assert(result && !result.isError, name + ': ' + JSON.stringify(result));
  return JSON.parse(result.content[0]!.text).data;
}
const save = (document: object) => tool(sessionId, 'save_task_artefact', document);
await save({ id: 'plan', title: 'The plan', format: 'markdown', content: '# Plan\n\nDo it. ✓\n', folder: ['Notes'] });
await save({ id: 'plan', title: 'The plan', format: 'markdown', content: '# Plan\n\nDone.\n', versionLabel: 'After review', expectedRevision: 1 });
await save({ id: 'speed', title: 'Speed', format: 'chart', chart: { type: 'bar', unit: 'ms', labels: ['before', 'after'], series: [{ label: 'start', values: [3000, 40] }] } });
for (const [path, content] of [['/page.html', '<!doctype html><link rel="stylesheet" href="page.css"><p id="note">Hello</p>'], ['/page.css', 'p { color: teal }']] as const)
  await checkedCode('write', { path, content: Buffer.from(content).toString('base64'), revision: null });
await save({ id: 'page', title: 'A page', format: 'html', path: 'page.html', files: ['page.css'], parts: [{ id: 'note', label: 'Note' }] });
for (let index = 0; index < 32; index++) await save({ id: 'log-' + index, title: 'Log ' + index, format: 'text', content: 'line ' + index });
const newest = artefactPage(await machine(documents), taskId), rest = artefactPage(await machine(documents + '?after=' + newest.next), taskId);
assert.deepEqual([newest.items.length, rest.items.map(item => item.id), rest.next], [32, ['page', 'speed', 'plan'], null]);
const states = artefactPage(await machine(documents + '/plan/versions'), taskId, 'plan').items;
assert.deepEqual(states.map(item => [item.revision, item.versionLabel]), [[2, 'After review'], [1, undefined]]);
for (const [id, kind, revision] of [['plan', 'markdown'], ['plan', 'markdown', 1], ['speed', 'chart'], ['page', 'html'], ['log-0', 'text']] as const) {
  const document = artefactDocument(await machine(`${documents}/${id}${revision ? '?revision=' + revision : ''}`), { taskId, id, revision });
  assert.equal(document.payload.kind, kind);
  if (document.payload.kind === 'html') assert.deepEqual(document.payload.bundle?.files.map(file => file.path), ['page.css']);
}

// A terminal, through the connection that the main process makes for a window.
class Port extends EventEmitter {
  readonly frames: TaskTerminalFrame[] = [];
  ended = false;
  postMessage(frame: Uint8Array | null) { if (frame) this.frames.push(taskTerminalFrame(frame, json => Buffer.from(json).toString())); else this.ended = true; }
  say(message: TaskTerminalMessage) { this.emit('message', { data: JSON.stringify(message) }); }
  printed() { return Buffer.concat(this.frames.map(frame => frame.type === 'output' ? frame.data : new Uint8Array())).toString(); }
  start() {}
  close() {}
}
const endpoint = { url, version: sha, headers: native, environment };
const terminals = async (terminal?: number, method: 'GET' | 'POST' | 'DELETE' = 'GET', body?: object, after = '') => {
  checked++;
  return requestBackendJson(endpoint, { path: terminalsPath(taskId, terminal) + after, method, ...(body ? { body } : {}) }, new AbortController().signal);
};
assert.deepEqual(taskTerminalList(await terminals()).terminals, []);
const shell = taskTerminal(await terminals(undefined, 'POST', { owner: randomUUID(), size: { cols: 90, rows: 20 } }));
const port = new Port();
connectTerminalView(port as never, { endpoint, signal: new AbortController().signal, release() {} } as never, { taskId, terminalId: shell.id, generation: null, after: 0 });
await eventually('the window may type', async () => port.frames.some(frame => frame.type === 'control' && frame.writable));
port.say({ type: 'input', sequence: 1, data: 'echo typed-by-hand\r' });
await eventually('what was typed is accepted', async () => port.frames.some(frame => frame.type === 'accepted' && frame.sequence === 1));
await eventually('the answer is shown', async () => port.printed().includes('typed-by-hand'));
const seen = taskTerminalList(await terminals()).terminals;
assert.deepEqual(seen.map(row => row.id), [shell.id]);
assert.match((await terminals(shell.id, 'GET', undefined, '/context?generation=' + seen[0]!.generation) as { text: string }).text, /typed-by-hand/);
await terminals(shell.id, 'POST', { type: 'interrupt', generation: seen[0]!.generation });
await terminals(shell.id, 'DELETE');
await eventually('the view ends with its terminal', async () => port.ended);
assert.equal(port.frames.at(-1)?.type, 'closed');

// The end.
const review = createBackendApi(client);
await ok('a detached review', review.taskReviewList(scope, { taskId, comparison: 'uncommitted', requestId: randomUUID(), offset: 0 }));
const closing = await ok('close preview', api.workspaceClosePreview(scope, taskId));
assert.equal(closing.uncommitted, 4);
stream.close();
assert.equal(lost, undefined);
assert.equal((await ok('finish', api.workspaceFinishTask(scope, { taskId, confirmStop: true }))).state, 'finished');
await ok('reopen', api.workspaceReopenTask(scope, taskId));
await eventually('the task is ready again', async () => task(taskId)?.state === 'ready');
await ok('retry a ready task', api.workspaceRetryTask(scope, taskId));
await ok('finish', api.workspaceFinishTask(scope, { taskId, confirmStop: true }));

// Both choices offered for a branch checked out outside Elevenex go through
// the same gateway as the setup buttons. Only the first may see local edits.
writeFileSync(join(first, 'local.txt'), 'unsaved work');
for (const recovery of ['use-existing', 'snapshot'] as const) {
  const { id } = await ok('task on main', api.workspaceCreateTask(scope, {
    repoId, name: recovery, mode: 'existing', branchName: 'main', requestId: randomUUID(),
  }));
  await eventually('checkout consent requested', async () => task(id)?.setupIssue?.code === 'external-checkout');
  assert.equal(task(id)?.setupIssue?.canUseSnapshot, true);
  await ok(recovery, api.workspaceRetryTask(scope, id, recovery));
  await eventually('checkout ready', async () => task(id)?.state === 'ready');
  assert.equal(task(id)?.branchName, recovery === 'use-existing' ? 'main' : '');
  const preview = await ok('recovered checkout', api.workspaceClosePreview(scope, id));
  assert.equal(preview.uncommitted, recovery === 'use-existing' ? 1 : 0);
  await ok('finish recovered task', api.workspaceFinishTask(scope, { taskId: id, confirmStop: true }));
  assert.equal(readFileSync(join(first, 'local.txt'), 'utf8'), 'unsaved work');
}

// Make a local remote unavailable. Consent is for the exact saved revision
// shown by the desktop, even if an older choice arrives at the engine first.
const offlineGit = (...args: string[]) => execFileSync('git', args, { cwd: second, encoding: 'utf8' }).trim();
offlineGit('remote', 'add', 'origin', join(folder, 'offline.git'));
offlineGit('update-ref', 'refs/remotes/origin/main', 'HEAD');
const offline = await ok('start offline', api.workspaceCreateTask(scope, {
  repoId: project.repositories.items.find(item => item.id !== repoId)!.id,
  name: 'Offline', branchName: 'recover-offline', baseRef: 'refs/remotes/origin/main', requestId: randomUUID(),
}));
const saved = await eventually('saved revision offered', async () => task(offline.id)?.setupIssue?.savedCommit);
assert.equal(saved, offlineGit('rev-parse', 'HEAD'));
await refused('stale revision', api.workspaceRetryTask(scope, offline.id, 'use-saved-ref', '0'.repeat(saved.length)), 409);
await ok('saved revision', api.workspaceRetryTask(scope, offline.id, 'use-saved-ref', saved));
await eventually('offline checkout ready', async () => task(offline.id)?.state === 'ready');
const finishOffline = () => ok('finish offline task', api.workspaceFinishTask(scope, { taskId: offline.id, confirmStop: true }));
await finishOffline();
offlineGit('branch', '-D', 'recover-offline');
await ok('reopen without branch', api.workspaceReopenTask(scope, offline.id));
await eventually('branch restoration offered', async () => task(offline.id)?.setupIssue?.workspaceRecovery === 'restore-branch');
await ok('restore branch', api.workspaceRetryTask(scope, offline.id, 'restore-branch'));
await eventually('branch restored', async () => task(offline.id)?.state === 'ready');
assert.equal(offlineGit('rev-parse', 'recover-offline'), saved);
await finishOffline();

// A goal and its lead.
const goalId = (await ok('create a goal’s task', api.workspaceCreateTask(scope, { repoId, name: 'Safe retries', requestId: randomUUID() }))).id;
await eventually('the goal’s checkout is ready', async () => task(goalId)?.state === 'ready');
const leadId = (await ok('the lead’s session', api.workspaceSessions(scope, { taskId: goalId, view: 'roots', limit: 1 }))).items[0]!.id;
follow(news.at(-1)!.at, goalId);
await ok('start a goal', api.workspaceChangeLead(scope, { task: goalId, revision: 0, requestId: randomUUID(), command: {
  action: 'start', session: leadId, brief: 'Make retries safe, then wait',
  limits: { parallel: null, assignments: null, integrate: true, builder: null, investigator: null, verifier: null },
} }));
await eventually('a window on the plan hears what its lead does', async () => news.some(change => change.doing?.some(row => row.session === leadId && row.detail)));
const desk = await ok('desk', api.workspaceLeads(scope, undefined, goalId, { project: projectId, keep: [goalId] }));
assert.equal(desk.optionalLeadLimits, true);
assert.deepEqual(desk.items.map(card => [card.task, card.session]), [[goalId, leadId]]);
assert(desk.running?.includes(leadId));
const plan = await ok('plan', api.workspaceLead(scope, goalId));
assert.deepEqual(plan.live.map(live => [live.session, live.status, live.harness]), [[leadId, 'running', 'claude']]);
assert(plan.live[0]?.doing);
assert.equal(plan.goal.limits.parallel, null);
assert.equal(plan.goal.limits.assignments, null);
assert(plan.started?.[leadId]);
assert.deepEqual(plan.talks, []);
assert.equal(plan.goal.dated?.length, plan.goal.changes.length);
await ok('pause', api.workspaceChangeLead(scope, { task: goalId, revision: plan.goal.revision, requestId: randomUUID(), command: { action: 'pause', paused: true } }));
assert.equal((await ok('paused plan', api.workspaceLead(scope, goalId))).goal.paused, true);
await eventually('its lead has stopped', async () => !(await ok('desk again', api.workspaceLeads(scope))).running?.length);
await ok('finish the goal’s task', api.workspaceFinishTask(scope, { taskId: goalId, confirmStop: true }));

// A first message, on a machine that was not set up for it.
await ok('what to start with', api.workspaceStartOptions(scope, {}));
const offer = await ok('what to start with after the search', api.workspaceStartOptions(scope, { provider: 'claude', wait: true }));
assert.equal(offer.searching, false);
assert.deepEqual([offer.providers.map(row => row.id), offer.catalog?.models.length], [['claude'], 2]);
const shop = offer.repositories.find(row => row.name === 'shop')!;
assert.deepEqual([shop.repoId, shop.projectId], [null, null]);
assert(offer.repositories.some(row => row.repoId === repoId && row.projectId === projectId && row.usedAt));
const sketch = { id: randomUUID(), name: 'sketch.txt', size: 8 };
const message = { requestId: randomUUID(), text: ' Sell in two shops\n\nas in the sketch', paths: [shop.path], files: [sketch],
  agent: { provider: 'claude', model: 'small', reasoning: 'high', fast: false } };
const receipt = await ok('start', api.workspaceStart(scope, message));
assert.deepEqual(await ok('the same start', api.workspaceStart(scope, message)), receipt);
await refused('another message under its id', api.workspaceStart(scope, { ...message, text: 'Something else' }), 409);
const waiting = { requestId: message.requestId, text: message.text, state: 'waiting' };
await eventually('its workspace is ready', async () => task(receipt.task)?.state === 'ready');
// The file is not there yet, so the message is held, for this window and for any other.
assert.deepEqual(task(receipt.task)?.start, waiting);
const holding = await ok('the task of a held message', api.workspaceTask(scope, receipt.task));
assert.deepEqual([holding.start, holding.name, holding.repoId], [waiting, 'Sell in two shops', receipt.repo]);
await ok('its file', api.sessionChatUpload(scope, { taskId: receipt.task, sessionId: receipt.session, requestId: randomUUID(), ...sketch, offset: 0, data }));
await eventually('the lead has the message', async () => !task(receipt.task)?.start);

// Its lead and their agents work in two repositories.
const shopPlan = async () => (await ok('the plan', api.workspaceLead(scope, receipt.task)));
const lead = async (name: string, input: object) => tool(receipt.session, name, { requestId: randomUUID(),
  ...(name === 'lead_plan' || name === 'lead_integrate' ? { revision: (await shopPlan()).goal.revision } : {}), ...input });
await lead('lead_plan', { criteria: ['Both shops sell'], summary: 'Two shops', next: 'Build both sides' });
const kit = (await tool(receipt.session, 'lead_repos', { query: 'kit' })).repos[0];
assert.deepEqual([kit.name, kit.id], ['kit', undefined]);
const part = { group: 'Code', scope: ['src'], after: [] };
const parts: number[] = [];
for (const more of [{ name: 'Show both shops' }, { name: 'Price for both', repo: kit.path, model: 'small', effort: 'low', why: 'A small change' }])
  parts.push((await lead('lead_task', { ...part, role: 'builder', brief: 'Sell in both', ...more })).child);
const split = (await shopPlan()).goal, other = split.repos![1]!;
assert.deepEqual([split.repos!.map(row => row.name), split.workers.map(row => row.repo)], [['shop', 'kit'], split.repos!.map(row => row.repo)]);
assert.deepEqual([split.workers[1]!.harness, split.workers[1]!.model, split.workers[1]!.effort, split.workers[1]!.why], ['claude', 'small', 'low', 'A small change']);
const shopCard = async () => (await ok('the card', api.workspaceLeads(scope, undefined, receipt.task))).items.find(card => card.task === receipt.task)!;
assert.deepEqual([(await shopCard()).repoNames, (await shopCard()).support, (await shopCard()).troubles], [['shop', 'kit'], [other.task], undefined]);
const work = async (child: number, report: (ticket: string, path: string) => Promise<object>) => {
  await lead('lead_dispatch', { child, instruction: 'Begin' });
  const owner = (await shopPlan()).goal.workers.find(row => row.task === child)!.session;
  const ticket = (await tool(owner, 'lead_brief', { full: true })).goal.workers[0].ticket;
  const { path } = await tool(receipt.session, 'get_task', { taskId: child });
  await tool(owner, 'worker_report', { requestId: randomUUID(), ticket, note: 'Done', ...await report(ticket, path) });
  // The agent of the test ends its turn with that.
  writeFileSync(join(folder, 'reported-' + ticket), '');
};
for (const child of parts) {
  await work(child, async (_, path) => {
    mkdirSync(join(path, 'src'), { recursive: true });
    writeFileSync(join(path, 'src/price.txt'), 'one price\n');
    return { status: 'ready', files: ['src/price.txt'] };
  });
  await eventually('the builder rests', async () => !(await ok('who runs', api.workspaceLeads(scope))).running?.length);
  const goal = (await shopPlan()).goal, row = goal.workers.find(row => row.task === child)!;
  await lead('lead_integrate', { child, tip: row.tip, candidate: goal.repos!.find(repo => repo.repo === row.repo)!.candidate });
}
const checker = (await lead('lead_task', { ...part, role: 'verifier', name: 'Buy in both', brief: 'Buy something in both' })).child as number;
assert.equal((await shopCard()).support?.length, 2, 'it gets a copy of the other repository');
const both = (await shopPlan()).goal;
await work(checker, async () => ({ status: 'checked', evidence: { candidate: both.candidate, headline: 'Both shops sell',
  checks: [{ criterion: 'Both shops sell', verdict: 'passed', ran: 'Both shops', observation: 'Bought one thing in each' }] } }));
await eventually('the copy is put away', async () => (await shopCard()).support?.length === 1);
const proven = await shopPlan();
assert.deepEqual([proven.goal.proof?.stale, proven.goal.proof?.candidates], [false, [{ repo: other.repo, candidate: both.repos![1]!.candidate }]]);
assert.deepEqual(proven.remotes?.map(row => row.repo), [other.repo]);
await eventually('everybody rests', async () => !(await ok('who runs', api.workspaceLeads(scope))).running?.length);
const decide = async (command: LeadCommand) => ok(command.action, api.workspaceChangeLead(scope, { task: receipt.task, revision: (await shopPlan()).goal.revision, requestId: randomUUID(), command }));
await decide({ action: 'accept', candidate: both.candidate });
const close = await decide({ action: 'close', candidate: both.candidate, remote: null, children: [...parts, checker] });
// The main process refuses a receipt with any other task, although that of the other repository closes as well.
assert.deepEqual([...close.closedTasks!].sort(), [receipt.task, ...parts, checker].sort());
await eventually('the branch in the other repository is closed', async () => (await ok('its task', api.workspaceTask(scope, other.task))).state === 'finished');
assert.equal((await ok('the desk after it', api.workspaceLeads(scope))).closed?.[0]?.task, receipt.task);
await ok('delete the project of the message', api.workspaceDeleteProject(scope, receipt.project));

await refused('a task that never was', api.workspaceTask(scope, 999), 404);
await ok('archive project', api.workspaceArchiveProject(scope, projectId));
await ok('restore project', api.workspaceRestoreProject(scope, projectId));
await ok('delete project', api.workspaceDeleteProject(scope, projectId));
assert.equal((await ok('projects', api.workspaceProjects(scope, { limit: 50 }))).items.length, 0);
client.dispose();
console.log(checked + ' replies were accepted by the desktop');
