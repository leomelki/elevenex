import type { BackendApi } from '@elevenex/shared';
import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BackendResult, ElevenexBridge, WorkspaceCommitPreview, WorkspaceGitSummary } from '@elevenex/shared';
import { BackendClientService, BACKEND_API, ELEVENEX_BRIDGE } from '../backend/backend-client.service';
import { WindowVisibilityService } from '../shell/window-visibility.service';
import { WorkspaceStore } from './workspace.store';
import { WorkspaceTaskGitService } from './workspace-task-git.service';
import type { WorkspaceSelection } from './workspace.models';

const summary: WorkspaceGitSummary = { taskId: 1, branch: 'work', upstream: null, ahead: 0, behind: 0, files: 2, additions: 5, deletions: 1, conflicted: false, changesRevision: 'a'.repeat(64) };
const defaultQuery = { taskId: 1, query: '', includeUnstaged: true, excluded: [], includedSecrets: [] };
const ok = (value: WorkspaceGitSummary): BackendResult<WorkspaceGitSummary> => ({ ok: true, value });
const preview: WorkspaceCommitPreview = { taskId: 1, revision: 'revision', items: [{ path: 'app.ts', status: 'M', add: 5, del: 1, staged: false }], nextCursor: null, total: 2, matches: 2, unstaged: 2, selected: { files: 2, add: 5, del: 1, staged: 0, unstaged: 2 }, running: [], runningCount: 0 };
async function settle(): Promise<void> { for (let index = 0; index < 8; index++) await Promise.resolve(); }

