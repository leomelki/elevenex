import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BackendResult, ElevenexBridge, LeadInput, LeadResult, WorkspaceBranch } from '@elevenex/shared';
import { BackendClientService, ELEVENEX_BRIDGE } from '../../backend/backend-client.service';
import { WorkspaceStore } from '../../workspace/workspace.store';
import { LeadsStore } from './leads.store';
import { WorkStartController } from './work-start.controller';
import { WorkStartAgent } from './work-start-agent';

const ok = <T>(value: T): BackendResult<T> => ({ ok: true, value });
async function flush(): Promise<void> { for (let index = 0; index < 20; index++) await Promise.resolve(); }

function setup(withAgentCatalog = false) {
  const created: LeadInput<'tasksCreateWithSession'>[] = [];
  const branches: WorkspaceBranch[] = [{
    name: 'origin/feat/x', ref: 'refs/remotes/origin/feat/x', remoteBranch: 'feat/x',
    current: false, isDefault: false, defaultBase: 'refs/remotes/origin/trunk', heldTaskName: null,
  }];
  const workspaceProject = vi.fn(async (_scope: string, id: number) => ok({
    project: { id, name: id === 1 ? 'Web' : 'Mobile', agentInstructions: null },
    repositories: { items: [id === 1
      ? { id: 2, projectId: 1, name: 'web', path: '/web', defaultBase: 'refs/heads/trunk' }
      : { id: 3, projectId: 2, name: 'mobile', path: '/mobile', defaultBase: null }], nextCursor: null },
  }));
  const workspaceBranches = vi.fn(async () => ok<readonly WorkspaceBranch[]>(branches));
  const catalog = vi.fn(async (_scope: string, input: LeadInput<'workStartAgentCatalog'>) => ok<LeadResult<'workStartAgentCatalog'>>({
    provider: input.provider ?? 'codex',
    models: [{ id: 'default', label: 'Default', reasoningEfforts: ['medium'], supportsFastMode: false }],
    model: 'default', reasoning: 'medium', fast: false, reasoningAvailable: true, fastAvailable: true, error: null,
  }));
  const bridge: Partial<ElevenexBridge> = {
    tasksCreateWithSession: vi.fn(async (_scope: string, input: LeadInput<'tasksCreateWithSession'>): Promise<BackendResult<LeadResult<'tasksCreateWithSession'>>> => {
      created.push(input); return ok({ taskId: 9, sessionId: null });
    }),
    workspaceProject,
    workspaceBranches,
    ...(withAgentCatalog ? { workStartAgentCatalog: catalog } : {}),
  };
  const workspace = {
    activeProject: signal('all'), projects: signal([{ id: '1', name: 'Web' }, { id: '2', name: 'Mobile' }]),
    openSession: vi.fn(async () => null), loadTasks: vi.fn(async () => undefined),
  };
  const leads = { scopeId: signal<string | null>('scope'), main: signal(null), closeMain: vi.fn(), create: vi.fn(), creating: signal(null) };
  TestBed.configureTestingModule({ providers: [WorkStartController, WorkStartAgent,
    { provide: ELEVENEX_BRIDGE, useValue: bridge }, { provide: WorkspaceStore, useValue: workspace }, { provide: LeadsStore, useValue: leads },
    { provide: BackendClientService, useValue: { state: signal({ revision: 1, scope: { id: 'scope', environment: { kind: 'local' } } }) } }] });
  const start = TestBed.inject(WorkStartController);
  start.activate();
  return { start, created, workspaceBranches, workspaceProject, catalog, leads };
}

async function settleProject(): Promise<void> { TestBed.tick(); await flush(); }

afterEach(() => { TestBed.resetTestingModule(); vi.useRealTimers(); });

describe('WorkStartController', () => {
  it('uses the session default and sends the selected configuration for both task and lead workers', async () => {
    const { start, created, catalog, leads } = setup(true);
    await settleProject();
    expect(catalog).toHaveBeenCalledWith('scope', {});
    expect(start.worker.agent().harness).toBe('codex');
    start.worker.change({ harness: 'claude', mark: 'claude', model: '' });
    await settleProject();
    expect(catalog).toHaveBeenCalledWith('scope', { provider: 'claude' });
    start.worker.change({ harness: 'claude', mark: 'claude', model: 'opus', thinking: 'high', fast: true });
    const preset = { provider: 'claude', model: 'opus', reasoningEffort: 'high', fastMode: true };
    expect(await start.start('task', 'Check the release')).toBe(true);
    expect(created[0]?.preset).toEqual(preset);
    leads.create.mockResolvedValue({ id: 8 });
    expect(await start.start('lead', 'Coordinate the release')).toBe(true);
    expect(leads.create).toHaveBeenCalledWith(expect.objectContaining({
      taskPreset: preset, leadAgent: { provider: 'codex' },
    }));
  });

  it('starts a new branch from the repository base ref', async () => {
    const { start, created } = setup();
    await settleProject();
    expect(await start.start('task', 'Fix the refund rounding')).toBe(true);
    expect(created[0]).toMatchObject({ mode: 'new', branch: 'fix-the-refund-rounding', base: 'refs/heads/trunk', prompt: 'Fix the refund rounding' });
    expect(start.base()).toBe('trunk');
  });

  it('starts on a picked existing branch without a base and forgets it afterwards', async () => {
    vi.useFakeTimers();
    const { start, created } = setup();
    await settleProject();
    start.searchBranches('feat');
    await vi.advanceTimersByTimeAsync(200);
    await flush();
    expect(start.branchResults().map(branch => branch.name)).toEqual(['origin/feat/x']);
    start.chooseExisting(start.branchResults()[0]!);
    expect(start.branch()).toBe('origin/feat/x');
    vi.useRealTimers();
    expect(await start.start('task', 'Continue the migration')).toBe(true);
    expect(created[0]).toMatchObject({ mode: 'existing', branch: 'refs/remotes/origin/feat/x' });
    expect(created[0]).not.toHaveProperty('base');
    expect(start.existing()).toBeNull();
  });

  it('refuses a branch already held by another task', async () => {
    const { start } = setup();
    await settleProject();
    start.chooseExisting({ name: 'feat/held', task: 'Other task' });
    expect(start.existing()).toBeNull();
  });

  it('loads the chosen project from All projects and drops the previous repo branch and late lookup', async () => {
    vi.useFakeTimers();
    const { start, created, workspaceBranches, workspaceProject } = setup();
    await settleProject();
    expect(workspaceProject).toHaveBeenCalledWith('scope', 1);
    start.chooseExisting({ name: 'feat/local', ref: 'refs/heads/feat/local' });
    let respond!: (result: BackendResult<readonly WorkspaceBranch[]>) => void;
    workspaceBranches.mockImplementationOnce(() => new Promise(resolve => { respond = resolve; }));
    start.searchBranches('old');
    await vi.advanceTimersByTimeAsync(200);
    start.chooseProject('2');
    await settleProject();
    respond(ok([{ name: 'stale', current: false, isDefault: true, defaultBase: 'refs/heads/stale', heldTaskName: null }]));
    await flush();
    expect(start.existing()).toBeNull();
    expect(start.branchResults()).toEqual([]);
    expect(start.base()).toBe('default branch');
    expect(await start.start('task', '移行')).toBe(true);
    expect(created[0]).toMatchObject({ mode: 'new', repoId: 3, projectId: 2 });
    expect(created[0]).not.toHaveProperty('branch');
    expect(created[0]).not.toHaveProperty('base');
  });
});
