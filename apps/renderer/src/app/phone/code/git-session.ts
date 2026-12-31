import { computed, linkedSignal, signal } from '@angular/core';
import type {
  BackendApi, BackendResult, WorkspaceCommitPreview, WorkspaceCommitSelection, WorkspaceGitAction, WorkspaceGitSummary,
} from '@elevenex/shared';
import { validBranchName } from '../../tasks';
import type { PhoneTarget } from '../host/phone-engine';
import { uncertain, type TaskWrites } from './code-session';
import { CommitSelection, checkedPreview } from './commit-selection';

type GitApi = Pick<BackendApi, 'workspaceGit' | 'workspaceCommitPreview' | 'workspaceGitAction'>;
type Action = WorkspaceGitAction['type'];
type Plan = { readonly before: WorkspaceGitSummary } & (
  | { readonly type: 'commit'; readonly message: string; readonly selection: WorkspaceCommitSelection;
      readonly preview: WorkspaceCommitPreview; readonly files: readonly string[] }
  | { readonly type: 'rename-branch'; readonly branch: string }
  | { readonly type: 'sync' | 'push' }
);

const completed = {
  commit: 'Committed locally.', 'rename-branch': 'Renamed the local branch.', sync: 'Pull completed.', push: 'Push completed.',
};

function matches(before: WorkspaceGitSummary, now: WorkspaceGitSummary, type: Action): boolean {
  return before.taskId === now.taskId && before.branch === now.branch && !now.commitPhase && !now.conflicted &&
    before.changesRevision === now.changesRevision &&
    (type === 'commit' || type === 'rename-branch' ||
      (before.upstream === now.upstream && before.ahead === now.ahead && before.behind === now.behind));
}

function samePreview(before: WorkspaceCommitPreview, now: WorkspaceCommitPreview): boolean {
  return before.revision === now.revision && before.total === now.total &&
    before.selected.files === now.selected.files && before.selected.staged === now.selected.staged &&
    before.selected.add === now.selected.add && before.selected.del === now.selected.del &&
    before.runningCount === now.runningCount && JSON.stringify(before.running) === JSON.stringify(now.running);
}

function command(plan: Plan): WorkspaceGitAction {
  const taskId = plan.before.taskId;
  switch (plan.type) {
    case 'commit': return { taskId, type: 'commit', revision: plan.preview.revision, push: false,
      message: plan.message, selection: plan.selection };
    case 'rename-branch': return { taskId, type: 'rename-branch', branchName: plan.branch };
    default: return { taskId, type: plan.type };
  }
}

/** Phone tools can open without a selected desktop session. Always address the route's exact task. */
export class GitSession {
  readonly summary = signal<WorkspaceGitSummary | null>(null);
  readonly step = signal<'status' | 'commit' | 'rename' | 'confirm'>('status');
  readonly plan = signal<Plan | null>(null);
  readonly risk = computed(() => {
    const plan = this.plan();
    if (plan?.type === 'push') return 'Publish to the destination configured on the paired computer';
    if (plan?.type === 'commit' && plan.selection.includedSecrets.length) return 'Include these files in Git history';
    return '';
  });
  readonly acknowledged = linkedSignal({ source: this.plan, computation: () => false });
  readonly loading = signal(false);
  readonly checking = signal(false);
  readonly checked = signal(false);
  readonly error = signal('');
  readonly selection: CommitSelection;
  readonly disabled = computed(() => {
    const status = this.summary();
    return !status?.branch || status.conflicted || !!status.commitPhase || this.writes.blocked() || this.loading() || this.checking();
  });
  readonly validName = computed(() => {
    const name = this.writes.branchName();
    return name !== this.summary()?.branch && validBranchName(name);
  });
  readonly canCommit = computed(() => !this.disabled() && this.selection.ready() && !!this.writes.commitMessage().trim());
  readonly canConfirm = computed(() => !!this.plan() && !this.disabled() && (!this.risk() || this.acknowledged()));
  private generation = 0;
  private active = true;
  private incoming?: WorkspaceGitSummary;

