import type { BackendResult, WorkspaceCommitPreview, WorkspaceCommitQuery, WorkspaceGitAction, WorkspaceGitSummary } from '@elevenex/shared';
import { describe, expect, it, vi } from 'vitest';
import { TaskWrites } from './code-session';
import { CommitSelection } from './commit-selection';
import { GitSession } from './git-session';

const target = { scopeId: 'original-lease', taskId: 11 };
const rev = 'a'.repeat(64);
const summary: WorkspaceGitSummary = { taskId: 11, branch: 'fix/one', upstream: 'origin/fix/one', ahead: 2, behind: 1,
  conflicted: false, files: 3, additions: 20, deletions: 1, changesRevision: rev };
const file = { path: 'a.ts', status: 'M', staged: true, add: 2, del: 1 };
const secret = { ...file, path: '.env', flag: 'secrets' as const };
const preview: WorkspaceCommitPreview = {
  taskId: 11, revision: 'c'.repeat(64), total: 3, matches: 3, unstaged: 1,
  items: [secret, file, { ...file, path: 'b.ts', staged: false }], nextCursor: null,
  selected: { files: 2, staged: 1, unstaged: 1, add: 20, del: 1 }, running: ['Test'],
};

function ok<T>(value: T): BackendResult<T> { return { ok: true, value }; }
function delayed<T>() {
  let finish!: (value: T) => void;
  const result = new Promise<T>(resolve => finish = resolve);
  return { finish, result };
}
function start() {
  const api = {
    workspaceGit: vi.fn(async (): Promise<BackendResult<WorkspaceGitSummary>> => ok(summary)),
    workspaceCommitPreview: vi.fn(async (scope: string, query: WorkspaceCommitQuery): Promise<BackendResult<WorkspaceCommitPreview>> => {
      expect(scope).toBe(target.scopeId);
      const items = preview.items.filter(item => (query.includeUnstaged || item.staged) && !query.excluded.includes(item.path) &&
        (!item.flag || query.includedSecrets.includes(item.path)));
      const staged = items.filter(item => item.staged).length;
      return ok({ ...preview, selected: { ...preview.selected, files: items.length, staged, unstaged: items.length - staged } });
    }),
    workspaceGitAction: vi.fn(async (scope: string, action: WorkspaceGitAction): Promise<BackendResult<WorkspaceGitSummary>> => {
      expect(scope).toBe(target.scopeId);
      expect(action.taskId).toBe(target.taskId);
      return ok({ ...summary, files: 0 });
    }),
  };
  const writes = new TaskWrites(), selected = { active: true, dirty: false };
  const session = () => new GitSession(api, target, writes, () => selected.active, () => selected.dirty);
  const git = session();
  const open = async () => {
    await git.refresh();
    git.begin('commit');
    writes.commitMessage.set('Fix it');
    await vi.waitFor(() => expect(git.canCommit()).toBe(true));
  };
  return { git, api, writes, selected, session, open };
}

