import { ChangeDetectionStrategy, Component, ElementRef, afterRenderEffect, computed, effect, inject, input, linkedSignal, output, signal, untracked, viewChild } from '@angular/core';
import { WindowVisibilityService } from '../../shell/window-visibility.service';
import { ButtonComponent, IconButtonComponent, IconComponent, SegmentedComponent, SkeletonComponent } from '../../ui';
import { WorkspaceStore } from '../../workspace/workspace.store';
import { LeadsWorkspace } from '../application/leads-workspace';
import { LeadReviewWalkComponent } from './lead-review-walk.component';
import { LEAD_TOOL_TASK_PAGE, LeadToolReader, type LeadTool, type LeadToolOpen, type LeadToolResource, type LeadToolWindow } from './lead-tool-reader';
import { toolStageLabels, type LeadToolTask } from './lead-tool-task';

const tools: Readonly<Record<LeadTool, { readonly label: string; readonly icon: string }>> = {
  code: { label: 'Code', icon: 'code' }, changes: { label: 'Changes', icon: 'changes' }, terminal: { label: 'Terminal', icon: 'terminal' },
  browser: { label: 'Browser', icon: 'globe' }, apps: { label: 'Apps', icon: 'window' }, artefacts: { label: 'Artefacts', icon: 'layers' },
};
const filters = [{ id: 'all', label: 'All' }, { id: 'ready', label: 'Ready' }, { id: 'working', label: 'Working' }] as const;