  constructor(private readonly api: GitApi, private readonly target: PhoneTarget, readonly writes: TaskWrites,
    private readonly current: () => boolean, private readonly hasDrafts: () => boolean) {
    this.selection = new CommitSelection(api, target);
  }

  stop(): void {
    if (this.step() === 'commit' || this.plan()?.type === 'commit') {
      this.writes.commitDraft = this.selection.snapshot(this.summary()?.branch ?? '');
    }
    this.active = false;
    this.generation++;
    this.selection.stop();
    this.plan.set(null);
  }

  private live(generation: number): boolean {
    return this.active && generation === this.generation && this.current();
  }

  async refresh(recover = false): Promise<void> {
    if (!this.active || this.loading() || this.checking() || this.writes.pending() || !this.current() || this.step() !== 'status') return;
    const generation = ++this.generation;
    this.loading.set(true);
    this.error.set('');
    this.checked.set(false);
    this.incoming = undefined;
    const result = await this.status();
    if (!this.live(generation)) return;
    this.loading.set(false);
    if (!result.ok) {
      this.summary.set(null);
      this.error.set(result.error.message);
      return;
    }
    const current = this.incoming ?? result.value;
    this.summary.set(current);
    this.checked.set(recover && !!this.writes.git() && !current.commitPhase);
    const draft = this.writes.commitDraft;
    if (draft && !this.disabled() && !recover && draft.branch === current.branch) {
      this.writes.commitDraft = undefined;
      this.step.set('commit');
      this.selection.resume(draft);
    }
  }

  private async status(): Promise<BackendResult<WorkspaceGitSummary>> {
    try {
      const result = await this.api.workspaceGit(this.target.scopeId, this.target.taskId);
      if (!result.ok || result.value.taskId === this.target.taskId) return result;
    } catch { /* Treat an unreadable status as a failed preflight. */ }
    return { ok: false, error: { code: 'unavailable', message: 'Couldn’t check Git status. Refresh this task.' } };
  }

  acknowledge(): void {
    if (!this.checked() || !this.current() || !this.active || !this.summary() || this.summary()?.commitPhase) return;
    this.writes.git.set(null);
    this.checked.set(false);
    this.writes.message.set('Status checked. No action was repeated.');
  }

  /** An incoming checkout can invalidate a pending confirmation, even while the preflight is awaiting a reply. */
  update(status: WorkspaceGitSummary): void {
    if (!this.active || !this.current() || status.taskId !== this.target.taskId || this.writes.pending()) return;
    if (this.loading()) { this.incoming = status; return; }
    const before = this.summary(), plan = this.plan();
    this.summary.set(status);
    if (before && (plan && !matches(plan.before, status, plan.type) ||
        this.step() === 'commit' && !matches(before, status, 'commit'))) this.changed();
  }

  begin(type: Action): void {
    const before = this.summary();
    if (!before || this.disabled() || !this.active || !this.current() || this.step() !== 'status') return;
    this.writes.message.set('');
    this.error.set('');
    if (type === 'commit') {
      if (!before.files) return;
      this.step.set('commit');
      this.selection.reset();
    } else if (type === 'rename-branch') {
      if (this.hasDrafts()) return;
      if (!this.writes.branchName()) this.writes.branchName.set(before.branch);
      this.step.set('rename');
    } else {
      if (type === 'sync' && (!before.upstream || this.hasDrafts())) return;
      this.plan.set({ before, type });
      this.step.set('confirm');
    }
  }