describe('phone Git confirmations', () => {
  it('only submits after explicit confirmation and a fresh, matching preview; commits locally by default', async () => {
    const { api, git, writes, open } = start();
    await open();
    expect(git.selection.picked(secret)).toBe(false);
    git.selection.change(file);
    await vi.waitFor(() => expect(git.canCommit()).toBe(true));
    git.review();
    expect(git.plan()).toMatchObject({ type: 'commit', preview: { selected: { files: 1 } } });
    expect(api.workspaceGitAction).not.toHaveBeenCalled();
    await Promise.all([git.confirm(), git.confirm()]);
    expect(api.workspaceGitAction).toHaveBeenCalledExactlyOnceWith(target.scopeId, {
      type: 'commit', taskId: 11, message: 'Fix it', push: false, revision: preview.revision,
      selection: { includeUnstaged: true, excluded: ['a.ts'], includedSecrets: [] },
    });
    expect(api.workspaceGit).toHaveBeenCalledTimes(2);
    expect(api.workspaceCommitPreview).toHaveBeenCalledTimes(3);
    expect(writes.commitMessage()).toBe('');
    expect(git.step()).toBe('status');
  });

  it('clears opt-ins if the selected files move while choosing, and never submits the new files silently', async () => {
    const { api, git, open } = start();
    await open();
    api.workspaceCommitPreview.mockResolvedValueOnce(ok({ ...preview, revision: 'd'.repeat(64) }));
    git.selection.change(secret);
    await vi.waitFor(() => expect(git.selection.stale()).toBe(true));
    expect(git.selection.selection().includedSecrets).toEqual([]);
    git.review();
    await git.confirm();
    expect(api.workspaceGitAction).not.toHaveBeenCalled();
  });

  it('refuses a stale final preview, a different task or a new running session', async () => {
    for (const patch of [{ revision: 'e'.repeat(64) }, { taskId: 12 }, { running: ['Another writer'] }]) {
      const { api, git, open } = start();
      await open();
      git.review();
      api.workspaceCommitPreview.mockResolvedValueOnce(ok({ ...preview, ...patch }));
      await git.confirm();
      expect(api.workspaceGitAction).not.toHaveBeenCalled();
      expect(git.selection.stale()).toBe(true);
      expect(git.step()).toBe('commit');
    }
  });

  it('rejects changed upstream and leaves a cancelled preflight inert', async () => {
    for (const action of ['sync', 'push'] as const) {
      const { api, git } = start();
      await git.refresh();
      git.begin(action);
      if (action === 'push') git.acknowledged.set(true);
      api.workspaceGit.mockResolvedValueOnce(ok({ ...summary, upstream: 'other/branch' }));
      await git.confirm();
      expect(api.workspaceGitAction).not.toHaveBeenCalled();
      expect(git.plan()).toBeNull();
      git.begin(action);
      if (action === 'push') git.acknowledged.set(true);
      const first = delayed<BackendResult<WorkspaceGitSummary>>();
      api.workspaceGit.mockReturnValueOnce(first.result);
      const confirming = git.confirm();
      git.cancel();
      first.finish(ok(summary));
      await confirming;
      expect(api.workspaceGitAction).not.toHaveBeenCalled();
    }
  });

  it('resets deliberate acknowledgements for every new push or commit containing flagged files', async () => {
    const { api, git, open } = start();
    await open();
    git.selection.change(secret);
    await vi.waitFor(() => expect(git.canCommit()).toBe(true));
    git.review();
    await git.confirm();
    expect(api.workspaceGitAction).not.toHaveBeenCalled();
    expect(git.risk()).toContain('history');
    git.acknowledged.set(true);
    expect(git.canConfirm()).toBe(true);
    git.cancel();
    git.review();
    expect(git.canConfirm()).toBe(false);
    git.cancel();
    git.cancel();
    git.begin('push');
    expect(git.canConfirm()).toBe(false);
    git.acknowledged.set(true);
    expect(git.canConfirm()).toBe(true);
    git.cancel();
    git.begin('push');
    expect(git.canConfirm()).toBe(false);
    expect(api.workspaceGitAction).not.toHaveBeenCalled();
  });

  it('blocks Git after an unknown outcome across views until a fresh status and deliberate acknowledgement', async () => {
    const { api, git, writes, session } = start();
    await git.refresh();
    git.begin('sync');
    const interrupted = delayed<BackendResult<WorkspaceGitSummary>>();
    api.workspaceGitAction.mockReturnValueOnce(interrupted.result);
    const confirming = git.confirm();
    await vi.waitFor(() => expect(writes.pending()).toBe(true));
    git.stop();
    interrupted.finish({ ok: false, error: { code: 'stale-scope', message: 'Lease changed' } });
    await confirming;
    expect(writes.git()?.type).toBe('sync');
    const returned = session();
    await returned.refresh();
    returned.acknowledge();
    returned.begin('push');
    expect(returned.disabled()).toBe(true);
    expect(returned.plan()).toBeNull();
    await returned.refresh(true);
    expect(returned.disabled()).toBe(true);
    returned.acknowledge();
    expect(returned.disabled()).toBe(false);
    expect(api.workspaceGitAction).toHaveBeenCalledExactlyOnceWith(target.scopeId, { type: 'sync', taskId: 11 });
  });

  it('blocks branch changes with drafts and rechecks branch names and selection on rename', async () => {
    const { api, git, writes, selected } = start();
    await git.refresh();
    selected.dirty = true;
    git.begin('rename-branch');
    expect(git.step()).toBe('status');
    selected.dirty = false;
    git.begin('rename-branch');
    writes.branchName.set('bad..name');
    git.review();
    expect(git.plan()).toBeNull();
    writes.branchName.set('fix/two');
    git.review();
    selected.active = false;
    await git.confirm();
    expect(api.workspaceGitAction).not.toHaveBeenCalled();
    selected.active = true;
    await git.confirm();
    expect(api.workspaceGitAction).toHaveBeenCalledExactlyOnceWith(target.scopeId, { type: 'rename-branch', taskId: 11, branchName: 'fix/two' });
  });

  it('rejects inconsistent selected totals and a checkout event during final confirmation', async () => {
    const { api, git, open } = start();
    await open();
    api.workspaceCommitPreview.mockResolvedValueOnce(ok({ ...preview,
      selected: { ...preview.selected, files: 1, staged: 1, unstaged: 0 } }));
    git.selection.refresh();
    await vi.waitFor(() => expect(git.selection.error()).toContain('incomplete'));
    expect(git.canCommit()).toBe(false);
    git.selection.refresh();
    await vi.waitFor(() => expect(git.canCommit()).toBe(true));
    git.review();
    expect(git.plan()).toMatchObject({ files: ['a.ts', 'b.ts'] });
    const checking = delayed<BackendResult<WorkspaceGitSummary>>();
    api.workspaceGit.mockReturnValueOnce(checking.result);
    const confirming = git.confirm();
    git.update({ ...summary, changesRevision: '4'.repeat(64) });
    checking.finish(ok(summary));
    await confirming;
    expect(git.selection.stale()).toBe(true);
    expect(api.workspaceGitAction).not.toHaveBeenCalled();
  });

  it('keeps an incoming branch when the earlier status arrives late and treats Git timeouts as uncertain', async () => {
    const { api, git, writes } = start();
    const reading = delayed<BackendResult<WorkspaceGitSummary>>();
    api.workspaceGit.mockReturnValueOnce(reading.result);
    const refresh = git.refresh();
    git.update({ ...summary, branch: 'fix/next' });
    reading.finish(ok(summary));
    await refresh;
    expect(git.summary()?.branch).toBe('fix/next');
    git.update(summary);
    git.begin('rename-branch');
    writes.branchName.set('fix/better');
    git.review();
    api.workspaceGitAction.mockResolvedValueOnce({ ok: false, error: {
      code: 'http', status: 409, reason: 'git-timeout', message: 'Timed out' } });
    await git.confirm();
    expect(writes.git()?.type).toBe('rename-branch');
    expect(writes.pending()).toBe(false);
    expect(git.disabled()).toBe(true);
  });

  it('resumes unsubmitted choices on return and rechecks their original revision', async () => {
    const { git, session, open } = start();
    await open();
    git.selection.change(file);
    await vi.waitFor(() => expect(git.canCommit()).toBe(true));
    git.stop();
    const next = session();
    await next.refresh();
    await vi.waitFor(() => expect(next.canCommit()).toBe(true));
    expect(next.selection.selection().excluded).toEqual(['a.ts']);
    expect(next.writes.commitMessage()).toBe('Fix it');
    expect(next.plan()).toBeNull();
  });

  it('keeps only the active page and discards late previews and inconsistent cursors', async () => {
    const { api } = start();
    const draft = new CommitSelection(api, target), pending = delayed<BackendResult<WorkspaceCommitPreview>>();
    api.workspaceCommitPreview.mockReturnValueOnce(pending.result);
    draft.reset();
    api.workspaceCommitPreview.mockResolvedValueOnce(ok({ ...preview, items: [file], nextCursor: '1' }));
    draft.refresh();
    await vi.waitFor(() => expect(draft.ready()).toBe(true));
    pending.finish(ok({ ...preview, taskId: 19 }));
    await pending.result;
    expect(draft.preview()?.items).toEqual([file]);
    api.workspaceCommitPreview.mockResolvedValueOnce(ok({ ...preview, items: [secret], nextCursor: '1' }));
    draft.move(true);
    await vi.waitFor(() => expect(draft.error()).toBeTruthy());
    expect(draft.ready()).toBe(false);
    expect(draft.preview()?.items).toEqual([file]);
  });

  it('accepts a staged-only selection and excludes unfocused, unstaged paths', async () => {
    const { git, api, open } = start();
    await open();
    git.selection.scope(false);
    await vi.waitFor(() => expect(git.canCommit()).toBe(true));
    const other = preview.items[2]!;
    git.selection.change(other);
    git.selection.change({ ...file, path: 'injected' });
    expect(git.selection.picked(other)).toBe(false);
    expect(api.workspaceCommitPreview).toHaveBeenCalledTimes(2);
    git.review();
    await git.confirm();
    expect(api.workspaceGitAction).toHaveBeenCalledWith(target.scopeId, expect.objectContaining({
      selection: { includeUnstaged: false, excluded: [], includedSecrets: [] },
    }));
  });
});
