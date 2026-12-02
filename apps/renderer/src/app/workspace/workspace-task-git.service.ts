import { DestroyRef, Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { DOCUMENT } from '@angular/common';
import type { WorkspaceCommitPreview, WorkspaceCommitQuery, WorkspaceGitAction, WorkspaceGitSummary } from '@elevenex/shared';
import { BackendClientService, ELEVENEX_BRIDGE } from '../backend/backend-client.service';
import { WindowVisibilityService } from '../shell/window-visibility.service';
import type { GitState } from '../tasks';
import { WorkspaceStore } from './workspace.store';

type GitCommand<Action = WorkspaceGitAction> = Action extends WorkspaceGitAction ? Omit<Action, 'taskId'> : never;
const activePollMs = 5000;
const idlePollMs = 20_000;

function sameLocalStatus(previous: WorkspaceGitSummary | null, next: WorkspaceGitSummary): boolean {
  return !!previous && previous.taskId === next.taskId && previous.branch === next.branch &&
    previous.changesRevision === next.changesRevision && previous.ahead === next.ahead &&
    previous.files === next.files && previous.additions === next.additions &&
    previous.deletions === next.deletions && previous.conflicted === next.conflicted;
}

/** Selected-task git state has its own request lifetime, independent of sidebar pages. */
@Injectable()
export class WorkspaceTaskGitService {
  private readonly store = inject(WorkspaceStore);
  private readonly bridge = inject(ELEVENEX_BRIDGE);
  private readonly backend = inject(BackendClientService);
  private readonly document = inject(DOCUMENT);
  private readonly visibility = inject(WindowVisibilityService);
  readonly summary = signal<WorkspaceGitSummary | null>(null);
  readonly commitPreview = signal<WorkspaceCommitPreview | null>(null);
  readonly loading = signal(false);
  readonly busy = signal<WorkspaceGitAction['type'] | null>(null);
  readonly error = signal<string | null>(null);
  readonly pullError = signal<string | null>(null);
  readonly uncertain = signal(false);
  private readonly phase = signal<'writing' | 'committing' | 'pushing' | null>(null);
  private phaseTimer?: ReturnType<typeof setTimeout>;
  private schedulePhase?: () => void;
  readonly state = computed<GitState | undefined>(() => {
    const git = this.key() ? this.summary() : null;
    return git ? { files: git.files, add: git.additions, del: git.deletions, ahead: git.ahead, ...(this.busy() === 'commit' ? { busy: this.phase() === 'pushing' ? 'push' as const : 'commit' as const, busyLabel: this.phase() === 'writing' ? 'Writing the message…' : undefined } : this.busy() === 'push' ? { busy: 'push' as const } : {}) } : undefined;
  });
  private readonly key = computed(() => { const selected = this.store.taskSelection(), task = this.store.selectedTask(); return selected && task?.state === 'ready' && !task.archivedAt ? `${selected.scopeId}/${selected.taskId}` : ''; });
  private revision = 0;
  private disposed = false;
  private selectionEpoch = 0;
  private pollTimer?: ReturnType<typeof setTimeout>;
  private pollDelay = activePollMs;
  private reading = false;
  private previewGeneration = 0;
  private previewRevision?: string;
  private previewCheckedAt = 0;
  private previewRequest?: Promise<WorkspaceCommitPreview>;

  constructor() {
    effect(() => {
      const key = this.key();
      untracked(() => {
        this.selectionEpoch++;
        this.revision++;
        clearTimeout(this.pollTimer);
        this.pollDelay = activePollMs;
        this.stopPhaseWatch();
        this.phase.set(null);
        this.summary.set(null);
        this.clearCommitPreview();
        this.reading = false;
        this.loading.set(false);
        this.busy.set(null);
        this.error.set(null);
        this.pullError.set(null);
        this.uncertain.set(false);
        if (key && !this.hidden()) void this.refresh();
      });
    });
    effect(() => {
      const selected = this.store.taskSelection(), scope = this.backend.state().scope?.id;
      if (selected && selected.scopeId !== scope) untracked(() => {
        this.revision++; this.previewGeneration++; this.reading = false; this.loading.set(false);
        clearTimeout(this.pollTimer); this.stopPhaseWatch();
        const action = this.busy();
        if (action) {
          this.selectionEpoch++;
          this.uncertain.set(true);
          if (action === 'sync') this.pullError.set('The pull could not be confirmed. Check its status when the machine is back.');
          else this.error.set('The git operation is unconfirmed. Check its status when the machine is back.');
        }
        this.busy.set(null); this.phase.set(null);
      });
    });
    effect(() => {
      if (this.store.selectedTaskHasActivity()) untracked(() => {
        this.pollDelay = activePollMs;
        if (!this.hidden()) void this.refresh(true, true);
      });
    });
    const refreshVisible = () => {
      clearTimeout(this.pollTimer);
      this.pollDelay = activePollMs;
      this.schedulePhase?.();
      if (!this.hidden()) void this.refresh(!!this.summary(), true);
    };
    let wasNativelyHidden = false;
    effect(() => {
      const hidden = this.visibility.nativeHidden();
      if (hidden === wasNativelyHidden) return;
      wasNativelyHidden = hidden;
      untracked(refreshVisible);
    });
    this.document.addEventListener('visibilitychange', refreshVisible);
    this.document.defaultView?.addEventListener('focus', refreshVisible);
    inject(DestroyRef).onDestroy(() => { this.disposed = true; this.revision++; this.clearCommitPreview(); clearTimeout(this.pollTimer); this.stopPhaseWatch(); this.document.removeEventListener('visibilitychange', refreshVisible); this.document.defaultView?.removeEventListener('focus', refreshVisible); });
  }

  async refresh(background = false, immediate = false): Promise<void> {
    const selected = this.store.taskSelection();
    if (!selected || !this.key() || this.busy() || !this.current(selected.scopeId, selected.taskId)) return;
    // An explicit pull status check can supersede a quiet poll. Only the latest read can publish.
    if (this.reading && (background || this.loading() || !this.pullError())) return;
    clearTimeout(this.pollTimer);
    if (!background || immediate) this.pollDelay = activePollMs;
    const revision = ++this.revision;
    this.reading = true;
    if (!background) { this.loading.set(true); this.error.set(null); }
    try {
      const result = await this.bridge.workspaceGit(selected.scopeId, selected.taskId);
      if (!this.current(selected.scopeId, selected.taskId) || revision !== this.revision) return;
      if (result.ok) {
        // Incoming upstream commits should update the header without keeping
        // filesystem scans at the active cadence in an otherwise quiet task.
        const quiet = background && !immediate && result.value.changesRevision &&
          sameLocalStatus(this.summary(), result.value) && !this.store.selectedTaskHasActivity();
        this.pollDelay = quiet ? Math.min(this.pollDelay * 2, idlePollMs) : activePollMs;
        this.acceptSummary(result.value);
        if (!background) this.pullError.set(null);
        if (!this.pullError()) this.uncertain.set(false);
        void this.preloadCommitPreview(selected.scopeId, selected.taskId);
      }
      else {
        this.pollDelay = activePollMs;
        if (!background) this.statusReadFailed(result.error.message);
      }
    } catch {
      if (this.current(selected.scopeId, selected.taskId) && revision === this.revision) {
        this.pollDelay = activePollMs;
        if (!background) this.statusReadFailed('Git status could not be loaded.');
      }
    }
    finally { if (revision === this.revision) { this.reading = false; this.loading.set(false); this.schedule(); } }
  }

  private statusReadFailed(message: string): void {
    if (this.pullError()) this.pullError.set(`Could not check pull status. ${message}`);
    else this.error.set(message);
  }

  async perform(input: GitCommand): Promise<boolean> {
    const selected = this.store.taskSelection();
    if (this.store.offline()) { this.error.set(`This git action needs ${this.store.machine()?.name ?? 'the machine'}. Nothing was sent. Try again once it’s back.`); return false; }
    if (!selected || this.busy() || this.uncertain() || !this.current(selected.scopeId, selected.taskId)) return false;
    const epoch = this.selectionEpoch;
    const failure = input.type === 'sync' ? this.pullError : this.error;
    this.revision++; this.reading = false; this.loading.set(false);
    this.clearCommitPreview();
    clearTimeout(this.pollTimer);
    this.pollDelay = activePollMs;
    this.busy.set(input.type); this.error.set(null);
    if (input.type === 'sync') this.pullError.set(null);
    if (input.type === 'commit') { this.phase.set(input.message ? 'committing' : 'writing'); this.watchPhase(selected.scopeId, selected.taskId, epoch); }
    try {
      const result = await this.bridge.workspaceGitAction(selected.scopeId, { ...input, taskId: selected.taskId });
      if (!this.current(selected.scopeId, selected.taskId) || epoch !== this.selectionEpoch) return false;
      if (result.ok) { this.acceptSummary(result.value); this.store.reconcileTaskBranch(selected.scopeId, selected.taskId, result.value.branch); void this.preloadCommitPreview(selected.scopeId, selected.taskId); return true; }
      failure.set(result.error.message);
      if (result.error.code === 'outcome-unknown' || result.error.code === 'transport' || result.error.code === 'timeout') this.uncertain.set(true);
    } catch { if (this.current(selected.scopeId, selected.taskId) && epoch === this.selectionEpoch) { this.uncertain.set(true); failure.set(input.type === 'sync' ? 'The pull could not be confirmed. Refresh status before trying again.' : 'The git operation could not be confirmed. Refresh its status before trying again.'); } }
    finally { if (this.current(selected.scopeId, selected.taskId) && epoch === this.selectionEpoch) { this.stopPhaseWatch(); this.phase.set(null); this.busy.set(null); if (failure() && !this.uncertain() && !this.hidden()) void this.refresh(true); else this.schedule(); } }
    return false;
  }

  /** The default page has one task-owned cache and pending read; searches/pages bypass it. */
  async readCommitPreview(scope: string, input: WorkspaceCommitQuery): Promise<WorkspaceCommitPreview> {
    if (!this.current(scope, input.taskId)) throw new Error('The selected task changed.');
    const defaults = input.includeUnstaged && !input.query && !input.cursor && !input.excluded.length && !input.includedSecrets.length;
    const revision = this.summary()?.changesRevision;
    const cached = this.commitPreview();
    if (defaults && cached && this.previewRevision === revision && Date.now() - this.previewCheckedAt < 5000) return cached;
    if (defaults && this.previewRequest) return this.previewRequest;
    const generation = this.previewGeneration;
    const read = async () => {
      const result = await this.bridge.workspaceCommitPreview(scope, input);
      if (!this.current(scope, input.taskId) || generation !== this.previewGeneration) throw new Error('The task changes moved on. Refresh the files.');
      if (!result.ok) throw new Error(result.error.message);
      if (defaults && this.summary()?.changesRevision === revision) {
        this.commitPreview.set(result.value); this.previewRevision = revision; this.previewCheckedAt = Date.now();
      }
      return result.value;
    };
    const pending = read();
    if (!defaults) return pending;
    this.previewRequest = pending;
    try { return await pending; }
    finally { if (this.previewRequest === pending) this.previewRequest = undefined; }
  }

  private acceptSummary(summary: WorkspaceGitSummary): void {
    // A panel read has its own validated revision. Background working edits only
    // invalidate the cache; task changes and mutations invalidate its lifetime.
    const previous = this.summary();
    if (summary.changesRevision !== previous?.changesRevision) {
      this.previewRequest = undefined; this.previewRevision = undefined; this.previewCheckedAt = 0;
    }
    if (sameLocalStatus(previous, summary) && previous?.upstream === summary.upstream &&
      previous.behind === summary.behind && previous.commitPhase === summary.commitPhase) return;
    this.summary.set(summary);
  }

  private clearCommitPreview(): void {
    this.previewGeneration++; this.previewRequest = undefined; this.previewRevision = undefined;
    this.previewCheckedAt = 0; this.commitPreview.set(null);
  }

  private async preloadCommitPreview(scope: string, taskId: number): Promise<void> {
    if (!this.summary()?.files || !this.store.commitPanelAvailable()) { this.clearCommitPreview(); return; }
    if (this.hidden()) return;
    const revision = this.summary()?.changesRevision;
    // Old engines omit the token and retain bounded polling. New engines skip unchanged pages.
    if (revision && this.commitPreview() && this.previewRevision === revision) return;
    try {
      await this.readCommitPreview(scope, { taskId, query: '', includeUnstaged: true, excluded: [], includedSecrets: [] });
    } catch {
      // Keep the previous page for display; expired/invalidated data never bypasses a fresh check.
    }
  }

  private watchPhase(scope: string, taskId: number, epoch: number): void {
    let reading = false;
    const current = () => this.schedulePhase === schedule && this.current(scope, taskId) && epoch === this.selectionEpoch;
    const read = async () => {
      if (!current() || this.hidden()) return;
      reading = true;
      try {
        const result = await this.bridge.workspaceGit(scope, taskId);
        if (current() && result.ok && result.value.commitPhase) this.phase.set(result.value.commitPhase);
      } catch {
        // A transient phase read does not change the outcome of the pending commit.
      } finally {
        reading = false;
        if (current()) schedule();
      }
    };
    const schedule = () => {
      clearTimeout(this.phaseTimer);
      if (!reading && !this.hidden()) this.phaseTimer = setTimeout(() => { void read(); }, 1000);
    };
    this.schedulePhase = schedule;
    schedule();
  }

  private stopPhaseWatch(): void {
    clearTimeout(this.phaseTimer);
    this.schedulePhase = undefined;
  }
  private current(scope: string, taskId: number): boolean { return !this.disposed && !!this.key() && this.backend.state().scope?.id === scope && this.store.taskSelection()?.scopeId === scope && this.store.taskSelection()?.taskId === taskId; }
  private hidden(): boolean { return this.document.hidden || this.visibility.nativeHidden(); }
  private schedule(): void {
    clearTimeout(this.pollTimer);
    if (this.disposed || this.hidden() || !this.store.taskSelection() || this.store.offline()) return;
    this.pollTimer = setTimeout(() => { this.pollTimer = undefined; if (!this.hidden()) void this.refresh(true); }, this.pollDelay);
  }
}
