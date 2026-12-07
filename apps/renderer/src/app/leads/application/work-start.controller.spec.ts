import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BackendResult, ElevenexBridge, LeadInput, LeadResult, WorkspaceBranch } from '@elevenex/shared';
import { BackendClientService, ELEVENEX_BRIDGE } from '../../backend/backend-client.service';
import { WorkspaceStore } from '../../workspace/workspace.store';
import { LeadsStore } from './leads.store';
import { WorkStartController } from './work-start.controller';

const ok = <T>(value: T): BackendResult<T> => ({ ok: true, value });
async function flush(): Promise<void> { for (let index = 0; index < 20; index++) await Promise.resolve(); }

function setup() {
  const created: LeadInput<'tasksCreateWithSession'>[] = [];
  const branches: WorkspaceBranch[] = [{ name: 'feat/x', current: false, isDefault: false, defaultBase: 'refs/remotes/origin/main', heldTaskName: null }];
  const bridge: Partial<ElevenexBridge> = {
    tasksCreateWithSession: vi.fn(async (_scope: string, input: LeadInput<'tasksCreateWithSession'>): Promise<BackendResult<LeadResult<'tasksCreateWithSession'>>> => {
      created.push(input); return ok({ taskId: 9, sessionId: null });
    }),
    workspaceBranches: vi.fn(async () => ok(branches)),
  };
  const workspace = {
    activeProject: signal('1'), projects: signal([{ id: '1', name: 'Web' }]), repositories: signal([{ id: 2, projectId: 1, name: 'web', path: '/web', defaultBase: 'main' }]),
    draftTaskRepository: signal<string | undefined>(undefined), taskRepositories: signal([{ id: '2', name: 'web', path: '/web', base: 'refs/remotes/origin/main' }]),
    openSession: vi.fn(async () => null), loadTasks: vi.fn(async () => undefined),
  };
  const leads = { scopeId: signal<string | null>('scope'), closeMain: vi.fn(), create: vi.fn(), creating: signal(null) };
  TestBed.configureTestingModule({ providers: [WorkStartController,
    { provide: ELEVENEX_BRIDGE, useValue: bridge }, { provide: WorkspaceStore, useValue: workspace }, { provide: LeadsStore, useValue: leads },
    { provide: BackendClientService, useValue: { state: signal({ revision: 1, scope: { id: 'scope', environment: { kind: 'local' } } }) } }] });
  return { start: TestBed.inject(WorkStartController), created };
}

afterEach(() => { TestBed.resetTestingModule(); vi.useRealTimers(); });

describe('WorkStartController', () => {
  it('starts a new branch from the repository base ref', async () => {
    const { start, created } = setup();
    expect(await start.start('task', 'Fix the refund rounding')).toBe(true);
    expect(created[0]).toMatchObject({ mode: 'new', branch: start.branch() === '' ? expect.anything() : expect.any(String), base: 'refs/remotes/origin/main', prompt: 'Fix the refund rounding' });
    expect(start.base()).toBe('main');
  });

  it('starts on a picked existing branch without a base and forgets it afterwards', async () => {
    vi.useFakeTimers();
    const { start, created } = setup();
    start.searchBranches('feat');
    await vi.advanceTimersByTimeAsync(200);
    await flush();
    expect(start.branchResults().map(branch => branch.name)).toEqual(['feat/x']);
    start.chooseExisting(start.branchResults()[0]!);
    expect(start.branch()).toBe('feat/x');
    vi.useRealTimers();
    expect(await start.start('task', 'Continue the migration')).toBe(true);
    expect(created[0]).toMatchObject({ mode: 'existing', branch: 'feat/x' });
    expect(created[0]).not.toHaveProperty('base');
    expect(start.existing()).toBeNull();
  });

  it('refuses a branch already held by another task', () => {
    const { start } = setup();
    start.chooseExisting({ name: 'feat/held', task: 'Other task' });
    expect(start.existing()).toBeNull();
  });
});
