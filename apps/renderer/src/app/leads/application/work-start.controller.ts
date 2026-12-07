import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import type { LeadAgentPreset } from '@elevenex/shared';
import { BackendClientService, ELEVENEX_BRIDGE } from '../../backend/backend-client.service';
import { branchFromTitle, type BranchInfo } from '../../tasks';
import { WorkspaceStore } from '../../workspace/workspace.store';
import type { LeadAgentMark, LeadAutonomy, WorkMode } from '../lead.models';
import { LeadsStore } from './leads.store';
import { callLead, outcomeUnknown } from './leads-client';

/** Harnesses that can run a lead's tasks (the lead itself runs on Codex, verified read-only). */
export const TASK_HARNESSES: readonly (LeadAgentMark & { readonly provider: LeadAgentPreset['provider'] })[] = [
  { provider: 'claude', harness: 'claude', mark: 'claude', label: 'Claude Code' },
  { provider: 'codex', harness: 'codex', mark: 'codex', label: 'Codex' },
  { provider: 'opencode', harness: 'opencode', mark: 'opencode', label: 'OpenCode' },
  { provider: 'pi', harness: 'pi', mark: 'pi', label: 'Pi' },
];

const draftLimit = 16_000;
const branchLimit = 50;

/** An existing branch picked for Task mode, bound to the repository it came from. */
export interface WorkStartExistingBranch { readonly repoId: number; readonly name: string }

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
  readonly harness = signal(TASK_HARNESSES[0]!);
  readonly busy = signal(false);
  readonly error = signal<string | null>(null);
  /** The last successful start; WorkStart is gone by then, so the workspace moves focus into what replaced it. */
  readonly started = signal<{ readonly mode: WorkMode; readonly id: number } | null>(null);
  private request: { readonly key: string; readonly id: string } | null = null;

  readonly project = computed(() => {
    const active = this.workspace.activeProject();
    return this.workspace.projects().find(project => project.id === active) ?? null;
  });
  readonly repository = computed(() => {
    const repos = this.workspace.repositories(), chosen = this.workspace.draftTaskRepository();
    return repos.find(repo => String(repo.id) === chosen) ?? repos[0] ?? null;
  });
  readonly branch = computed(() => this.existing()?.name ?? branchFromTitle(firstLine(this.draft()) || 'new task'));
  /** The repository's default base ref, as the ordinary New task dialog resolves it. */
  private readonly baseRef = computed(() => this.workspace.taskRepositories().find(repo => repo.id === String(this.repository()?.id))?.base);
  readonly base = computed(() => this.baseRef()?.replace(/^refs\/remotes\/[^/]+\//, '').replace(/^refs\/heads\//, '') ?? 'main');

  /** Task mode starts on a new branch unless an existing one is picked for this repository. */
  private readonly existingChoice = signal<WorkStartExistingBranch | null>(null);
  readonly existing = computed(() => { const choice = this.existingChoice(); return choice && choice.repoId === this.repository()?.id ? choice : null; });
  readonly branchQuery = signal('');
  readonly branchResults = signal<readonly BranchInfo[]>([]);
  readonly branchLoading = signal(false);
  readonly branchError = signal<string | null>(null);
  private branchTimer?: ReturnType<typeof setTimeout>;
  private branchRevision = 0;

  constructor() {
    inject(DestroyRef).onDestroy(() => { clearTimeout(this.branchTimer); this.branchRevision++; });
  }

  /** Bounded, debounced branch search for the selected repository; a newer query wins. */
  searchBranches(query: string): void {
    clearTimeout(this.branchTimer);
    const revision = ++this.branchRevision, scope = this.leads.scopeId(), repo = this.repository();
    this.branchQuery.set(query.slice(0, 200)); this.branchError.set(null);
    if (!scope || !repo) { this.branchLoading.set(false); return; }
    this.branchLoading.set(true);
    this.branchTimer = setTimeout(() => void this.readBranches(scope, repo.id, query.trim().slice(0, 200), revision), 160);
  }
  private async readBranches(scope: string, repoId: number, query: string, revision: number): Promise<void> {
    let result: Awaited<ReturnType<typeof this.bridge.workspaceBranches>> | null;
    try { result = await this.bridge.workspaceBranches(scope, { repoId, query, limit: branchLimit, includeRemote: true }); }
    catch { result = null; }
    if (revision !== this.branchRevision || this.leads.scopeId() !== scope) return;
    this.branchLoading.set(false);
    if (!result?.ok) { this.branchError.set(result?.error.message ?? 'Branches could not be loaded.'); return; }
    this.branchResults.set(result.value.map(branch => ({
      name: branch.name, isDefault: branch.isDefault,
      ...(branch.ref ? { ref: branch.ref, remote: branch.ref.startsWith('refs/remotes/') } : {}),
      ...(branch.remoteBranch ? { remoteBranch: branch.remoteBranch } : {}),
      ...(branch.heldTaskName ? { task: branch.heldTaskName } : {}),
    })));
  }
  cancelBranchSearch(): void { clearTimeout(this.branchTimer); this.branchRevision++; this.branchLoading.set(false); }
  /** A branch held by another task can't be checked out again; the picker shows why. */
  chooseExisting(branch: BranchInfo): void {
    const repo = this.repository();
    if (!repo || branch.task) return;
    this.existingChoice.set({ repoId: repo.id, name: branch.remoteBranch ?? branch.name });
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
    if (!scope || this.busy() || !prompt) return false;
    if (!project || !repo) { this.error.set('Choose a project with a repository first.'); return false; }
    const existing = mode === 'task' ? this.existing() : null, baseRef = this.baseRef();
    const key = JSON.stringify([mode, prompt, project.id, repo.id, this.autonomy(), this.harness().provider, existing?.name ?? null]);
    // A retry of the same draft reuses the request so the platform deduplicates it.
    const requestId = this.request?.key === key ? this.request.id : crypto.randomUUID();
    this.request = { key, id: requestId };
    this.busy.set(true); this.error.set(null);
    const taskPreset: LeadAgentPreset = { provider: this.harness().provider };
    try {
      if (mode === 'lead') {
        const lead = await this.leads.create({ projectId: Number(project.id), repoId: repo.id, goal: prompt, autonomy: this.autonomy(), taskPreset, leadAgent: { provider: 'codex' } });
        if (!lead) { this.error.set(this.leads.creating()?.error ?? 'The lead could not start.'); return false; }
      } else {
        const result = await callLead(this.bridge, 'tasksCreateWithSession', scope, {
          projectId: Number(project.id), repoId: repo.id, prompt, preset: taskPreset, requestId,
          // An existing branch is checked out as is; a new one starts from the repository's base ref.
          ...(existing ? { branch: existing.name, mode: 'existing' as const }
            : { branch: this.branch(), mode: 'new' as const, ...(baseRef ? { base: baseRef } : {}) }),
        });
        if (this.backend.state().scope?.id !== scope) return false;
        if (!result.ok) {
          this.error.set(outcomeUnknown(result.error) ? 'The machine did not confirm the new task. Try again to check; it will not start twice.' : result.error.message);
          return false;
        }
        this.leads.closeMain();
        // The session may still be preparing: the task row appears and selection follows once it exists.
        if (result.value.sessionId !== null) await this.workspace.openSession(scope, { taskId: result.value.taskId, sessionId: result.value.sessionId });
        else await this.workspace.loadTasks();
      }
      this.request = null; this.draft.set(''); this.existingChoice.set(null);
      this.started.set({ mode, id: (this.started()?.id ?? 0) + 1 });
      return true;
    } finally { this.busy.set(false); }
  }
}

function firstLine(text: string): string { return text.trim().split(/\r?\n/, 1)[0]?.slice(0, 120) ?? ''; }
