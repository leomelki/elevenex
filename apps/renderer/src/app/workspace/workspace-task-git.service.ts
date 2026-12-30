import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import type { BackendResult, WorkspaceCommitPreview, WorkspaceCommitQuery, WorkspaceGitAction, WorkspaceGitSummary } from '@elevenex/shared';
import { BackendClientService, BACKEND_API } from '../backend/backend-client.service';
import type { GitState } from '../tasks';
import { WorkspaceStore } from './workspace.store';

type GitCommand<Action = WorkspaceGitAction> = Action extends WorkspaceGitAction ? Omit<Action, 'taskId'> : never;

/** Git actions of the shown task. Its state comes with the workspace's changes. */
@Injectable()
export class WorkspaceTaskGitService {
  private readonly store = inject(WorkspaceStore);
  private readonly api = inject(BACKEND_API);
  private readonly backend = inject(BackendClientService);
  readonly busy = signal<WorkspaceGitAction['type'] | null>(null);
  readonly pullError = signal<string | null>(null);
  readonly uncertain = signal(false);
  private readonly checking = signal(false);
  /** Of the last action or check. Without one, a state that cannot be read is an error too. */
  private readonly failure = signal<string | null>(null);
  private readonly target = computed(() => {
    const selected = this.store.taskSelection();
    return selected && this.store.selectedTask()?.state === 'ready' ? selected : null;
  }, { equal: (a, b) => a?.scopeId === b?.scopeId && a?.taskId === b?.taskId });
  readonly summary = computed<WorkspaceGitSummary | null>(() => this.target() ? this.store.shownGit()?.summary ?? null : null);
  /** Nothing is known yet, or somebody asked. */
  readonly loading = computed(() => !!this.target() && !this.store.offline() && (this.checking() || !this.store.shownGit()));
  readonly error = computed(() => this.failure() ?? (this.target() && this.store.shownGit()?.summary === null ? 'Git status could not be loaded.' : null));
  readonly state = computed<GitState | undefined>(() => {
    const git = this.summary(), busy = this.busy();
    if (!git) return undefined;
    // The engine says when it goes on from writing a message to committing and pushing.
    const pushing = busy === 'push' || busy === 'commit' && git.commitPhase === 'pushing';
    return { files: git.files, add: git.additions, del: git.deletions, ahead: git.ahead,
      ...(pushing ? { busy: 'push' as const } : busy === 'commit' ? { busy: 'commit' as const, busyLabel: git.commitPhase === 'writing' ? 'Writing the message…' : undefined } : {}) };
  });
  private readonly kept = signal<WorkspaceCommitPreview | null>(null);
  private keptFor?: string;
  private reading?: { readonly revision: string | undefined; readonly files: Promise<WorkspaceCommitPreview> };
  /** The files to commit as they were read last, to begin with when the panel opens. */
  readonly commitPreview = this.kept.asReadonly();
  /** Counts tasks, so that nothing is said about the one before. */
  private epoch = 0;

  constructor() {
    effect(() => {
      this.target();
      untracked(() => {
        this.epoch++;
        this.busy.set(null); this.checking.set(false); this.uncertain.set(false);
        this.failure.set(null); this.pullError.set(null);
        this.kept.set(null); this.keptFor = undefined; this.reading = undefined;
      });
    });
    effect(() => {
      if (!this.store.offline()) return;
      untracked(() => {
        const action = this.busy();
        if (!action) return;
        this.epoch++;
        this.busy.set(null); this.uncertain.set(true);
        if (action === 'sync') this.pullError.set('The pull could not be confirmed. Check its status when the machine is back.');
        else this.failure.set('The git operation is unconfirmed. Check its status when the machine is back.');
      });
    });
  }

  dismissError(): void { this.failure.set(null); }
  /** Say why something was not even tried. */
  refuse(message: string): void { this.failure.set(message); }

  /** Ask again. After an unconfirmed action this is how a person finds out what became of it. */
  async refresh(): Promise<void> {
    const target = this.target(), epoch = this.epoch;
    if (!target || this.busy() || this.checking() || !this.current(epoch)) return;
    this.checking.set(true); this.failure.set(null);
    const result = await this.read(target, epoch);
    if (!this.current(epoch)) return;
    this.checking.set(false);
    if (result?.ok) {
      this.store.shownGit.set({ summary: result.value });
      this.pullError.set(null); this.uncertain.set(false);
      return;
    }
    const message = result?.error.message ?? 'Git status could not be loaded.';
    if (this.pullError()) this.pullError.set(`Could not check pull status. ${message}`);
    else this.failure.set(message);
  }

