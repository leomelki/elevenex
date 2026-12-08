import { DestroyRef, Injectable, computed, effect, inject, linkedSignal, signal } from '@angular/core';
import type { BackendResult, WorkspaceProjectDetail, WorkspaceRepository } from '@elevenex/shared';
import { BackendClientService, ELEVENEX_BRIDGE } from '../../backend/backend-client.service';
import { branchFromTitle, branchRef, shortBranchName, type BranchInfo } from '../../tasks';
import { WorkspaceStore } from '../../workspace/workspace.store';
import type { LeadAutonomy, WorkMode } from '../lead.models';
import { LeadsStore } from './leads.store';
import { callLead, outcomeUnknown } from './leads-client';

import { WorkStartAgent } from './work-start-agent';

const draftLimit = 16_000;
const branchLimit = 50;

/** An existing branch picked for Task mode, bound to the repository it came from. */
interface WorkStartExistingBranch {
  readonly scope: string;
  readonly repoId: number;
  readonly name: string;
  readonly ref: string;
}

interface WorkStartProjectRead {
  readonly scope: string;
  readonly projectId: string;
  readonly repositories: readonly WorkspaceRepository[];
  readonly error: string | null;
}

/**
 * Owns the one WorkStart draft for a connected workspace: its text survives the
 * Task · Lead switch and failed starts. A start carries a request ID that is
 * reused for a retry of the same draft, so an uncertain start never runs twice.
 */
@Injectable()
export class WorkStartController {
  private readonly bridge = inject(ELEVENEX_BRIDGE);
  private readonly backend = inject(BackendClientService);
  private readonly workspace = inject(WorkspaceStore);
  private readonly leads = inject(LeadsStore);

  readonly draft = signal('');
  readonly autonomy = signal<LeadAutonomy>('auto');
  private readonly activeMode = signal<(() => WorkMode) | null>(null);
  readonly taskAgent = new WorkStartAgent(() => !!this.activeMode());
  readonly leadAgent = new WorkStartAgent(() => this.activeMode()?.() === 'lead', this.taskAgent.defaultProvider);
  agentInitializing(mode: WorkMode): boolean {
    return mode === 'lead'
      ? this.taskAgent.defaultInitializing() || this.leadAgent.initializing()
      : this.taskAgent.initializing();
  }
  readonly busy = signal(false);
  readonly error = signal<string | null>(null);
  /** The last successful start; WorkStart is gone by then, so the workspace moves focus into what replaced it. */
  readonly started = signal<{ readonly mode: WorkMode; readonly id: number } | null>(null);
  private request: { readonly key: string; readonly id: string } | null = null;

  readonly projects = computed(() => {
    const projects = this.workspace.projects(), active = this.workspace.activeProject();
    return active === 'all' ? projects : projects.filter(project => project.id === active);
  });
  private readonly projectChoice = linkedSignal(() => {
    const active = this.workspace.activeProject();
    return active === 'all' ? null : active;
  });
  readonly project = computed(() =>
    this.projects().find(project => project.id === this.projectChoice()) ?? this.projects()[0] ?? null);
  private readonly projectRead = signal<WorkStartProjectRead | null>(null);
  private readonly retryProjectRead = signal(0);
  private readonly currentProjectRead = computed(() => {
    const read = this.projectRead();
    return read && read.scope === this.leads.scopeId() && read.projectId === this.project()?.id ? read : null;
  });
  readonly repositories = computed(() => this.currentProjectRead()?.repositories ?? []);
  readonly projectError = computed(() => this.currentProjectRead()?.error ?? null);
  readonly projectLoading = computed(() => !!this.leads.scopeId() && !!this.project() && !this.currentProjectRead());
  private readonly repositoryChoice = signal<number | null>(null);
  readonly repository = computed(() => {
    const repos = this.repositories();
    return repos.find(repo => repo.id === this.repositoryChoice()) ?? repos[0] ?? null;
  });
  readonly newBranch = computed(() => branchFromTitle(firstLine(this.draft())));
  readonly branch = computed(() => this.existing()?.name ?? this.newBranch());
  private readonly branchDefault = signal<{ readonly scope: string; readonly repoId: number; readonly ref: string } | null>(null);
  readonly base = computed(() => {
    const repo = this.repository(), observed = this.branchDefault();
    const ref = repo?.defaultBase ?? (observed && observed.scope === this.leads.scopeId() && observed.repoId === repo?.id ? observed.ref : null);
    return ref ? shortBranchName(ref) : 'default branch';
  });