  review(): void {
    const before = this.summary(), preview = this.selection.preview();
    if (!before || this.disabled() || !this.active || !this.current()) return;
    if (this.step() === 'commit' && this.canCommit() && preview && preview.taskId === before.taskId) {
      const files = preview.items.filter(file => this.selection.picked(file)).slice(0, 5).map(file => file.path);
      this.plan.set({ before, type: 'commit', message: this.writes.commitMessage().trim(), selection: this.selection.selection(), preview, files });
    } else if (this.step() === 'rename' && this.validName() && !this.hasDrafts()) {
      this.plan.set({ before, type: 'rename-branch', branch: this.writes.branchName() });
    } else return;
    this.step.set('confirm');
    this.error.set('');
  }

  cancel(): void {
    if (this.writes.pending()) return;
    const plan = this.plan();
    this.generation++;
    this.plan.set(null);
    this.checking.set(false);
    this.error.set('');
    this.step.set(plan?.type === 'commit' ? 'commit' : plan?.type === 'rename-branch' ? 'rename' : 'status');
    if (this.step() === 'status') this.selection.stop();
  }

  private changed(): void {
    this.generation++;
    this.checking.set(false);
    const commit = this.plan()?.type === 'commit' || this.step() === 'commit';
    this.plan.set(null);
    if (commit) this.selection.invalidate();
    else this.error.set('Git status changed. Review the current branch before continuing.');
    this.step.set(commit ? 'commit' : 'status');
  }

  async confirm(): Promise<void> {
    const plan = this.plan();
    if (!plan || this.step() !== 'confirm' || !this.canConfirm() || !this.active || !this.current()) return;
    const generation = ++this.generation;
    this.checking.set(true);
    this.error.set('');
    const status = await this.status();
    if (!this.live(generation)) return;
    if (!status.ok) {
      this.checking.set(false);
      this.error.set(status.error.message);
      return;
    }
    this.summary.set(status.value);
    if (!matches(plan.before, status.value, plan.type)) { this.changed(); return; }
    if (plan.type === 'commit') {
      const query = { taskId: this.target.taskId, ...plan.selection };
      let preview: BackendResult<WorkspaceCommitPreview> | undefined;
      try { preview = await this.api.workspaceCommitPreview(this.target.scopeId, query); }
      catch { /* Treat even a synchronous bridge failure as a failed check. */ }
      if (!this.live(generation)) return;
      if (!preview?.ok || !checkedPreview(preview.value, query) || !samePreview(plan.preview, preview.value)) {
        this.changed();
        return;
      }
    }
    this.checking.set(false);
    if (!this.canConfirm() || this.plan() !== plan || !this.current() ||
        (plan.type === 'sync' || plan.type === 'rename-branch') && this.hasDrafts()) {
      this.changed();
      return;
    }
    this.writes.pending.set(true);
    const action = command(plan);
    let result: BackendResult<WorkspaceGitSummary> | undefined;
    try { result = await this.api.workspaceGitAction(this.target.scopeId, action); }
    catch { /* Without a definitive reply the user must check the result. */ }
    finally { this.writes.pending.set(false); }
    // Keep an unconfirmed action attached to this task across tool changes and a new lease.
    if (!result || !result.ok && uncertain(result.error) || result.ok && result.value.taskId !== this.target.taskId) {
      if (plan.type === 'commit') this.writes.commitDraft = undefined;
      this.writes.git.set({ type: plan.type, branch: plan.before.branch, changesRevision: plan.before.changesRevision });
    } else if (result.ok) {
      if (plan.type === 'commit') { this.writes.commitMessage.set(''); this.writes.commitDraft = undefined; }
      if (plan.type === 'rename-branch') this.writes.branchName.set('');
      this.writes.message.set(completed[plan.type]);
    }
    if (!this.live(generation)) return;
    this.plan.set(null);
    this.step.set('status');
    if (result?.ok && result.value.taskId === this.target.taskId) this.summary.set(result.value);
    else if (result && !result.ok && !this.writes.git()) {
      this.error.set(result.error.message);
      if (plan.type === 'commit') {
        this.step.set('commit');
        if (result.error.status === 409) this.selection.invalidate();
      }
    }
  }
}