/** The combined scope is kept mounted during a review, so returning preserves the task page and filter. */
@Component({
  selector: 'ex-lead-tools',
  providers: [LeadToolReader],
  imports: [LeadReviewWalkComponent, ButtonComponent, IconButtonComponent, IconComponent, SegmentedComponent, SkeletonComponent],
  templateUrl: './lead-tools.component.html', styleUrl: './lead-tools.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class LeadToolsComponent {
  readonly leadId = input.required<number>();
  readonly tool = input.required<string>();
  readonly wide = input(false);
  readonly settledWidth = input<number>();
  readonly startReview = input(0);
  readonly wideChange = output<boolean>();
  readonly toolRequested = output<LeadToolOpen>();
  protected readonly reader = inject(LeadToolReader);
  private readonly model = inject(LeadsWorkspace);
  protected readonly leads = this.model.leads;
  protected readonly workspace = inject(WorkspaceStore);
  private readonly visibility = inject(WindowVisibilityService);
  protected readonly scope = computed(() => this.workspace.offline() ? null : this.leads.scopeId());
  protected readonly detail = computed(() => {
    const detail = this.leads.details().get(this.leadId()), project = this.workspace.activeProject();
    return detail && (project === 'all' || String(detail.projectId) === project) ? detail : null;
  });
  protected readonly detailError = computed(() => this.leads.detailErrors().get(this.leadId()));
  protected readonly selected = computed<LeadTool>(() => {
    const tool = this.tool();
    return tool === 'changes' || tool === 'browser' || tool === 'apps' || tool === 'terminal' || tool === 'artefacts' ? tool : 'code';
  });
  protected readonly config = computed(() => tools[this.selected()]);
  protected readonly available = computed(() => {
    switch (this.selected()) {
      case 'apps': return this.workspace.taskAppsAvailable();
      case 'artefacts': return this.workspace.taskArtefactsAvailable();
      case 'changes': return this.workspace.taskReviewAvailable();
      default: return true;
    }
  });
  protected readonly tasks = computed<readonly LeadToolTask[]>(() => {
    const detail = this.detail();
    if (!detail || detail.state === 'closed') return [];
    return detail.entries.flatMap(entry => {
      if (entry.taskId === null || entry.stage === 'released') return [];
      const record = this.workspace.taskRecord(entry.taskId), owner = this.leads.owners().get(String(entry.taskId));
      if (record && record.projectId !== detail.projectId) return [];
      if (owner ? owner.leadId !== detail.id : this.leads.ownershipVersion(entry.taskId) > entry.ownershipVersion ||
          record?.ownerOrchestratorId === null && record.ownershipVersion !== undefined && record.ownershipVersion >= entry.ownershipVersion) return [];
      const available = record ? record.state === 'ready' : !['closed', 'cancelled'].includes(entry.stage);
      return [{ id: entry.taskId, entry, workspaceReady: available }];
    });
  });
  protected readonly readyTasks = computed(() => this.tasks().filter(task => task.workspaceReady && task.entry.stage === 'ready'));
  private readonly place = computed(() => JSON.stringify([this.scope(), this.leadId(), this.selected()]));
  protected readonly filter = linkedSignal(() => { this.place(); return 'all'; });
  protected readonly query = linkedSignal(() => { this.place(); return ''; });
  protected readonly filtered = computed(() => {
    const filter = this.filter(), words = this.query().trim().toLowerCase().split(/\s+/).filter(Boolean);
    return this.tasks().filter(({ entry }) => (filter === 'all' || entry.stage === filter) &&
      words.every(word => (entry.title + ' ' + (entry.branch ?? '')).toLowerCase().includes(word)));
  });
  protected readonly pageCount = computed(() => Math.ceil(this.filtered().length / LEAD_TOOL_TASK_PAGE));
  protected readonly page = linkedSignal<{ place: string; filter: string; query: string; count: number }, number>({
    source: () => ({ place: this.place(), filter: this.filter(), query: this.query(), count: this.pageCount() }),
    computation: (next, previous) => previous?.source.place === next.place && previous.source.filter === next.filter && previous.source.query === next.query
      ? Math.min(previous.value, Math.max(0, next.count - 1)) : 0,
  });
  protected readonly shown = computed(() => this.filtered().slice(this.page() * LEAD_TOOL_TASK_PAGE, (this.page() + 1) * LEAD_TOOL_TASK_PAGE));
  protected readonly queue = linkedSignal<readonly number[] | null>(() => { this.place(); return null; });
  protected readonly stageLabels = toolStageLabels;
  protected readonly filters = filters;
  protected readonly summary = computed(() => {
    const groups = this.reader.groups(), tool = this.selected();
    if (tool !== 'changes' || !groups.size || [...groups.values()].some(group => !group.data || group.loading || group.error)) return null;
    const loaded = [...groups.values()].map(group => group.data!);
    const files = loaded.reduce((sum, group) => sum + (group.total ?? 0), 0);
    const totals = loaded.every(group => group.lines) ? loaded.reduce((sum, group) => ({ add: sum.add + group.lines!.add, del: sum.del + group.lines!.del }), { add: 0, del: 0 }) : undefined;
    return { label: files + (files === 1 ? ' file' : ' files') + (this.pageCount() > 1 ? ' on this page' : ''), totals };
  });
  private readonly readWindow = computed<LeadToolWindow | null>(() => {
    const scopeId = this.scope(), tool = this.selected();
    if (!scopeId || this.visibility.hidden() || !this.available() || tool === 'code' || this.queue()) return null;
    return { scopeId, leadId: this.leadId(), tool, appsAvailable: this.workspace.taskAppsAvailable(),
      taskIds: this.shown().filter(task => this.canOpen(task)).map(task => task.id) };
  }, { equal: (a, b) => a === b || !!a && !!b && a.scopeId === b.scopeId && a.leadId === b.leadId &&
    a.tool === b.tool && a.appsAvailable === b.appsAvailable && a.taskIds.length === b.taskIds.length && a.taskIds.every((id, i) => id === b.taskIds[i]) });
  private readonly startButton = viewChild('startButton', { read: ElementRef<HTMLButtonElement> });
  private readonly heading = viewChild<ElementRef<HTMLElement>>('heading');
  private readonly restoreFocus = signal(false);

  constructor() {
    effect(onCleanup => { onCleanup(this.leads.watchDetail(this.leadId())); });
    effect(() => { const window = this.readWindow(); untracked(() => this.reader.show(window)); });
    let consumed = '';
    effect(() => {
      const token = this.startReview(), place = this.place(), key = place + ':' + token;
      if (!token) { consumed = ''; return; }
      if (this.selected() !== 'changes' || key === consumed || !this.scope() || !this.detail() || !this.available()) return;
      consumed = key;
      untracked(() => this.begin());
    });
    afterRenderEffect(() => {
      if (this.restoreFocus() && !this.queue()) {
        this.restoreFocus.set(false);
        (this.startButton() ?? this.heading())?.nativeElement.focus({ preventScroll: true });
      }
    });
  }
  protected canOpen(task: LeadToolTask): boolean { return task.workspaceReady || this.selected() === 'artefacts'; }
  protected open(task: LeadToolTask, resource: LeadToolResource = { tool: this.selected() }): void {
    const scopeId = this.scope();
    if (scopeId && this.canOpen(task) && this.tasks().some(item => item.id === task.id)) this.toolRequested.emit({ scopeId, leadId: this.leadId(), taskId: task.id, ...resource });
  }
  protected begin(): void {
    const tasks = this.readyTasks();
    if (tasks.length && this.scope() && this.selected() === 'changes') this.queue.set(tasks.map(task => task.id));
  }
  protected end(): void { this.queue.set(null); this.restoreFocus.set(true); }
}