  /** Task mode starts on a new branch unless an existing one is picked for this repository. */
  private readonly existingChoice = signal<WorkStartExistingBranch | null>(null);
  readonly existing = computed(() => {
    const choice = this.existingChoice();
    return choice && choice.scope === this.leads.scopeId() && choice.repoId === this.repository()?.id ? choice : null;
  });
  readonly branchQuery = signal('');
  readonly branchResults = signal<readonly BranchInfo[]>([]);
  readonly branchLoading = signal(false);
  readonly branchError = signal<string | null>(null);
  private branchTimer?: ReturnType<typeof setTimeout>;
  private branchRevision = 0;

  constructor() {
    inject(DestroyRef).onDestroy(() => { clearTimeout(this.branchTimer); this.branchRevision++; });
    effect(onCleanup => {
      if (!this.activeMode()) return;
      const scope = this.leads.scopeId(), projectId = this.project()?.id;
      const revision = this.retryProjectRead();
      if (!scope || !projectId) return;
      let current = true;
      onCleanup(() => { current = false; });
      void this.readProject(scope, projectId, () => current && revision === this.retryProjectRead());
    });
  }

  activate(mode: () => WorkMode): () => void {
    this.activeMode.set(mode);
    this.retryProjectRead.update(revision => revision + 1);
    return () => {
      this.activeMode.set(null);
      this.projectRead.set(null);
      this.cancelBranchSearch();
    };
  }

  chooseProject(id: string): void {
    if (this.busy() || id === this.project()?.id || !this.projects().some(project => project.id === id)) return;
    this.chooseNewBranch();
    this.repositoryChoice.set(null);
    this.projectChoice.set(id);
  }

  chooseRepository(id: number): void {
    if (this.busy() || id === this.repository()?.id || !this.repositories().some(repo => repo.id === id)) return;
    this.chooseNewBranch();
    this.repositoryChoice.set(id);
  }

  retryProject(): void {
    this.projectRead.set(null);
    this.retryProjectRead.update(revision => revision + 1);
  }

  private async readProject(scope: string, projectId: string, current: () => boolean): Promise<void> {
    let result: BackendResult<WorkspaceProjectDetail> | null;
    try { result = await this.bridge.workspaceProject(scope, Number(projectId)); }
    catch { result = null; }
    if (!current() || !this.activeMode() || this.leads.scopeId() !== scope || this.project()?.id !== projectId) return;
    this.projectRead.set({
      scope, projectId,
      repositories: result?.ok ? result.value.repositories.items : [],
      error: result?.ok ? null : result?.error.message ?? 'Repositories could not be loaded.',
    });
  }

