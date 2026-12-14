import { DestroyRef, Injectable, computed, effect, inject, linkedSignal, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import type { WorkspaceTask } from '@elevenex/shared';
import { ELEVENEX_BRIDGE } from '../backend/backend-client.service';
import { LeadsWorkspace } from '../leads/application/leads-workspace';
import type { PanelPlace, PanelTarget, PanelTool } from '../workbench/panel-navigation';
import { WorkspaceStore } from './workspace.store';

interface PanelContext {
  readonly place?: PanelPlace;
  readonly open?: boolean;
  readonly wide?: boolean;
}
interface TaskLookupKey { readonly scope: string; readonly id: number; readonly project: string }

/** Navigation belongs to this window. A panel-only task never becomes the selected conversation. */
@Injectable()
export class WorkspacePanelNavigation {
  private readonly workspace = inject(WorkspaceStore);
  private readonly model = inject(LeadsWorkspace);
  private readonly leads = this.model.leads;
  private readonly bridge = inject(ELEVENEX_BRIDGE);
  private readonly view = this.leads.viewing;
  private readonly boundary = computed(() => JSON.stringify([this.workspace.navigationEpoch(), this.workspace.activeProject()]));
  private readonly contexts = linkedSignal({ source: this.workspace.navigationEpoch, computation: () => new Map<string, PanelContext>() });
  private readonly pinnedPlace = linkedSignal<string, PanelPlace | null>({ source: this.boundary, computation: () => null });
  readonly pinned = computed(() => this.pinnedPlace() !== null);
  private readonly pinnedOpen = signal(true);
  private readonly recentPlaces = linkedSignal<string, readonly (PanelPlace & { leadId: number | null })[]>({ source: this.boundary, computation: () => [] });
  private readonly recentTasks = linkedSignal({ source: this.boundary, computation: () => new Map<number, PanelTarget>() });
  readonly recent = computed(() => this.recentPlaces().filter(place => place.taskId !== null || place.leadId === this.mainLead()));
  private readonly wideWindow = signal(false);

  readonly mainLead = computed(() => {
    const view = this.view();
    if (view?.kind === 'lead') {
      const lead = this.leads.selectedLead();
      const starting = lead?.startupPending ?? !!this.leads.selectedDetail()?.startup;
      return lead && lead.state !== 'closed' && lead.sessionId !== null && !starting ? view.leadId : null;
    }
    if (view?.kind === 'queue') return this.model.queueLeadId();
    return !view ? this.model.selectedSessionLead()?.leadId ?? null : null;
  });
  private readonly mainTask = computed(() => this.view() ? null : this.workspace.taskSelection()?.taskId ?? null);
  readonly contextKey = computed(() => {
    const view = this.view();
    if (view?.kind === 'lead') return 'lead:' + view.leadId;
    if (view?.kind === 'queue') return 'queue:' + (view.key ?? this.model.needsYou()[0]?.key ?? '');
    if (view?.kind === 'start') return 'start';
    return 'task:' + (this.mainTask() ?? '');
  });
  readonly followAvailable = computed(() => this.view()?.kind === 'lead' && !!this.leads.scopeId());
  readonly following = linkedSignal({ source: () => [this.boundary(), this.contextKey(), this.followAvailable()], computation: () => false });
  private readonly memoryKey = computed(() => this.workspace.activeProject() + '/' + this.contextKey());
  private readonly context = computed(() => this.contexts().get(this.memoryKey()));
  readonly preferredOpen = computed(() => this.pinned() ? this.pinnedOpen() : this.view() ? this.context()?.open ??
    (this.wideWindow() && this.mainLead() !== null && this.entries().length > 0) : this.workspace.panelOpen());
  readonly preferredWide = computed(() => this.view() ? this.context()?.wide === true : this.workspace.wideReview());
  readonly open = computed(() => !this.workspace.overviewOpen() && this.preferredOpen());
  readonly wide = computed(() => this.open() && this.preferredWide());
  private readonly detail = computed(() => this.leads.details().get(this.mainLead() ?? -1));
  readonly entries = computed(() => this.detail()?.entries ?? []);
  readonly leadTitle = computed(() => this.detail()?.title ?? this.leads.summaries().find(row => row.id === this.mainLead())?.title ?? '');

  private readonly chosen = computed(() => this.pinnedPlace() ?? this.context()?.place);
  readonly taskId = computed(() => this.chosen() ? this.chosen()!.taskId : this.mainTask());
  readonly tool = computed<PanelTool>(() => {
    const taskId = this.mainTask();
    const fallback = taskId === null ? this.workspace.panel() : this.workspace.taskPanel(taskId);
    const tool = this.chosen()?.tool ?? (this.mainLead() !== null && (this.view() || !fallback) ? 'tasks' : fallback ?? 'changes');
    if (tool === 'tasks' && this.mainLead() === null || tool === 'artefacts' && !this.workspace.taskArtefactsAvailable() ||
        tool === 'apps' && !this.workspace.taskAppsAvailable()) return 'changes';
    return tool;
  });
  readonly combined = computed(() => this.taskId() === null && this.mainLead() !== null && this.tool() !== 'tasks');
  readonly chatMatches = computed(() => this.taskId() !== null && this.taskId() === this.mainTask());
  readonly leadTargets = computed<readonly PanelTarget[]>(() => {
    if (this.mainLead() === null) return [];
    const targets: PanelTarget[] = [{ id: null, label: 'All tasks', detail: this.leadTitle() }];
    const seen = new Set<number>();
    for (const entry of this.entries()) {
      if (entry.taskId === null || seen.has(entry.taskId)) continue;
      seen.add(entry.taskId);
      targets.push({ id: entry.taskId, label: entry.title, detail: entry.branch ?? undefined,
        harness: this.workspace.taskProvider(entry.taskId, entry.agentSessionId), tone: entry.stage === 'ready' ? 'review' : entry.stage === 'failed' ? 'danger'
          : entry.stage === 'working' ? 'running' : undefined });
    }
    return targets;
  });
  readonly targets = computed<readonly PanelTarget[]>(() => {
    const targets = [...this.leadTargets()];
    const known = new Set(targets.map(target => target.id));
    for (const task of this.workspace.tasks()) {
      const id = Number(task.id);
      if (!known.has(id)) {
        known.add(id);
        targets.push({ id, label: task.title, detail: this.workspace.taskRecord(id)?.branchName, harness: this.workspace.taskProvider(id) });
      }
    }
    for (const [id, task] of this.recentTasks()) if (!known.has(id)) targets.push(task);
    // A pinned task or a reveal may be outside the current sidebar page.
    const current = this.task();
    if (current && !targets.some(row => row.id === current.id)) targets.push({ id: current.id, label: current.name, detail: current.branchName });
    return targets;
  });
  readonly searchTasks = computed(() => {
    const scope = this.workspace.scopeId(), project = this.workspace.activeProject(), closed = this.workspace.closed();
    const search = this.bridge.workspaceSearchTasks;
    if (!scope || !search || !this.workspace.taskSearchAvailable() || this.workspace.offline()) return null;
    return async (query: string, signal: AbortSignal): Promise<readonly PanelTarget[]> => {
      if (signal.aborted) return [];
      const reply = await search(scope, { projectId: project === 'all' ? null : Number(project), state: closed ? 'finished' : 'active', query });
      if (signal.aborted || this.workspace.scopeId() !== scope || this.workspace.activeProject() !== project || this.workspace.closed() !== closed) return [];
      if (!reply.ok) throw new Error(reply.error.message);
      return reply.value.map(task => ({ id: task.id, label: task.name, detail: task.branchName }));
    };
  });

  private readonly missingTask = computed(() => {
    const scope = this.workspace.scopeId(), id = this.taskId(), project = this.workspace.activeProject();
    return scope && id !== null && !this.workspace.taskRecord(id) && !this.workspace.offline() ? { scope, id, project } : null;
  }, { equal: (a, b) => a?.scope === b?.scope && a?.id === b?.id && a?.project === b?.project });
  private readonly lookup = signal<{ key: TaskLookupKey; task?: WorkspaceTask; error?: string } | null>(null);
  private readonly retryIndex = signal(0);
  readonly task = computed(() => {
    const id = this.taskId();
    if (id === null) return null;
    const record = this.workspace.taskRecord(id) ?? (this.lookup()?.key === this.missingTask() ? this.lookup()?.task : null);
    const project = this.workspace.activeProject();
    return record && (project === 'all' || project === String(record.projectId)) ? record : null;
  });
  readonly taskError = computed(() => this.lookup()?.key === this.missingTask() ? this.lookup()?.error : undefined);
  retryTask(): void { this.retryIndex.update(n => n + 1); }

  constructor() {
    effect(() => {
      const task = this.task();
      if (!task || !this.recentPlaces().some(place => place.taskId === task.id)) return;
      untracked(() => this.recentTasks.update(previous => {
        const row = previous.get(task.id);
        if (row?.label === task.name && row.detail === task.branchName) return previous;
        const next = new Map(previous);
        next.delete(task.id); next.set(task.id, { id: task.id, label: task.name, detail: task.branchName });
        if (next.size > 12) next.delete(next.keys().next().value!);
        return next;
      }));
    });
    const media = matchMedia('(min-width: 1280px)');
    const resize = () => this.wideWindow.set(media.matches);
    resize(); media.addEventListener('change', resize);
    inject(DestroyRef).onDestroy(() => media.removeEventListener('change', resize));
    effect(onCleanup => {
      const id = this.mainLead();
      if (id !== null) onCleanup(untracked(() => this.leads.watchDetail(id)));
    });
    effect(onCleanup => {
      this.retryIndex();
      const key = this.missingTask();
      if (!key) { this.lookup.set(null); return; }
      let live = true;
      const current = () => live && this.missingTask() === key;
      this.lookup.set(null);
      void this.bridge.workspaceTask(key.scope, key.id).then(result => {
        if (!current()) return;
        const valid = result.ok && result.value.id === key.id && (key.project === 'all' || String(result.value.projectId) === key.project);
        this.lookup.set(valid && result.ok ? { key, task: result.value } : { key, error: result.ok ? 'This task belongs to another project.' : result.error.message });
      }).catch(() => { if (current()) this.lookup.set({ key, error: 'Could not load this task.' }); });
      onCleanup(() => { live = false; });
    });
    this.workspace.panelRequests.pipe(takeUntilDestroyed()).subscribe(tool => {
      const place = { taskId: this.mainTask(), tool };
      this.remember({ place });
      if (this.pinned()) this.pinnedPlace.set(place.taskId === null ? null : place);
    });
    effect(() => this.workspace.followSessionReveals.set(!this.workspace.overviewOpen() && !this.view() && !this.pinned() && this.chatMatches()));
  }

  setOpen(open: boolean): void {
    if (this.pinned()) this.pinnedOpen.set(open);
    if (this.view()) this.remember({ open, ...(!open ? { wide: false } : {}) });
    else {
      this.workspace.panelOpen.set(open);
      if (!open) this.workspace.wideReview.set(false);
    }
  }
  setWide(wide: boolean): void {
    if (this.view()) this.remember({ wide });
    else this.workspace.wideReview.set(wide);
  }
  visit(place: PanelPlace): void {
    this.workspace.restoreTerminal.set(false);
    if (this.pinned()) this.pinnedPlace.set(place.taskId === null || place.tool === 'tasks' ? null : place);
    if (place.taskId !== null && place.taskId === this.mainTask() && place.tool !== 'tasks') this.workspace.selectPanel(place.tool);
    else this.remember({ place });
    const leadId = this.mainLead();
    this.recentPlaces.update(items => [{ ...place, leadId }, ...items.filter(item => item.taskId !== place.taskId ||
      item.tool !== place.tool || place.taskId === null && item.leadId !== leadId)].slice(0, 12));
    this.setOpen(true);
  }
  pin(value: boolean): void {
    this.following.set(false);
    if (value) {
      if (this.taskId() === null || this.tool() === 'tasks') return;
      this.pinnedPlace.set({ taskId: this.taskId(), tool: this.tool() });
    } else {
      this.pinnedPlace.set(null);
      this.remember({ place: undefined });
    }
    this.setOpen(true);
  }
  follow(value: boolean): void {
    if (value && !this.followAvailable()) return;
    if (value) { this.pinnedPlace.set(null); this.setOpen(true); }
    this.following.set(value);
  }
  private remember(change: PanelContext): void {
    const key = this.memoryKey();
    this.contexts.update(contexts => {
      const next = new Map(contexts);
      next.delete(key);
      next.set(key, { ...contexts.get(key), ...change });
      if (next.size > 64) next.delete(next.keys().next().value!);
      return next;
    });
  }
}