  async perform(input: GitCommand): Promise<boolean> {
    const target = this.target(), epoch = this.epoch;
    if (this.store.offline()) { this.refuse(`This git action needs ${this.store.machine()?.name ?? 'the machine'}. Nothing was sent. Try again once it’s back.`); return false; }
    if (!target || this.busy() || this.uncertain() || !this.current(epoch)) return false;
    const pulling = input.type === 'sync', failure = pulling ? this.pullError : this.failure;
    const before = this.store.shownGit();
    this.busy.set(input.type); this.failure.set(null); this.checking.set(false);
    if (pulling) this.pullError.set(null);
    const result = await this.api.workspaceGitAction(target.scopeId, { ...input, taskId: target.taskId }).catch(() => null);
    if (!this.current(epoch)) return false;
    this.busy.set(null);
    if (result?.ok) {
      const overtaken = this.store.shownGit() !== before;
      this.store.shownGit.set({ summary: result.value });
      if (overtaken) void this.read(target, epoch).then(now => { if (now?.ok && this.current(epoch)) this.store.shownGit.set({ summary: now.value }); });
      return true;
    }
    if (!result || ['outcome-unknown', 'transport', 'timeout'].includes(result.error.code)) {
      this.uncertain.set(true);
      failure.set(pulling ? 'The pull could not be confirmed. Refresh status before trying again.' : 'The git operation could not be confirmed. Refresh its status before trying again.');
    } else failure.set(result.error.message);
    return false;
  }

  /** Somebody is about to open the commit panel. */
  prepareCommit(): void {
    const target = this.target();
    if (!target || !this.summary()?.files || this.store.offline()) return;
    void this.readCommitPreview(target.scopeId, { taskId: target.taskId, query: '', includeUnstaged: true, excluded: [], includedSecrets: [] }).catch(() => undefined);
  }

  /** The files of a commit. The usual first page is kept until something in the checkout changes. */
  async readCommitPreview(scope: string, input: WorkspaceCommitQuery): Promise<WorkspaceCommitPreview> {
    const target = this.target();
    if (target?.scopeId !== scope || target.taskId !== input.taskId) throw new Error('The selected task changed.');
    if (!input.includeUnstaged || input.query || input.cursor || input.excluded.length || input.includedSecrets.length) return this.readFiles(scope, input);
    const revision = this.summary()?.changesRevision, kept = this.kept();
    if (kept && revision && this.keptFor === revision) return kept;
    if (revision && this.reading?.revision === revision) return this.reading.files;
    const files = this.readFiles(scope, input).then(files => {
      this.kept.set(files);
      // Something may have changed while it was read.
      this.keptFor = this.summary()?.changesRevision === revision ? revision : undefined;
      return files;
    });
    const reading = this.reading = { revision, files };
    try { return await files; } finally { if (this.reading === reading) this.reading = undefined; }
  }
  private async readFiles(scope: string, input: WorkspaceCommitQuery): Promise<WorkspaceCommitPreview> {
    const epoch = this.epoch, result = await this.api.workspaceCommitPreview(scope, input);
    if (!this.current(epoch)) throw new Error('The selected task changed.');
    if (!result.ok) throw new Error(result.error.message);
    return result.value;
  }

  /** The state now. If a change came in before the answer, nobody knows which is newer: ask again. */
  private async read(target: { readonly scopeId: string; readonly taskId: number }, epoch: number): Promise<BackendResult<WorkspaceGitSummary> | null> {
    for (;;) {
      const before = this.store.shownGit();
      const result = await this.api.workspaceGit(target.scopeId, target.taskId).catch(() => null);
      if (!result?.ok || !this.current(epoch) || this.store.shownGit() === before) return result;
    }
  }

  private current(epoch: number): boolean {
    return epoch === this.epoch && !!this.target() && this.backend.state().scope?.id === this.target()?.scopeId;
  }
}