function setup() {
  const selected = signal<WorkspaceSelection | null>({ scopeId: 'scope', taskId: 1, sessionId: 2 });
  const task = signal({ state: 'ready', archivedAt: null });
  const nativeHidden = signal(false);
  const store = { taskSelection: selected, offline: signal(false), selected, selectedTask: task, selectedTaskHasActivity: signal(false), commitPanelAvailable: signal(true), reconcileTaskBranch: vi.fn() };
  const bridge = { workspaceGit: vi.fn(async () => ok(summary)), workspaceGitAction: vi.fn(async () => ok(summary)), workspaceCommitPreview: vi.fn(async (): Promise<BackendResult<WorkspaceCommitPreview>> => ({ ok: true, value: preview })) } satisfies Pick<ElevenexBridge & BackendApi, 'workspaceGit' | 'workspaceGitAction' | 'workspaceCommitPreview'>;
  TestBed.configureTestingModule({ providers: [WorkspaceTaskGitService, { provide: WorkspaceStore, useValue: store }, { provide: BACKEND_API, useExisting: ELEVENEX_BRIDGE }, { provide: ELEVENEX_BRIDGE, useValue: bridge }, { provide: WindowVisibilityService, useValue: { nativeHidden } }, { provide: BackendClientService, useValue: { state: signal({ revision: 1, scope: { id: 'scope', environment: { kind: 'local' } } }) } }] });
  const git = TestBed.inject(WorkspaceTaskGitService); TestBed.tick();
  return { git, bridge, store, selected, task, nativeHidden };
}
afterEach(() => { TestBed.resetTestingModule(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe('WorkspaceTaskGitService', () => {
  it('stops Git reads and writes while the workspace needs recovery, then resumes after preparation', async () => {
    const { git, bridge, task } = setup(); await settle();
    expect(git.summary()).toEqual(summary);
    task.set({ state: 'failed', archivedAt: null }); TestBed.tick(); await settle();
    const reads = bridge.workspaceGit.mock.calls.length;
    expect(git.summary()).toBeNull(); expect(git.state()).toBeUndefined();
    await git.refresh(); expect(await git.perform({ type: 'push' })).toBe(false);
    expect(bridge.workspaceGit).toHaveBeenCalledTimes(reads);
    expect(bridge.workspaceGitAction).not.toHaveBeenCalled();
    task.set({ state: 'ready', archivedAt: null }); TestBed.tick(); await settle();
    expect(git.summary()).toEqual(summary);
  });

  it('keeps background status checks quiet and coalesced through failure and recovery', async () => {
    vi.useFakeTimers(); vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const { git, bridge } = setup(); await settle();
    let complete!: (value: BackendResult<WorkspaceGitSummary>) => void;
    bridge.workspaceGit.mockReturnValueOnce(new Promise(resolve => { complete = resolve; }));
    await vi.advanceTimersByTimeAsync(5000);
    expect(git.loading()).toBe(false); expect(git.summary()).toEqual(summary);
    window.dispatchEvent(new Event('focus')); await settle();
    expect(bridge.workspaceGit).toHaveBeenCalledTimes(2);
    complete({ ok: false, error: { code: 'transport', message: 'Temporary failure' } }); await settle();
    expect(git.error()).toBeNull(); expect(git.summary()).toEqual(summary);
    bridge.workspaceGit.mockResolvedValueOnce(ok({ ...summary, files: 3 }));
    await vi.advanceTimersByTimeAsync(5000);
    expect(git.summary()?.files).toBe(3); expect(git.error()).toBeNull();
    bridge.workspaceGit.mockResolvedValueOnce({ ok: false, error: { code: 'transport', message: 'Explicit failure' } });
    await git.refresh(); expect(git.error()).toBe('Explicit failure');
  });

  it('preloads once and skips unchanged polls, including upstream-only updates', async () => {
    vi.useFakeTimers(); vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const { git, bridge } = setup(); await settle();
    expect(git.commitPreview()).toEqual(preview);
    expect(bridge.workspaceCommitPreview).toHaveBeenCalledExactlyOnceWith('scope', defaultQuery);
    bridge.workspaceGit.mockResolvedValueOnce(ok({ ...summary, behind: 20 }));
    await vi.advanceTimersByTimeAsync(5000);
    expect(bridge.workspaceCommitPreview).toHaveBeenCalledTimes(1);
    TestBed.resetTestingModule(); await vi.advanceTimersByTimeAsync(10000);
    expect(bridge.workspaceCommitPreview).toHaveBeenCalledTimes(1);
  });

  it('reloads after a local version change even when all counts are identical', async () => {
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const { git, bridge } = setup(); await settle();
    bridge.workspaceGit.mockResolvedValueOnce(ok({ ...summary, changesRevision: 'b'.repeat(64) }));
    await git.refresh(); await settle();
    expect(bridge.workspaceCommitPreview).toHaveBeenCalledTimes(2);
  });

  it('reuses recent default pages and shares expired revalidation with an opening panel', async () => {
    vi.useFakeTimers(); vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const { git, bridge } = setup(); await settle();
    expect(await git.readCommitPreview('scope', defaultQuery)).toEqual(preview);
    expect(bridge.workspaceCommitPreview).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5000);
    let resolve!: (value: BackendResult<WorkspaceCommitPreview>) => void;
    bridge.workspaceCommitPreview.mockReturnValueOnce(new Promise(yes => { resolve = yes; }));
    const first = git.readCommitPreview('scope', defaultQuery);
    const second = git.readCommitPreview('scope', defaultQuery);
    expect(bridge.workspaceCommitPreview).toHaveBeenCalledTimes(2);
    resolve({ ok: true, value: { ...preview, revision: 'fresh' } });
    expect((await first).revision).toBe('fresh'); expect((await second).revision).toBe('fresh');
    await git.readCommitPreview('scope', { ...defaultQuery, query: 'app' });
    await git.readCommitPreview('scope', { ...defaultQuery, excluded: ['app.ts'] });
    await git.readCommitPreview('scope', { ...defaultQuery, cursor: '100' });
    expect(bridge.workspaceCommitPreview).toHaveBeenCalledTimes(5);
    expect(git.commitPreview()?.revision).toBe('fresh');
  });

  it('retains bounded periodic refreshes for engines without a change token', async () => {
    vi.useFakeTimers(); vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const { bridge } = setup(); await settle();
    bridge.workspaceGit.mockResolvedValue(ok({ ...summary, changesRevision: undefined }));
    await vi.advanceTimersByTimeAsync(5000);
    expect(bridge.workspaceCommitPreview).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5000);
    expect(bridge.workspaceCommitPreview).toHaveBeenCalledTimes(3);
  });

  it('keeps a checked panel read usable during working edits without caching it over newer status', async () => {
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const { git, bridge } = setup(); await settle();
    let resolve!: (value: BackendResult<WorkspaceCommitPreview>) => void;
    bridge.workspaceCommitPreview.mockReturnValueOnce(new Promise(yes => { resolve = yes; }));
    bridge.workspaceGit.mockResolvedValueOnce(ok({ ...summary, changesRevision: 'b'.repeat(64) }));
    await git.refresh();
    const pending = git.readCommitPreview('scope', defaultQuery);
    bridge.workspaceGit.mockResolvedValueOnce(ok({ ...summary, changesRevision: 'c'.repeat(64) }));
    bridge.workspaceCommitPreview.mockResolvedValueOnce({ ok: true, value: { ...preview, revision: 'current' } });
    await git.refresh(); await settle();
    resolve({ ok: true, value: { ...preview, revision: 'old' } }); expect((await pending).revision).toBe('old');
    expect(git.commitPreview()?.revision).toBe('current');
  });

  it('skips preloading for hidden windows, clean tasks and unsupported engines', async () => {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    const { git, bridge, store } = setup(); await settle();
    expect(bridge.workspaceCommitPreview).not.toHaveBeenCalled();
    hidden.mockReturnValue(false); store.commitPanelAvailable.set(false);
    await git.refresh();
    expect(bridge.workspaceCommitPreview).not.toHaveBeenCalled();
    store.commitPanelAvailable.set(true); bridge.workspaceGit.mockResolvedValueOnce(ok({ ...summary, files: 0 }));
    await git.refresh();
    expect(bridge.workspaceCommitPreview).not.toHaveBeenCalled();
    expect(git.commitPreview()).toBeNull();
  });

  it('discards a pending preload across navigation away and back to the same task', async () => {
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const { git, bridge, selected } = setup(); await settle();
    let resolve!: (value: BackendResult<WorkspaceCommitPreview>) => void;
    bridge.workspaceCommitPreview.mockReturnValueOnce(new Promise(yes => { resolve = yes; }));
    bridge.workspaceGit.mockResolvedValueOnce(ok({ ...summary, changesRevision: 'b'.repeat(64) }));
    await git.refresh();
    selected.set(null); TestBed.tick();
    expect(git.commitPreview()).toBeNull();
    selected.set({ scopeId: 'scope', taskId: 1, sessionId: 2 }); TestBed.tick(); await settle();
    resolve({ ok: true, value: { ...preview, revision: 'old' } }); await settle();
    expect(git.commitPreview()?.revision).toBe('revision');
  });

  it('drops preloaded files during mutations and ignores a preload finishing after teardown', async () => {
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const { git, bridge } = setup(); await settle();
    const action = git.perform({ type: 'commit', message: 'Commit changes' });
    expect(git.commitPreview()).toBeNull();
    await action; await settle();
    expect(git.commitPreview()).toEqual(preview);
    let resolve!: (value: BackendResult<WorkspaceCommitPreview>) => void;
    bridge.workspaceCommitPreview.mockReturnValueOnce(new Promise(yes => { resolve = yes; }));
    bridge.workspaceGit.mockResolvedValueOnce(ok({ ...summary, changesRevision: 'b'.repeat(64) }));
    await git.refresh(); TestBed.resetTestingModule();
    resolve({ ok: true, value: { ...preview, revision: 'late' } }); await settle();
    expect(git.commitPreview()).toBeNull();
  });

  it('keeps preload errors silent so the panel can perform its own check', async () => {
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const { git, bridge } = setup(); await settle();
    bridge.workspaceCommitPreview.mockRejectedValueOnce(new Error('Unavailable'));
    bridge.workspaceGit.mockResolvedValueOnce(ok({ ...summary, changesRevision: 'b'.repeat(64) }));
    await git.refresh(); await settle();
    expect(git.commitPreview()).toEqual(preview); expect(git.error()).toBeNull();
    await expect(git.readCommitPreview('scope', defaultQuery)).resolves.toEqual(preview);
    expect(bridge.workspaceCommitPreview).toHaveBeenCalledTimes(3);
  });

  it('polls only the selected visible task and releases its timer on teardown', async () => {
    vi.useFakeTimers(); vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const { git, bridge } = setup(); await settle();
    expect(git.state()).toMatchObject({ files: 2, add: 5, del: 1 });
    await vi.advanceTimersByTimeAsync(5000); expect(bridge.workspaceGit).toHaveBeenCalledTimes(2);
    TestBed.resetTestingModule(); await vi.advanceTimersByTimeAsync(10000);
    expect(bridge.workspaceGit).toHaveBeenCalledTimes(2);
  });

  it('backs off quiet Git scans, observes incoming commits, and refreshes immediately on activity', async () => {
    vi.useFakeTimers(); vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const { git, bridge, store } = setup(); await settle();
    bridge.workspaceGit.mockResolvedValue(ok({ ...summary, behind: 10 }));
    await vi.advanceTimersByTimeAsync(5000);
    expect(git.summary()?.behind).toBe(10);
    expect(bridge.workspaceGit).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(bridge.workspaceGit).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(bridge.workspaceGit).toHaveBeenCalledTimes(3);
    const before = git.summary();
    store.selectedTaskHasActivity.set(true); TestBed.tick(); await settle();
    expect(bridge.workspaceGit).toHaveBeenCalledTimes(4);
    expect(git.summary()).toBe(before);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(bridge.workspaceGit).toHaveBeenCalledTimes(6);
  });

  it('pauses Git checks while the native window is minimized even if the document stays visible', async () => {
    vi.useFakeTimers(); vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const { bridge, nativeHidden } = setup(); await settle();
    nativeHidden.set(true); TestBed.tick();
    window.dispatchEvent(new Event('focus')); await vi.advanceTimersByTimeAsync(60_000);
    expect(bridge.workspaceGit).toHaveBeenCalledTimes(1);
    nativeHidden.set(false); TestBed.tick(); await settle();
    expect(bridge.workspaceGit).toHaveBeenCalledTimes(2);
  });

  it('pauses commit phase checks when minimized and resumes without overlapping a pending read', async () => {
    vi.useFakeTimers(); vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const { git, bridge, nativeHidden } = setup(); await settle();
    let finishCommit!: (value: BackendResult<WorkspaceGitSummary>) => void;
    bridge.workspaceGitAction.mockReturnValueOnce(new Promise(resolve => { finishCommit = resolve; }));
    const commit = git.perform({ type: 'commit', message: 'Save' });
    nativeHidden.set(true); TestBed.tick();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(bridge.workspaceGit).toHaveBeenCalledTimes(1);
    nativeHidden.set(false); TestBed.tick();
    let finishPhase!: (value: BackendResult<WorkspaceGitSummary>) => void;
    bridge.workspaceGit.mockReturnValueOnce(new Promise(resolve => { finishPhase = resolve; }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(bridge.workspaceGit).toHaveBeenCalledTimes(2);
    nativeHidden.set(true); TestBed.tick();
    nativeHidden.set(false); TestBed.tick();
    await vi.advanceTimersByTimeAsync(5000);
    expect(bridge.workspaceGit).toHaveBeenCalledTimes(2);
    finishPhase(ok({ ...summary, commitPhase: 'pushing' })); await settle();
    expect(git.state()?.busy).toBe('push');
    finishCommit(ok(summary)); expect(await commit).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(bridge.workspaceGit).toHaveBeenCalledTimes(2);
  });

  it('retains a pending commit and its checked files when switching sessions within the same task', async () => {
    const { git, bridge, selected } = setup(); await settle();
    let resolve!: (value: BackendResult<WorkspaceGitSummary>) => void;
    bridge.workspaceGitAction.mockReturnValueOnce(new Promise(yes => { resolve = yes; }));
    const pending = git.perform({ type: 'commit', message: 'Save changes' });
    selected.set({ scopeId: 'scope', taskId: 1, sessionId: 3 }); TestBed.tick(); await settle();
    expect(git.busy()).toBe('commit');
    expect(await git.perform({ type: 'commit', message: 'Duplicate' })).toBe(false);
    expect(bridge.workspaceGitAction).toHaveBeenCalledTimes(1);
    resolve(ok({ ...summary, files: 0, ahead: 1 }));
    expect(await pending).toBe(true);
    expect(git.summary()?.ahead).toBe(1);
  });

  it('keeps a rejected pull separate from commit errors and reconciles it on an explicit status check', async () => {
    const { git, bridge } = setup(); await settle();
    const failure = 'The branch cannot fast-forward.';
    let completePoll!: (result: BackendResult<WorkspaceGitSummary>) => void;
    bridge.workspaceGit.mockReturnValueOnce(new Promise(resolve => { completePoll = resolve; }));
    bridge.workspaceGitAction.mockResolvedValueOnce({ ok: false, error: { code: 'http', status: 409, message: failure } });
    expect(await git.perform({ type: 'sync' })).toBe(false);
    expect(git.pullError()).toBe(failure);
    expect(git.error()).toBeNull();
    expect(git.state()?.files).toBe(2);
    const diverged = { ...summary, upstream: 'team/branch', behind: 3, ahead: 2 };
    bridge.workspaceGit.mockResolvedValueOnce(ok(diverged));
    await git.refresh();
    expect(git.pullError()).toBeNull();
    completePoll(ok(summary)); await settle();
    expect(git.summary()).toEqual(diverged);
    expect(bridge.workspaceGitAction).toHaveBeenCalledExactlyOnceWith('scope', { taskId: 1, type: 'sync' });
  });

  it('rejects an old mutation after navigating away and returning to the same task', async () => {
    const { git, bridge, store, selected } = setup(); await settle();
    let resolve!: (value: BackendResult<WorkspaceGitSummary>) => void;
    bridge.workspaceGitAction.mockReturnValueOnce(new Promise(yes => { resolve = yes; }));
    const operation = git.perform({ type: 'rename-branch', branchName: 'old' });
    selected.set(null); TestBed.tick();
    selected.set({ scopeId: 'scope', taskId: 1, sessionId: 2 }); TestBed.tick(); await settle();
    resolve(ok({ ...summary, branch: 'old' }));
    expect(await operation).toBe(false);
    expect(git.summary()?.branch).toBe('work');
    expect(store.reconcileTaskBranch).not.toHaveBeenCalled();
  });
});
