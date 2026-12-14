import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, Injector, afterNextRender, computed, inject, input, linkedSignal, output } from '@angular/core';
import { CdkMenuTrigger } from '@angular/cdk/menu';
import { ProjectMenuComponent, type ProjectMenuAction } from '../projects';
import { StatusSummaryComponent, TaskGroupComponent, TaskListComponent, type TaskSession } from '../tasks';
import { ButtonComponent, IconButtonComponent, IconComponent, KbdComponent, TooltipDirective } from '../ui';
import { SidebarPreferencesService } from './sidebar-preferences.service';
import { PanelToolIntents } from './panel-tool-intents';
import { WorkspaceStore } from './workspace.store';
import { WorkspacePanelHistory } from './workspace-panel-history';
import { LeadsSidebarComponent } from '../leads/application/leads-sidebar.component';
import { ClosedLeadsComponent } from '../leads/application/closed-leads.component';
import { LeadsWorkspace } from '../leads/application/leads-workspace';

@Component({
  selector: 'ex-workspace-navigation',
  imports: [LeadsSidebarComponent, ClosedLeadsComponent, StatusSummaryComponent, TaskListComponent, TaskGroupComponent, ButtonComponent, IconButtonComponent, IconComponent, KbdComponent, TooltipDirective, CdkMenuTrigger, ProjectMenuComponent],
  templateUrl: './workspace-navigation.component.html',
  styleUrl: './workspace-navigation.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class WorkspaceNavigationComponent {
  readonly toolSearch = input(false);
  readonly searchRequested = output<void>();
  readonly overviewRequested = output<void>();
  protected readonly history = inject(WorkspacePanelHistory, { optional: true });
  protected readonly overviewShortcut = /Mac/i.test(navigator.userAgent) ? 'Meta+Shift+O' : 'Control+Shift+O';
  protected readonly overviewHint = /Mac/i.test(navigator.userAgent) ? 'Overview · ⌘ Shift O' : 'Overview · Ctrl Shift O';
  protected readonly tools = inject(PanelToolIntents);
  protected readonly searchShortcut = /Mac/i.test(navigator.userAgent) ? '⌘ K' : 'Ctrl K';
  private readonly root = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly injector = inject(Injector);
  private readonly destroy = inject(DestroyRef);
  private restoreFocusFrame?: number;
  constructor() {
    this.destroy.onDestroy(() => { if (this.restoreFocusFrame !== undefined) cancelAnimationFrame(this.restoreFocusFrame); });
  }
  protected readonly preferences = inject(SidebarPreferencesService);
  protected readonly store = inject(WorkspaceStore);
  /** Present in the connected workspace; absent where navigation is composed without Leads. */
  protected readonly leads = inject(LeadsWorkspace, { optional: true });
  protected readonly selectedSession = computed(() => this.store.overviewOpen() ? null : this.leads ? this.leads.sidebarSessionId() : this.store.selectedSessionId());
  /** Tasks a lead drives appear under that lead, not in your task list. */
  protected readonly ownTasks = computed(() => this.leads?.ownTasks() ?? this.store.tasks());
  protected readonly leadsShown = computed(() => this.leads?.enabled() === true && !this.store.closed());
  /** Closed leads share the Closed view, behind the same opt-in. */
  protected readonly closedLeadsShown = computed(() => this.leads?.enabled() === true && this.store.closed());
  /**
   * With Leads, Needs you is the one count of what waits on you: your sessions'
   * asks, open decisions and failing leads, each once. Led agents' routed
   * questions are their lead's (plan §3.2, §9.3).
   */
  protected readonly summaryCounts = computed(() => {
    const counts = this.store.counts();
    return this.leadsShown() && this.leads ? { ...counts, attention: this.leads.sidebarNeedsYou().length } : counts;
  });
  // Mount initial history after its first read, then let the outline own exits
  // even when a project switch temporarily has no matching tasks.
  protected readonly taskListMounted = linkedSignal({
    source: () => ({ scope: this.store.scopeId(), closed: this.store.closed(), loading: this.store.loading(), count: this.store.tasks().length }),
    computation: (state, previous): boolean => !state.closed && (!state.loading || state.count > 0 || (previous?.source.scope === state.scope && previous.value)),
  });
  // The main setup surface owns this actionable failure; avoid announcing it twice.
  protected readonly visibleError = computed(() => {
    const issue = this.store.pendingTask()?.setupIssue, error = this.store.error();
    return (issue?.closeFailed || issue?.message === error ? null : error) ?? this.store.resumeError();
  });
  protected readonly label = computed(() => this.store.selectedProject()?.name ?? 'All projects');
  protected readonly projectMark = computed(() => this.store.projects().find(project => project.id === this.store.activeProject()));
  protected async removeSession(intent: { readonly taskId: string; readonly session: TaskSession }, deleting = false): Promise<void> {
    const origin = this.root.ownerDocument.activeElement, scope = this.store.scopeId();
    const removed = await (deleting ? this.store.deleteSession(intent) : this.store.archiveSession(intent));
    if (!removed || this.destroy.destroyed || this.store.scopeId() !== scope) return;
    afterNextRender(() => {
      const document = this.root.ownerDocument;
      if (document.activeElement !== origin && document.activeElement !== document.body) return;
      const taskId = Number(intent.taskId), selected = this.store.selected();
      const row = selected?.taskId === taskId ? this.root.querySelector<HTMLButtonElement>(`[data-task-id="${taskId}"] [data-session-id="${selected.sessionId}"] .select`) : null;
      (row ?? this.root.querySelector<HTMLButtonElement>(`[data-task-id="${taskId}"] header .toggle`))?.focus({ preventScroll: true });
    }, { injector: this.injector });
  }
  protected async restoreSession(intent: { readonly taskId: string; readonly session: TaskSession }): Promise<void> {
    const scope = this.store.scopeId(), origin = this.root.ownerDocument.activeElement;
    await this.store.restoreSession(intent);
    if (this.destroy.destroyed || this.store.scopeId() !== scope || this.store.busy() || this.store.error()) return;
    afterNextRender(() => {
      if (this.restoreFocusFrame !== undefined) cancelAnimationFrame(this.restoreFocusFrame);
      let remainingFrames = 4;
      const focus = () => {
        this.restoreFocusFrame = undefined;
        const document = this.root.ownerDocument;
        if (this.destroy.destroyed || this.store.scopeId() !== scope || (document.activeElement !== origin && document.activeElement !== document.body)) return;
        const rows = this.root.querySelectorAll<HTMLButtonElement>(`[data-task-id="${Number(intent.taskId)}"] ex-working-sessions [data-session-id="${Number(intent.session.id)}"] .select`);
        const row = [...rows].find(row => !row.closest('[inert]'));
        if (row) { row.focus({ preventScroll: true }); return; }
        // ListPresence establishes the new row closed before opening it on the next paint.
        if (remainingFrames-- > 0) this.restoreFocusFrame = requestAnimationFrame(focus);
      };
      focus();
    }, { injector: this.injector });
  }
  protected async moveSession(intent: { readonly taskId: string; readonly sessionId: string; readonly parentSessionId: string | null }): Promise<void> {
    const scope = this.store.scopeId(), origin = this.root.ownerDocument.activeElement;
    await this.store.moveSession(intent);
    if (this.destroy.destroyed || this.store.scopeId() !== scope || this.store.error()) return;
    afterNextRender(() => {
      if (this.restoreFocusFrame !== undefined) cancelAnimationFrame(this.restoreFocusFrame);
      let remainingFrames = 12;
      const focus = () => {
        this.restoreFocusFrame = undefined;
        const document = this.root.ownerDocument;
        if (this.destroy.destroyed || this.store.scopeId() !== scope || (document.activeElement !== origin && document.activeElement !== document.body && !origin?.contains(document.activeElement))) return;
        const rows = this.root.querySelectorAll<HTMLButtonElement>(`[data-task-id="${Number(intent.taskId)}"] [data-session-id="${Number(intent.sessionId)}"] .select`);
        const row = [...rows].find(row => !row.closest('[inert]'));
        if (row) { row.focus({ preventScroll: true }); return; }
        if (remainingFrames-- > 0) this.restoreFocusFrame = requestAnimationFrame(focus);
      };
      focus();
    }, { injector: this.injector });
  }
  protected newWork(): void {
    if (this.leadsShown()) this.leads?.leads.open('start', { mode: 'lead' });
    else void this.store.openNewTask();
  }
  /** A session row always returns the main area to that chat, even when it is already selected. */
  protected selectSession(selection: { readonly taskId: string; readonly sessionId: string }): void {
    this.leads?.leads.closeMain();
    this.store.selectSession(selection);
  }
  protected projectAction(action: ProjectMenuAction): void {
    if (action === 'settings') void this.store.openSettings();
    if (action === 'add-repository') void this.store.openSettings(true);
    if (action === 'closed-tasks') void this.store.showClosed(true);
    if (action === 'archive') void this.store.archiveProject();
    if (action === 'delete') this.store.requestDeleteProject();
  }
}
