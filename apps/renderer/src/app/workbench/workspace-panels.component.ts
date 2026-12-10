import { NgTemplateOutlet } from '@angular/common';
import { TemplateRef, ChangeDetectionStrategy, Component, ElementRef, Injector, OnChanges, SimpleChanges, afterNextRender, afterRenderEffect, computed, contentChild, inject, input, model, output } from '@angular/core';
import { PanelTabsComponent, type PanelTab } from '../tasks';
import { OpensWhenBackComponent } from '../machines';
import { IconButtonComponent, IconComponent } from '../ui';

/** Side-view navigation only. Platform-backed panel contents are a separate slice. */
@Component({
  selector: 'ex-workspace-panels',
  imports: [NgTemplateOutlet, PanelTabsComponent, IconButtonComponent, IconComponent, OpensWhenBackComponent],
  templateUrl: './workspace-panels.component.html',
  styleUrl: './workspace-panels.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(focusin)': 'rememberFocus($event)' },
})
export class WorkspacePanelsComponent implements OnChanges {
  readonly codeActions = input<TemplateRef<unknown> | null>(null);
  readonly codeContent = contentChild('workspaceCode');
  readonly changesContent = contentChild('workspaceChanges');
  readonly terminalContent = contentChild('workspaceTerminal');
  readonly browserContent = contentChild('workspaceBrowser');
  readonly artefactsContent = contentChild('workspaceArtefacts');
  readonly appsContent = contentChild('workspaceApps');
  readonly tasksContent = contentChild('workspaceTasks');
  /** A led task's lead plan (Leads); shown first when supplied. */
  readonly tasksVisible = input(false);
  readonly externalNavigation = input(false);
  /** An all-task collection or a target lookup state occupies the current tool's viewport. */
  readonly overview = input(false);
  readonly appsVisible = input(false);
  readonly artefactsVisible = input(false);
  readonly artefactsUnread = input(false);
  readonly panel = model('changes');
  readonly unreachable = input<string>();
  readonly reconnectRequested = output<void>();
  readonly wide = input(false);
  readonly expandable = input(true);
  readonly closed = output<void>();
  readonly wideChange = output<boolean>();
  protected readonly panels: readonly PanelTab[] = [
    { id: 'tasks', label: 'Tasks', icon: 'lead', panelId: 'workspace-panel-tasks' },
    { id: 'terminal', label: 'Terminal', icon: 'terminal', panelId: 'workspace-panel-terminal' },
    { id: 'changes', label: 'Changes', icon: 'changes', panelId: 'workspace-panel-changes' },
    { id: 'artefacts', label: 'Artefacts', icon: 'layers', panelId: 'workspace-panel-artefacts' },
    { id: 'code', label: 'Code', icon: 'code', panelId: 'workspace-panel-code' },
    { id: 'browser', label: 'Browser', icon: 'globe', panelId: 'workspace-panel-browser' },
    { id: 'apps', label: 'Apps', icon: 'window', panelId: 'workspace-panel-apps' },
  ];
  protected readonly tabs = computed(() => this.panels.filter(tab =>
    (tab.id !== 'apps' || this.appsVisible()) && (tab.id !== 'artefacts' || this.artefactsVisible()) && (tab.id !== 'tasks' || this.tasksVisible()))
    .map(tab => tab.id === 'artefacts' ? { ...tab, badge: this.artefactsUnread() } : tab));
  /** Every panel keeps its section (and content) mounted, except Tasks, which exists only for led tasks. */
  protected readonly sections = computed(() => this.panels.filter(tab => tab.id !== 'tasks' || this.tasksVisible()));
  protected readonly current = computed(() => this.tabs().find(tab => tab.id === this.panel()) ?? this.panels.find(tab => tab.id === 'changes')!);
  private readonly root = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly injector = inject(Injector);
  private lastFocus?: HTMLElement;
  protected rememberFocus(event: FocusEvent): void {
    if (event.target instanceof HTMLElement) this.lastFocus = event.target;
  }
  constructor() {
    afterRenderEffect(() => {
      if (!this.externalNavigation()) return;
      this.panel(); this.overview();
      const previous = this.lastFocus, active = this.root.ownerDocument.activeElement;
      if (!previous || this.root.closest('[inert]') || (active !== previous && active !== this.root.ownerDocument.body)) return;
      if (previous.isConnected && !previous.closest('[hidden], [inert]')) return;
      this.root.querySelector<HTMLElement>('.tool-title')?.focus({ preventScroll: true });
    });
  }

  ngOnChanges(changes: SimpleChanges): void {
    const removed = [
      ...(changes['appsVisible']?.previousValue && !this.appsVisible() ? ['workspace-panel-apps'] : []),
      ...(changes['artefactsVisible']?.previousValue && !this.artefactsVisible() ? ['workspace-panel-artefacts'] : []),
      ...(changes['tasksVisible']?.previousValue && !this.tasksVisible() ? ['workspace-panel-tasks'] : []),
    ];
    if (!removed.length) return;
    const document = this.root.ownerDocument;
    const affected = this.root.querySelectorAll(removed.map(id => `[aria-controls="${id}"], #${id}`).join(','));
    if (![...affected].some(element => element.contains(document.activeElement))) return;
    afterNextRender({ write: () => {
      if (removed.every(id => this.tabs().some(tab => tab.panelId === id))) return;
      if (document.activeElement === document.body || [...affected].some(element => element.contains(document.activeElement))) {
        this.root.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus({ preventScroll: true });
      }
    } }, { injector: this.injector });
  }
}
