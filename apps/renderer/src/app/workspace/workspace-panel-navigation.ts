import { Injectable, computed, effect, inject, linkedSignal, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import type { WorkspaceTask } from '@elevenex/shared';
import { ELEVENEX_BRIDGE } from '../backend/backend-client.service';
import type { PanelPlace, PanelTarget, PanelTool } from '../workbench/panel-navigation';
import { WorkspaceStore } from './workspace.store';

interface TaskLookupKey { readonly scope: string; readonly id: number; readonly project: string }

/** Navigation belongs to this window. A panel-only task never becomes the selected conversation. */
@Injectable()
export class WorkspacePanelNavigation {
  private readonly workspace = inject(WorkspaceStore);
  private readonly bridge = inject(ELEVENEX_BRIDGE);
  private readonly boundary = computed(() => JSON.stringify([this.workspace.navigationEpoch(), this.workspace.activeProject()]));
  private readonly contexts = linkedSignal({ source: this.workspace.navigationEpoch, computation: () => new Map<string, PanelPlace>() });
  private readonly pinnedPlace = linkedSignal<string, PanelPlace | null>({ source: this.boundary, computation: () => null });
  readonly pinned = computed(() => this.pinnedPlace() !== null);
  private readonly pinnedOpen = signal(true);
  readonly recent = linkedSignal<string, readonly PanelPlace[]>({ source: this.boundary, computation: () => [] });
  private readonly recentTasks = linkedSignal({ source: this.boundary, computation: () => new Map<number, PanelTarget>() });
  private readonly mainTask = computed(() => this.workspace.taskSelection()?.taskId ?? null);
  readonly contextKey = computed(() => 'task:' + (this.mainTask() ?? ''));
  private readonly memoryKey = computed(() => this.workspace.activeProject() + '/' + this.contextKey());
  private readonly context = computed(() => this.contexts().get(this.memoryKey()));
  readonly open = computed(() => this.pinned() ? this.pinnedOpen() : this.workspace.panelOpen());
  readonly wide = this.workspace.wideReview;

  private readonly chosen = computed(() => this.pinnedPlace() ?? this.context());
  readonly taskId = computed(() => this.chosen()?.taskId ?? this.mainTask());
  readonly tool = computed<PanelTool>(() => {
    const fallback = this.workspace.panel();
    const tool = this.chosen()?.tool ?? fallback ?? 'changes';
    if (tool === 'artefacts' && !this.workspace.taskArtefactsAvailable() ||
        tool === 'apps' && !this.workspace.taskAppsAvailable()) return 'changes';
    return tool;
  });
  readonly chatMatches = computed(() => this.taskId() !== null && this.taskId() === this.mainTask());
  readonly targets = computed<readonly PanelTarget[]>(() => {
    const targets: PanelTarget[] = [];
    const known = new Set<number>();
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
      if (!task || !this.recent().some(place => place.taskId === task.id)) return;
      untracked(() => this.recentTasks.update(previous => {
        const row = previous.get(task.id);
        if (row?.label === task.name && row.detail === task.branchName) return previous;
        const next = new Map(previous);
        next.delete(task.id); next.set(task.id, { id: task.id, label: task.name, detail: task.branchName });
        if (next.size > 12) next.delete(next.keys().next().value!);
        return next;
      }));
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
      this.remember(place);
      if (this.pinned()) this.pinnedPlace.set(place.taskId === null ? null : place);
    });
    effect(() => this.workspace.followSessionReveals.set(!this.pinned() && this.chatMatches()));
  }

  setOpen(open: boolean): void {
    if (this.pinned()) this.pinnedOpen.set(open);
    this.workspace.panelOpen.set(open);
    if (!open) this.workspace.wideReview.set(false);
  }
  setWide(wide: boolean): void {
    this.workspace.wideReview.set(wide);
  }
  visit(place: PanelPlace): void {
    this.workspace.restoreTerminal.set(false);
    if (this.pinned()) this.pinnedPlace.set(place.taskId === null ? null : place);
    if (place.taskId !== null && place.taskId === this.mainTask()) this.workspace.selectPanel(place.tool);
    else this.remember(place);
    this.recent.update(items => [place, ...items.filter(item => item.taskId !== place.taskId || item.tool !== place.tool)].slice(0, 12));
    this.setOpen(true);
  }
  pin(value: boolean): void {
    if (value) {
      if (this.taskId() === null) return;
      this.pinnedPlace.set({ taskId: this.taskId(), tool: this.tool() });
    } else {
      this.pinnedPlace.set(null);
      this.remember();
    }
    this.setOpen(true);
  }
  private remember(place?: PanelPlace): void {
    const key = this.memoryKey();
    this.contexts.update(contexts => {
      const next = new Map(contexts);
      next.delete(key);
      if (place) next.set(key, place);
      if (next.size > 64) next.delete(next.keys().next().value!);
      return next;
    });
  }
}