  /** Bounded, debounced branch search for the selected repository; a newer query wins. */
  searchBranches(query: string): void {
    clearTimeout(this.branchTimer);
    const revision = ++this.branchRevision, scope = this.leads.scopeId(), repo = this.repository();
    this.branchQuery.set(query.slice(0, 200)); this.branchError.set(null);
    this.branchResults.set([]);
    if (!scope || !repo) { this.branchLoading.set(false); return; }
    this.branchLoading.set(true);
    this.branchTimer = setTimeout(() => void this.readBranches(scope, repo.id, query.trim().slice(0, 200), revision), 160);
  }
  private async readBranches(scope: string, repoId: number, query: string, revision: number): Promise<void> {
    let result: Awaited<ReturnType<typeof this.bridge.workspaceBranches>> | null;
    try { result = await this.bridge.workspaceBranches(scope, { repoId, query, limit: branchLimit, includeRemote: true }); }
    catch { result = null; }
    if (revision !== this.branchRevision || this.leads.scopeId() !== scope || this.repository()?.id !== repoId) return;
    this.branchLoading.set(false);
    if (!result?.ok) { this.branchError.set(result?.error.message ?? 'Branches could not be loaded.'); return; }
    const preferred = result.value.find(branch => branch.isDefault);
    const base = preferred?.ref ?? result.value[0]?.defaultBase ?? preferred?.name;
    if (base) this.branchDefault.set({ scope, repoId, ref: base });
    this.branchResults.set(result.value.map(branch => ({
      name: branch.name, isDefault: branch.isDefault,
      ...(branch.ref ? { ref: branch.ref, remote: branch.ref.startsWith('refs/remotes/') } : {}),
      ...(branch.remoteBranch ? { remoteBranch: branch.remoteBranch } : {}),
      ...(branch.heldTaskName ? { task: branch.heldTaskName } : {}),
    })));
  }
  cancelBranchSearch(): void {
    clearTimeout(this.branchTimer);
    this.branchRevision++;
    this.branchLoading.set(false);
    this.branchResults.set([]);
  }
  /** A branch held by another task can't be checked out again; the picker shows why. */
  chooseExisting(branch: BranchInfo): void {
    const scope = this.leads.scopeId(), repo = this.repository();
    if (!scope || !repo || branch.task || this.busy()) return;
    this.existingChoice.set({ scope, repoId: repo.id, name: branch.name, ref: branchRef(branch) });
    this.cancelBranchSearch();
  }
  chooseNewBranch(): void { this.existingChoice.set(null); this.cancelBranchSearch(); }
  /** Several lines or list items read like several tasks (plan §4.10); a quiet hint only. */
  readonly suggestLead = computed(() => {
    const text = this.draft();
    return text.split(/\r?\n/).filter(line => /^\s*([-*•]|\d+[.)])\s+\S/.test(line)).length >= 3;
  });
  readonly canTaskStart = computed(() => !!this.bridge.tasksCreateWithSession);

  setDraft(text: string): void { this.draft.set(text.slice(0, draftLimit)); if (this.error()) this.error.set(null); }

  async start(mode: WorkMode, text: string): Promise<boolean> {
    const scope = this.leads.scopeId(), project = this.project(), repo = this.repository(), prompt = text.trim();
    if (!scope || this.busy() || this.agentInitializing(mode) || !prompt) return false;
    if (!project || !repo) { this.error.set('Choose a project with a repository first.'); return false; }
    const submittedDraft = this.draft();
    this.busy.set(true); this.error.set(null);
    try {
      if (mode === 'lead') {
        const lead = await this.leads.create({
          projectId: Number(project.id), repoId: repo.id, goal: prompt, autonomy: this.autonomy(),
          taskPreset: { provider: this.taskAgent.defaultProvider() },
          leadAgent: { provider: this.leadAgent.hostProvider(), ...this.leadAgent.settings() },
        });
        if (this.backend.state().scope?.id !== scope) return false;
        if (!lead) { this.error.set(this.leads.creating()?.error ?? 'The lead could not start.'); return false; }
      } else {
        const taskPreset = { provider: this.taskAgent.provider(), ...this.taskAgent.settings() };
        const view = this.leads.main();
        const existing = this.existing();
        const branch = existing?.ref ?? branchFromTitle(firstLine(prompt));
        const base = existing ? null : repo.defaultBase;
        const key = JSON.stringify([prompt, project.id, repo.id, taskPreset, existing?.ref ?? null, base]);
        // A retry of the same draft reuses the request so the platform deduplicates it.
        const requestId = this.request?.key === key ? this.request.id : crypto.randomUUID();
        this.request = { key, id: requestId };
        const result = await callLead(this.bridge, 'tasksCreateWithSession', scope, {
          projectId: Number(project.id), repoId: repo.id, prompt, preset: taskPreset, requestId,
          // An existing branch is checked out as is; a new one starts from the repository's base ref.
          mode: existing ? 'existing' : 'new',
          ...(branch ? { branch } : {}),
          ...(base ? { base } : {}),
        });
        if (this.backend.state().scope?.id !== scope) return false;
        if (!result.ok) {
          this.error.set(outcomeUnknown(result.error) ? 'The machine did not confirm the new task. Try again to check; it will not start twice.' : result.error.message);
          return false;
        }
        // The session may still be preparing: the task row appears and selection follows once it exists.
        if (this.leads.main() === view) {
          if (result.value.sessionId !== null) await this.workspace.openSession(scope, {
            taskId: result.value.taskId, sessionId: result.value.sessionId, projectId: Number(project.id),
          });
          else await this.workspace.loadTasks();
          if (this.leads.main() === view) this.leads.closeMain();
        }
      }
      if (mode === 'task') this.request = null;
      if (this.draft() === submittedDraft) this.draft.set('');
      this.existingChoice.set(null);
      this.started.set({ mode, id: (this.started()?.id ?? 0) + 1 });
      return true;
    } finally { this.busy.set(false); }
  }
}

function firstLine(text: string): string { return text.trim().split(/\r?\n/, 1)[0]?.slice(0, 120) ?? ''; }
