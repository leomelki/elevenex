import { signal, type WritableSignal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import type { BackendResult, StartOptions, StartReceipt, StartRequest, WorkspaceTask } from '@elevenex/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BACKEND_API } from '../backend/backend-client.service';
import { SessionChatClient } from '../backend/session-chat-client.service';
import { workspaceSession, workspaceTask } from '../testing/samples';
import { WorkspaceStore } from '../workspace/workspace.store';
import { StartStore } from './start.store';

const ok = <T>(value: T): BackendResult<T> => ({ ok: true, value });
const lost: BackendResult<never> = { ok: false, error: { code: 'outcome-unknown', message: 'Lost' } };
const refused: BackendResult<never> = { ok: false, error: { code: 'http', status: 422, message: 'Not a repository any more.' } };
const receipt: StartReceipt = { task: 7, session: 70, project: 3, repo: 4 };
const options: StartOptions = {
  repositories: [{ path: '/code/website', name: 'website', repoId: null, projectId: null, usedAt: 1 }, { path: '/code/api', name: 'api', repoId: 4, projectId: 3, usedAt: null }], searching: false,
  providers: [{ id: 'claude', label: 'Claude Code' }, { id: 'codex', label: 'Codex' }],
  presets: [{ id: 'deep', name: 'Deep', provider: 'claude', providerLabel: 'Claude Code', model: 'opus', modelLabel: 'Opus', reasoning: 'high', fast: false }], defaultPreset: 'deep',
  catalog: { provider: 'claude', label: 'Claude Code', model: 'sonnet', models: [{ id: 'sonnet', label: 'Sonnet', reasoningEfforts: ['low', 'high'], supportsFastMode: false }], reasoning: 'low', fast: false, reasoningAvailable: true, fastAvailable: false, error: null },
};

function setup({ live = true, start = [ok(receipt)] as BackendResult<StartReceipt>[], read = ok(options) as BackendResult<StartOptions> } = {}) {
  const scope: WritableSignal<string | null> = signal(live ? 'scope' : null), selectedProject = signal<{ id: number; name: string } | null>(null);
  const workspace = {
    scopeId: scope, canRead: () => !!scope(), restoring: signal(false), machine: signal<{ id: string; name: string; busy?: { step: string; meta?: string; retrying?: boolean } }>({ id: 'local', name: 'This PC' }), activeProject: signal('all'), selectedProject, projects: signal([{ id: '3', name: 'Shop' }]),
    taskChanges: new Subject<WorkspaceTask>(), taskRecord: () => null, openSession: vi.fn(async () => ({ scopeId: 'scope', taskId: 7, sessionId: 70 })), retryPreparation: vi.fn(async () => undefined), openEmptyTask: vi.fn(),
  };
  const api = {
    workspaceStartOptions: vi.fn(async () => read),
    workspaceStart: vi.fn<(scope: string, request: StartRequest) => Promise<BackendResult<StartReceipt>>>(async () => start.length > 1 ? start.shift()! : start[0]!),
    workspaceProjectNameAvailability: vi.fn(async (_scope: string, name: string) => ok({ available: name !== 'tool' })),
    workspaceCreateProject: vi.fn(async (): Promise<BackendResult<{ project: { id: number } }>> => ok({ project: { id: 9 } })),
    workspaceProject: vi.fn(async () => ok({ project: { id: 3 }, repositories: { items: [{ id: 4, projectId: 3, name: 'shop', path: '/code/shop', defaultBase: 'main' }], nextCursor: null } })),
    workspaceTaskRequest: vi.fn(async () => ok({ task: null as WorkspaceTask | null })),
    workspaceCreateTask: vi.fn(async (): Promise<BackendResult<WorkspaceTask>> => ok(workspaceTask(7, { projectId: 3, repoId: 4 }))),
    workspaceTask: vi.fn(async () => ok(workspaceTask(7))),
    workspaceSessions: vi.fn(async () => ok({ items: [workspaceSession(70, 7, { canDelete: true })], nextCursor: null })),
    workspaceLeads: vi.fn(async () => ok({ items: [], more: false })), workspaceLead: vi.fn(async () => lost), workspaceChangeLead: vi.fn(async () => ok({ task: 7 })), sessionChatCommand: vi.fn(async () => ok({ accepted: true })),
  };
  const upload = vi.fn(async (_scope: string, part: { id: string; size: number; offset: number; data: string }) => ok({ id: part.id, offset: part.size, path: '/files/' + part.id }));
  TestBed.configureTestingModule({ providers: [StartStore, { provide: WorkspaceStore, useValue: workspace }, { provide: BACKEND_API, useValue: api }, { provide: SessionChatClient, useValue: { upload } }] });
  const store = TestBed.inject(StartStore);
  store.watched.set(1);
  return { store, workspace, api, upload, scope, selectedProject };
}
async function pass(time = 0): Promise<void> {
  for (let turn = 0; turn < 12; turn++) { TestBed.tick(); await Promise.resolve(); }
  await vi.advanceTimersByTimeAsync(time);
  for (let turn = 0; turn < 12; turn++) { TestBed.tick(); await Promise.resolve(); }
}

describe('the first message', () => {
  beforeEach(() => { vi.useFakeTimers(); localStorage.clear(); sessionStorage.clear(); });
  afterEach(() => { TestBed.resetTestingModule(); vi.useRealTimers(); });

  it('shows at once, waits for the machine, and goes with what was on screen', async () => {
    const { store, api, scope, workspace } = setup({ live: false });
    await pass();
    expect(store.submit('  Add dark mode ')).toBe(true);
    expect(store.message()).toMatchObject({ text: 'Add dark mode', activity: 'Goes out when This PC is ready', editable: true });
    await pass(5000);
    expect(api.workspaceStart).not.toHaveBeenCalled();
    // The reason stays readable while the next try is under way.
    workspace.machine.set({ id: 'local', name: 'This PC', busy: { step: 'Reconnecting', meta: 'The server refused the connection', retrying: true } }); await pass();
    expect(store.trouble()).toBe('The server refused the connection');
    workspace.machine.set({ id: 'local', name: 'This PC', busy: { step: 'Reconnecting' } }); await pass();
    expect(store.message()?.activity).toBe('Goes out when This PC is ready · The server refused the connection');
    scope.set('scope'); await pass();
    expect(api.workspaceStart).toHaveBeenCalledExactlyOnceWith('scope', { requestId: expect.any(String), text: 'Add dark mode', paths: ['/code/website'] });
    expect(store.receipt()).toEqual(receipt);
  });

  it('asks for a lost reply with the same request, and lets a person decide after that', async () => {
    const { store, api } = setup({ start: [lost, lost, lost, lost, ok(receipt)] });
    await pass(); store.submit('Once'); await pass();
    expect(store.message()?.activity).toBe('Checking whether it arrived'); expect(store.message()?.editable).toBe(false);
    await pass(400); await pass(2000); await pass(6000);
    expect(store.message()).toMatchObject({ error: 'No answer yet. It may have started.', action: 'Check again', editable: false });
    store.edit(); expect(store.attempt()).not.toBeNull();
    store.act(); await pass(10);
    expect(store.receipt()).toEqual(receipt);
    const sent = api.workspaceStart.mock.calls.map(call => call[1]);
    expect(sent).toHaveLength(5);
    expect(new Set(sent.map(request => JSON.stringify(request))).size).toBe(1);
  });

  it('keeps the text when it is refused, and sends another place as another request', async () => {
    const { store, api } = setup({ start: [refused, refused, ok(receipt)] });
    await pass(); store.submit('Fix it'); await pass();
    expect(store.message()).toMatchObject({ text: 'Fix it', error: 'Not a repository any more.', action: 'Try again', editable: true });
    store.act(); await pass();
    store.choose({ kind: 'repository', path: '/code/api', name: 'api' }); await pass();
    const [first, again, other] = api.workspaceStart.mock.calls.map(call => call[1]);
    expect(again).toEqual(first);
    expect(other).toMatchObject({ text: 'Fix it', paths: ['/code/api'] });
    expect(other?.requestId).not.toBe(first?.requestId);
  });

  it('gives the message back to the field, before what was written since', async () => {
    const { store } = setup({ start: [refused] });
    await pass(); store.attach([new File(['a'], 'a.txt')]); store.submit('First'); await pass();
    store.write('Second'); store.edit();
    expect(store.draft()).toBe('First\n\nSecond'); expect(store.files()).toHaveLength(1); expect(store.attempt()).toBeNull();
  });

  it('survives a reload: what was sent is looked up, and what was not is sent', async () => {
    const { store, api } = setup({ start: [lost] });
    await pass(); store.submit('Before the reload'); store.write('next'); await pass();
    const request = api.workspaceStart.mock.calls[0]?.[1];
    globalThis.dispatchEvent(new Event('pagehide'));
    TestBed.resetTestingModule();
    const later = setup();
    await pass(1);
    expect(later.api.workspaceStart.mock.calls[0]?.[1]).toEqual(request);
    expect(later.store.draft()).toBe('next');
  });

  it('uploads files to the new conversation under the names it announced, and says which limit was met', async () => {
    vi.useRealTimers();
    const { store, api, upload } = setup();
    const until = (check: () => void) => vi.waitFor(() => { TestBed.tick(); check(); });
    await until(() => expect(store.options()).not.toBeNull());
    store.attach(Array.from({ length: 9 }, (_, index) => new File(['x' + index], `note-${index}.txt`)));
    expect(store.files()).toHaveLength(8); expect(store.limit()).toContain('8 files');
    store.detach(store.files()[0]!.id);
    for (const file of store.files().slice(1)) store.detach(file.id);
    store.submit('');
    await until(() => expect(upload).toHaveBeenCalledOnce());
    const sent = api.workspaceStart.mock.calls[0]?.[1];
    expect(sent).toMatchObject({ text: '', files: [{ name: 'note-1.txt', size: 2 }] });
    expect(upload.mock.calls[0]?.[1]).toMatchObject({ taskId: 7, sessionId: 70, id: sent?.files?.[0]?.id, offset: 0, size: 2 });
    store.release(); store.write('a'.repeat(64_002));
    expect(store.limit()).toContain('Remove 2'); expect(store.submit(store.draft())).toBe(false);
  });

  it('clones an address first, and looks for it after a lost reply instead of cloning twice', async () => {
    const { store, api } = setup();
    await pass();
    api.workspaceCreateProject.mockResolvedValueOnce(lost);
    store.choose({ kind: 'setup', path: '/code/tool', name: 'tool', clone: 'https://example.com/tool.git' });
    store.submit('Look around'); await pass();
    expect(store.message()?.activity).toBe('Looking for tool');
    api.workspaceStartOptions.mockResolvedValue(ok({ ...options, repositories: [{ path: '/code/tool', name: 'tool', repoId: 8, projectId: 12, usedAt: null }] }));
    await pass(400);
    expect(api.workspaceCreateProject).toHaveBeenCalledOnce();
    expect(api.workspaceCreateProject.mock.calls[0]).toEqual(['scope', expect.objectContaining({ name: 'tool 2', path: '/code/tool', repositorySetup: [{ path: '/code/tool', clone: 'https://example.com/tool.git' }] })]);
    expect(api.workspaceStart.mock.calls[0]?.[1]).toMatchObject({ projectId: 12, text: 'Look around' });
  });

  it('starts the next message in what it cloned, and does not clone it again', async () => {
    const { store, api } = setup();
    await pass();
    store.choose({ kind: 'setup', path: '/code/new', name: 'new', clone: 'https://example.com/new.git' });
    api.workspaceStart.mockImplementationOnce(async () => {
      api.workspaceStartOptions.mockResolvedValue(ok({ ...options, repositories: [{ path: '/code/new', name: 'new', repoId: 8, projectId: 9, usedAt: 2 }, ...options.repositories] }));
      return ok(receipt);
    });
    store.submit('Look around'); await pass(); store.release();
    expect(store.line().name).toBe('new');
    store.submit('And now this'); await pass();
    expect(api.workspaceCreateProject).toHaveBeenCalledOnce();
    expect(api.workspaceStart.mock.calls.map(call => call[1].projectId ?? call[1].paths)).toEqual([9, ['/code/new']]);
  });

  it('leaves an address in the message to the engine, and sends the repository that the message names', async () => {
    const { store, api } = setup();
    await pass(); store.write('Read https://example.com/team/reports.git');
    expect(store.line()).toMatchObject({ before: 'Starts in', name: 'reports' });
    store.submit(store.draft()); await pass(); store.release();
    store.submit('Fix the api project'); await pass();
    const [address, name] = api.workspaceStart.mock.calls.map(call => call[1]);
    expect([address?.paths, address?.projectId]).toEqual([undefined, undefined]);
    expect(name?.paths).toEqual(['/code/api']);
  });

  it('takes the next agent when the usual one cannot answer', async () => {
    const signedOut: StartOptions = { ...options, presets: [], defaultPreset: null, catalog: { ...options.catalog!, error: 'Claude Code is not signed in.' } };
    const { store, api } = setup({ read: ok(signedOut) });
    api.workspaceStartOptions.mockResolvedValueOnce(ok(signedOut)).mockResolvedValue(ok({ ...signedOut, catalog: { ...options.catalog!, provider: 'codex', label: 'Codex' } }));
    await pass();
    expect(store.agents.card()).toBe('harness:codex');
    expect(store.agents.cards().map(card => card.modelLabel)).toEqual(['Not ready', '\u00a0']);
    expect(store.agents.request()).toEqual({ agent: { provider: 'codex', model: null, reasoning: null, fast: false } });
  });

  it('sends what the cards and the menu show', async () => {
    const { store, api, selectedProject } = setup();
    await pass();
    expect(store.agents.card()).toBe('deep'); expect(store.agents.request()).toEqual({ preset: 'deep' });
    store.agents.change({ ...store.agents.agent()!, thinking: 'low' });
    expect(store.agents.card()).toBe('');
    selectedProject.set({ id: 3, name: 'Shop' }); store.submit('Go'); await pass();
    expect(api.workspaceStart.mock.calls[0]?.[1]).toMatchObject({ projectId: 3, agent: { provider: 'claude', model: 'opus', reasoning: 'low', fast: false } });
  });

  it('names the agent when the default preset belongs to one that is not installed', async () => {
    const { store } = setup({ read: ok({ ...options, defaultPreset: 'gone' }) });
    await pass();
    expect(store.agents.card()).toBe('');
    expect(store.agents.request()).toEqual({ agent: { provider: 'claude', model: 'sonnet', reasoning: 'low', fast: false } });
  });

  describe('on an engine without it', () => {
    const older = { read: { ok: false, error: { code: 'http', status: 404, message: 'Gone' } } as BackendResult<StartOptions> };
    it('makes a task and hands the brief to a lead', async () => {
      const { store, api } = setup(older);
      await pass(); store.submit('Faster checkout'); await pass();
      expect(api.workspaceStart).not.toHaveBeenCalled();
      expect(api.workspaceCreateTask).toHaveBeenCalledWith('scope', expect.objectContaining({ repoId: 4, name: 'Faster checkout', mode: 'new' }));
      expect(api.workspaceChangeLead).toHaveBeenCalledWith('scope', expect.objectContaining({ task: 7, command: expect.objectContaining({ action: 'start', session: 70, brief: 'Faster checkout' }) }));
    });
    it('looks the task up after a lost reply, and never writes twice in a conversation that began', async () => {
      const { store, api } = setup(older);
      api.workspaceCreateTask.mockResolvedValueOnce(lost);
      await pass(); store.submit('Once'); await pass();
      api.workspaceTaskRequest.mockResolvedValue(ok({ task: workspaceTask(7, { projectId: 3, repoId: 4 }) }));
      api.workspaceSessions.mockResolvedValue(ok({ items: [workspaceSession(70, 7)], nextCursor: null }));
      await pass(400);
      expect(api.workspaceCreateTask).toHaveBeenCalledOnce();
      expect(store.receipt()).toMatchObject({ task: 7, session: 70 });
      expect(api.workspaceChangeLead).not.toHaveBeenCalled(); expect(api.sessionChatCommand).not.toHaveBeenCalled();
    });
  });
});
