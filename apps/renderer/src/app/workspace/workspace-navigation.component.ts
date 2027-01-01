import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, Injector, afterNextRender, computed, inject, input, linkedSignal, output, signal } from '@angular/core';
import { CdkMenuTrigger } from '@angular/cdk/menu';
import { ProjectMenuComponent, type ProjectMenuAction } from '../projects';
import { ELEVENEX_BRIDGE } from '../backend/backend-client.service';
import { StatusSummaryComponent, TaskGroupComponent, TaskListComponent, type TaskSession } from '../tasks';
import { ButtonComponent, DropdownItemComponent, DropdownMenuComponent, IconButtonComponent, IconComponent, KbdComponent, StatusGlyphComponent, TickerComponent, TooltipDirective } from '../ui';
import { SidebarPreferencesService } from './sidebar-preferences.service';
import { PanelToolIntents } from './panel-tool-intents';
import { LeadStore } from '../leads/lead.store';
import { LeadOutlineComponent } from '../leads/lead-outline.component';
import { WorkspaceStore } from './workspace.store';
import { WorkspacePanelHistory } from './workspace-panel-history';

@Component({
  selector: 'ex-workspace-navigation',
  imports: [LeadOutlineComponent, StatusSummaryComponent, TaskListComponent, TaskGroupComponent, ButtonComponent, DropdownItemComponent, DropdownMenuComponent, IconButtonComponent, IconComponent, KbdComponent, StatusGlyphComponent, TickerComponent, TooltipDirective, CdkMenuTrigger, ProjectMenuComponent],
  templateUrl: './workspace-navigation.component.html',
  styleUrl: './workspace-navigation.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class WorkspaceNavigationComponent {
  readonly toolSearch = input(false);
  /** The projects are there and nothing was started in them. */
  protected readonly bare = computed(() => this.fresh() && !this.store.loading() && !this.store.tasks().length && !this.store.taskPage() && !this.leads?.cards().length);
  /** Nothing was ever started here, so there is nothing to find, filter or go back to. */
  readonly fresh = input(false);
  protected readonly first = computed(() => this.fresh() && !this.store.projects().length && !this.store.closed() && !this.store.error());
  readonly searchRequested = output<void>();
  protected readonly tools = inject(PanelToolIntents);
  protected readonly searchShortcut = /Mac/i.test(navigator.userAgent) ? '⌘ K' : 'Ctrl K';
  private readonly root = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly injector = inject(Injector);
  private readonly destroy = inject(DestroyRef);
  private restoreFocusFrame?: number;
  constructor() {
    this.destroy.onDestroy(() => { if (this.restoreFocusFrame !== undefined) cancelAnimationFrame(this.restoreFocusFrame); clearTimeout(this.copyTimer); });
  }
  protected readonly preferences = inject(SidebarPreferencesService);
  protected readonly store = inject(WorkspaceStore);
  protected readonly leads = inject(LeadStore, { optional: true });
  protected readonly history = inject(WorkspacePanelHistory, { optional: true });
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
  /** Four zeros tell nobody anything. */
  protected readonly counted = computed(() => !!this.store.filter() || Object.values(this.store.counts()).some(count => count > 0));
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
  /** The folder that was copied last, for as long as that is said. */
  protected readonly copiedPath = signal<string | null>(null);
  private copyTimer?: ReturnType<typeof setTimeout>;
  private readonly bridge = inject(ELEVENEX_BRIDGE);
  protected async copyPath(path: string): Promise<void> {
    try { await this.bridge.writeClipboardText(path); }
    catch { this.store.error.set('The folder path could not be copied.'); return; }
    if (this.destroy.destroyed) return;
    this.copiedPath.set(path);
    clearTimeout(this.copyTimer);
    this.copyTimer = setTimeout(() => this.copiedPath.set(null), 1800);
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
  protected projectAction(action: ProjectMenuAction): void {
    if (action === 'settings') void this.store.openSettings();
    if (action === 'add-repository') void this.store.openSettings(true);
    if (action === 'closed-tasks') void this.store.showClosed(true);
    if (action === 'archive') void this.store.archiveProject();
    if (action === 'delete') this.store.requestDeleteProject();
  }
}
