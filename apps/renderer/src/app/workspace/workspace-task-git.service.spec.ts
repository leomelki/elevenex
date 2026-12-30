import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BackendResult, WorkspaceCommitPreview, WorkspaceGitSummary } from '@elevenex/shared';
import { BackendClientService, BACKEND_API } from '../backend/backend-client.service';
import { WorkspaceStore } from './workspace.store';
import { WorkspaceTaskGitService } from './workspace-task-git.service';

const summary: WorkspaceGitSummary = { taskId: 1, branch: 'work', upstream: null, ahead: 0, behind: 0, files: 2, additions: 5, deletions: 1, conflicted: false, changesRevision: 'a'.repeat(64) };
const usual = { taskId: 1, query: '', includeUnstaged: true, excluded: [], includedSecrets: [] };
const ok = <T>(value: T): BackendResult<T> => ({ ok: true, value });
const refused = (message: string): BackendResult<never> => ({ ok: false, error: { code: 'http', status: 409, message } });
const files = (revision: string): WorkspaceCommitPreview => ({ taskId: 1, revision, items: [], nextCursor: null, total: 2, matches: 2, unstaged: 2, running: [], selected: { files: 2, add: 5, del: 1, staged: 0, unstaged: 2 } });
async function settle(): Promise<void> { TestBed.tick(); for (let index = 0; index < 8; index++) await Promise.resolve(); }
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }

function setup() {
  const selection = signal<{ scopeId: string; taskId: number } | null>({ scopeId: 'scope', taskId: 1 });
  const task = signal({ state: 'ready' }), shownGit = signal<{ summary: WorkspaceGitSummary | null } | null>(null), offline = signal(false);
  const store = { taskSelection: selection, selectedTask: task, shownGit, offline, machine: signal({ name: 'Studio' }) };
  const api = {
    workspaceGit: vi.fn(async (): Promise<BackendResult<WorkspaceGitSummary>> => ok(summary)),
    workspaceGitAction: vi.fn(async (): Promise<BackendResult<WorkspaceGitSummary>> => ok(summary)),
    workspaceCommitPreview: vi.fn(async (): Promise<BackendResult<WorkspaceCommitPreview>> => ok(files('first'))),
  };
  TestBed.configureTestingModule({ providers: [WorkspaceTaskGitService, { provide: WorkspaceStore, useValue: store }, { provide: BACKEND_API, useValue: api },
    { provide: BackendClientService, useValue: { state: signal({ scope: { id: 'scope' } }) } }] });
  const git = TestBed.inject(WorkspaceTaskGitService);
  TestBed.tick();
  /** What the engine pushes. */
  const push = (patch: Partial<WorkspaceGitSummary> | null = {}) => shownGit.set({ summary: patch && { ...summary, ...patch } });
  return { git, api, selection, task, offline, push };
}
afterEach(() => TestBed.resetTestingModule());

