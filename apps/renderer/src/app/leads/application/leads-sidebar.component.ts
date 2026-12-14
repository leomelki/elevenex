import { ChangeDetectionStrategy, Component, ElementRef, computed, inject } from '@angular/core';
import { PanelToolIntents } from '../../workspace/panel-tool-intents';
import { WorkspaceStore } from '../../workspace/workspace.store';
import { SidebarPreferencesService } from '../../workspace/sidebar-preferences.service';
import { NeedsYouListComponent } from '../decisions/needs-you-list.component';
import type { NeedsYouItem } from '../decisions/needs-you';
import { LeadOutlineComponent } from '../lead-outline.component';
import { ButtonComponent } from '../../ui';
import { LeadsWorkspace } from './leads-workspace';

/**
 * Sidebar composition for Leads: the Needs you list, then the LEADS section.
 * Presentational children receive readonly views; this container maps their
 * intents to the workspace and lead stores.
 */
@Component({
  selector: 'ex-leads-sidebar',
  imports: [NeedsYouListComponent, LeadOutlineComponent, ButtonComponent],
  templateUrl: './leads-sidebar.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'leads-sidebar' },
})
export class LeadsSidebarComponent {
  protected readonly tools = inject(PanelToolIntents);
  protected readonly model = inject(LeadsWorkspace);
  protected readonly leads = this.model.leads;
  protected readonly store = inject(WorkspaceStore);
  protected readonly preferences = inject(SidebarPreferencesService);
  private readonly root = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  protected readonly selectedLead = computed(() => { const id = this.leads.selectedLeadId(); return this.store.overviewOpen() || id === null ? null : String(id); });
  protected readonly selectedSession = this.model.sidebarSessionId;
  protected readonly selectedTask = computed(() => {
    if (this.selectedSession() === null) return null;
    const task = this.store.taskSelection();
    return task && this.model.ledTasks().has(String(task.taskId)) ? String(task.taskId) : null;
  });
  protected readonly queueKey = computed(() => { const view = this.leads.main(); return view?.kind === 'queue' ? view.key : null; });
  /** While a lead's session is open, the outline reveals its row in place. */
  protected readonly reveal = computed(() => { const id = this.selectedTask() && this.selectedSession(); return id ? { sessionId: id } : null; });

  protected openItem(item: NeedsYouItem): void {
    // Your own session's question card is already answerable in its chat.
    if (item.kind === 'session') { this.selectSession({ taskId: item.taskId, sessionId: item.session.id }); return; }
    if (item.kind === 'stuck') { this.leads.open('lead', { leadId: Number(item.stuck.lead.id) }); return; }
    this.leads.open('queue', { key: item.key });
  }

  /** The last Needs you row folded out: focus the next section, never <body> (plan §4.12). */
  protected focusNextSection(): void {
    requestAnimationFrame(() => {
      const next = this.root.querySelector<HTMLElement>('ex-lead-outline button') ?? this.root.closest('.sidebar')?.querySelector<HTMLElement>('ex-task-list button');
      next?.focus({ preventScroll: true });
    });
  }

  protected openLead(leadId: string): void { this.leads.open('lead', { leadId: Number(leadId) }); }

  protected selectSession(selection: { readonly taskId: string; readonly sessionId: string }): void {
    this.leads.closeMain();
    this.store.selectSession(selection);
  }
}