describe('git state of the shown task', () => {
  it('shows what the engine pushes and never asks for it by itself', async () => {
    const { git, api, push, task } = setup();
    expect(git.loading()).toBe(true);
    push();
    expect([git.loading(), git.state(), git.error()]).toEqual([false, { files: 2, add: 5, del: 1, ahead: 0 }, null]);
    push(null);
    expect([git.summary(), git.error()]).toEqual([null, 'Git status could not be loaded.']);
    push();
    task.set({ state: 'failed' });
    expect([git.summary(), git.error(), git.loading()]).toEqual([null, null, false]);
    expect(await git.perform({ type: 'push' })).toBe(false);
    expect(api.workspaceGit).not.toHaveBeenCalled();
    expect(api.workspaceGitAction).not.toHaveBeenCalled();
  });

  it('asks again when a change overtakes the answer', async () => {
    const { git, api, push } = setup();
    push();
    const first = deferred<BackendResult<WorkspaceGitSummary>>();
    api.workspaceGit.mockReturnValueOnce(first.promise).mockResolvedValueOnce(ok({ ...summary, files: 4 }));
    const checked = git.refresh();
    expect(git.loading()).toBe(true);
    push({ files: 3 });
    first.resolve(ok({ ...summary, files: 1 }));
    await checked;
    expect(git.summary()?.files).toBe(4);
    api.workspaceGitAction.mockImplementationOnce(async () => { push({ files: 9 }); return ok({ ...summary, files: 0 }); });
    api.workspaceGit.mockResolvedValueOnce(ok({ ...summary, files: 1 }));
    expect(await git.perform({ type: 'commit', message: 'Save' })).toBe(true);
    await settle();
    expect(git.summary()?.files).toBe(1);
  });

  it('names what a commit is doing and runs one action at a time', async () => {
    const { git, api, push } = setup();
    push();
    const commit = deferred<BackendResult<WorkspaceGitSummary>>();
    api.workspaceGitAction.mockReturnValueOnce(commit.promise);
    const done = git.perform({ type: 'commit', message: '' });
    push({ commitPhase: 'writing' });
    expect(git.state()).toMatchObject({ busy: 'commit', busyLabel: 'Writing the message…' });
    push({ commitPhase: 'pushing' });
    expect(git.state()?.busy).toBe('push');
    expect(await git.perform({ type: 'push' })).toBe(false);
    commit.resolve(ok({ ...summary, files: 0, ahead: 1 }));
    expect(await done).toBe(true);
    expect(git.state()).toMatchObject({ files: 0, ahead: 1 });
    expect(git.state()?.busy).toBeUndefined();
    expect(api.workspaceGitAction).toHaveBeenCalledTimes(1);
  });

  it('keeps the refusal of a pull apart from other errors until somebody checks', async () => {
    const { git, api, push } = setup();
    push();
    api.workspaceGitAction.mockResolvedValueOnce(refused('The branches have diverged.'));
    expect(await git.perform({ type: 'sync' })).toBe(false);
    expect([git.pullError(), git.error()]).toEqual(['The branches have diverged.', null]);
    await git.refresh();
    expect(git.pullError()).toBeNull();
    api.workspaceGitAction.mockResolvedValueOnce(refused('A commit hook refused.'));
    await git.perform({ type: 'commit', message: 'Save' });
    expect([git.pullError(), git.error()]).toEqual([null, 'A commit hook refused.']);
    git.dismissError();
    expect(git.error()).toBeNull();
  });

  it('does not repeat an action whose outcome it does not know', async () => {
    const { git, api, push, offline } = setup();
    push();
    api.workspaceGitAction.mockResolvedValueOnce({ ok: false, error: { code: 'outcome-unknown', message: '' } });
    expect(await git.perform({ type: 'push' })).toBe(false);
    expect([git.uncertain(), await git.perform({ type: 'push' })]).toEqual([true, false]);
    await git.refresh();
    expect(git.uncertain()).toBe(false);
    api.workspaceGitAction.mockReturnValueOnce(new Promise(() => undefined));
    void git.perform({ type: 'push' });
    offline.set(true); TestBed.tick();
    expect([git.uncertain(), git.busy()]).toEqual([true, null]);
    expect(await git.perform({ type: 'push' })).toBe(false);
    expect(git.error()).toContain('Studio');
    expect(api.workspaceGitAction).toHaveBeenCalledTimes(2);
  });

  it('says nothing about a task that is not shown any more', async () => {
    const { git, api, push, selection } = setup();
    push();
    const action = deferred<BackendResult<WorkspaceGitSummary>>();
    api.workspaceGitAction.mockReturnValueOnce(action.promise);
    const old = git.perform({ type: 'rename-branch', branchName: 'old' });
    selection.set({ scopeId: 'scope', taskId: 2 }); TestBed.tick();
    selection.set({ scopeId: 'scope', taskId: 1 }); TestBed.tick();
    push();
    action.resolve(ok({ ...summary, branch: 'old' }));
    expect(await old).toBe(false);
    expect(git.summary()?.branch).toBe('work');
  });

  it('reads the files of a commit when they are wanted and keeps them while the checkout is the same', async () => {
    const { git, api, push } = setup();
    push();
    expect(api.workspaceCommitPreview).not.toHaveBeenCalled();
    expect((await git.readCommitPreview('scope', usual)).revision).toBe('first');
    push({ behind: 4 });
    expect((await git.readCommitPreview('scope', usual)).revision).toBe('first');
    expect(api.workspaceCommitPreview).toHaveBeenCalledTimes(1);
    await git.readCommitPreview('scope', { ...usual, query: 'app' });
    expect(git.commitPreview()?.revision).toBe('first');
    push({ changesRevision: 'b'.repeat(64) });
    api.workspaceCommitPreview.mockImplementationOnce(async () => { push({ changesRevision: 'c'.repeat(64) }); return ok(files('second')); });
    expect((await git.readCommitPreview('scope', usual)).revision).toBe('second');
    // The checkout moved while they were read.
    await git.readCommitPreview('scope', usual);
    expect(api.workspaceCommitPreview).toHaveBeenCalledTimes(4);
    api.workspaceCommitPreview.mockResolvedValueOnce(refused('The index is locked.'));
    await expect(git.readCommitPreview('scope', { ...usual, cursor: '100' })).rejects.toThrow('The index is locked.');
    await expect(git.readCommitPreview('scope', { ...usual, taskId: 2 })).rejects.toThrow('changed');
  });

  it('reads the files ahead when somebody is about to commit, once', async () => {
    const { git, api, push } = setup();
    git.prepareCommit(); push({ files: 0 }); git.prepareCommit();
    expect(api.workspaceCommitPreview).not.toHaveBeenCalled();
    push();
    const answer = deferred<BackendResult<WorkspaceCommitPreview>>();
    api.workspaceCommitPreview.mockReturnValueOnce(answer.promise);
    git.prepareCommit(); git.prepareCommit();
    const opened = git.readCommitPreview('scope', usual);
    answer.resolve(ok(files('first')));
    expect((await opened).revision).toBe('first');
    git.prepareCommit(); await settle();
    expect(api.workspaceCommitPreview).toHaveBeenCalledTimes(1);
    // One that fails is asked for again, and says nothing.
    push({ changesRevision: 'b'.repeat(64) });
    api.workspaceCommitPreview.mockResolvedValueOnce(refused('The index is locked.'));
    git.prepareCommit(); await settle();
    expect([git.error(), (await git.readCommitPreview('scope', usual)).revision]).toEqual([null, 'first']);
    expect(api.workspaceCommitPreview).toHaveBeenCalledTimes(3);
  });
});
