import { ChangeDetectionStrategy, Component, ElementRef, computed, effect, inject, input, output, signal } from '@angular/core';
import { ButtonComponent, IconButtonComponent } from '../../ui';
import { WorkspaceStore } from '../../workspace/workspace.store';
import { PanelToolIntents } from '../../workspace/panel-tool-intents';
import { LeadTasksComponent } from '../lead-tasks.component';
import type { LeadEntryView } from '../lead.models';
import { LeadsWorkspace } from './leads-workspace';
import { leadRowView } from './lead-views';

/**
 * The Tasks side view for the selected lead (plan §4.5). It maps card intents
 * to lead operations; opening a card returns the main area to that agent's chat.
 */
@Component({
  selector: 'ex-lead-panel',
  imports: [LeadTasksComponent, ButtonComponent, IconButtonComponent],
  template: `
    @if (chrome()) { <header><h2>Tasks</h2><ex-icon-button icon="x" label="Close side panel" size="sm" (pressed)="closed.emit()" /></header> }
    @if (lead(); as lead) {
      <ex-lead-tasks [lead]="lead" [entries]="entries()" [loading]="loading()" [selectedTask]="selectedTask()" [messageStates]="leads.messageStates()" [moving]="leads.moving()" [disabled]="!leads.scopeId()" [stoppedTask]="stoppedTask()"
        [peek]="active() ? tools.peek() : null" [pageVersions]="tools.pageVersions()" (toolRequested)="tools.openTask($event, id())"
        [inspect]="inspect()" (openTask)="openCard($event)" (openDecision)="openDecision($event)" (messageRequested)="message($event)"
        (takeOver)="takeOver($event)" (stopRequested)="stop($event)" />
    } @else if (id(); as leadId) {
      @if (leads.detailErrors().get(leadId); as error) {
        <p role="alert">{{ error }}</p>
        <button exButton size="sm" [disabled]="!leads.scopeId()" (click)="leads.loadDetail(leadId, true)">Try again</button>
      } @else if (loading()) {
        <p role="status">Loading tasks…</p>
      }
    }`,
  styles: `
    :host { display: flex; flex-direction: column; height: 100%; min-height: 0; overflow: auto; overscroll-behavior: contain; }
    header { display: flex; align-items: center; gap: var(--space-2); min-height: 47px; padding: 0 var(--space-2) 0 var(--space-4); border-bottom: 1px solid var(--line); }
    h2 { flex: 1; margin: 0; font-size: var(--text-ui-size); font-weight: 600; }`,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class LeadPanelComponent {
  readonly closed = output<void>();
  /** When the panel shows for a led task rather than the lead itself. */
  readonly leadId = input<number | null>(null);
  /** Off when embedded as a tab of the workspace panels, which own the header. */
  readonly chrome = input(true);
  readonly active = input(true);
  readonly inspect = input(false);
  readonly inspectedTaskId = input<number | null>(null);
  readonly taskInspected = output<number>();
  protected readonly model = inject(LeadsWorkspace);
  protected readonly tools = inject(PanelToolIntents);
  protected readonly leads = this.model.leads;
  private readonly workspace = inject(WorkspaceStore);
  private readonly root = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  protected readonly id = computed(() => this.leadId() ?? this.leads.selectedLeadId());
  protected readonly lead = computed(() => {
    const id = this.id();
    if (id === null) return null;
    const row = this.model.rows().find(item => item.id === String(id));
    if (row) return row;
    // Direct links can open a plan well beyond the current sidebar page.
    const detail = this.leads.details().get(id);
    return detail && detail.state !== 'closed' ? leadRowView(detail, detail, this.workspace.projects(), {
      tasks: this.model.ledTasks(), facts: this.workspace.sessionFacts(), now: this.model.now(),
    }, this.model.decisions.visibleCount(id, detail.openDecisions)) : null;
  });
  protected readonly entries = computed<readonly LeadEntryView[]>(() => this.lead()?.entries ?? []);
  /** Entries come with the lead's detail; until it arrives the plan is unknown, not empty. */
  protected readonly loading = computed(() => {
    const id = this.id();
    return id !== null && !this.leads.details().has(id) && !this.leads.detailErrors().has(id);
  });

  constructor() {
    // The panel can show a lead the sidebar keeps folded (the queue's current decision); it keeps that detail loaded while shown.
    effect(onCleanup => {
      const id = this.id();
      if (id !== null && this.active()) onCleanup(this.leads.watchDetail(id));
    });
  }
  protected readonly selectedTask = computed(() => {
    if (this.inspect()) return this.inspectedTaskId() === null ? null : String(this.inspectedTaskId());
    const task = this.workspace.taskSelection();
    return task && !this.leads.main() ? String(task.taskId) : null;
  });

  protected openCard(taskId: string): void {
    if (this.inspect()) this.taskInspected.emit(Number(taskId));
    else void this.openTask(taskId);
  }

  protected async openTask(taskId: string): Promise<void> {
    const task = this.model.ledTasks().get(taskId), session = task?.sessions.find(item => !item.local && item.kind !== 'native-agent' && !item.parentId) ?? task?.sessions[0];
    const detail = this.leads.details().get(this.id() ?? -1);
    const agent = detail?.entries.find(entry => String(entry.taskId) === taskId)?.agentSessionId;
    const scope = this.workspace.scopeId(), sessionId = agent ?? (session ? Number(session.id) : null);
    if (!scope || !sessionId) return;
    if (task?.sessions.some(item => item.id === String(sessionId))) {
      this.leads.closeMain();
      this.workspace.selectSession({ taskId, sessionId: String(sessionId) });
      return;
    }
    const view = this.leads.viewing();
    const opened = await this.workspace.openSession(scope, { taskId: Number(taskId), sessionId, projectId: detail?.projectId });
    if (opened && this.leads.viewing() === view) this.leads.closeMain();
  }

  protected openDecision(entryKey: string): void {
    const detail = this.leads.details().get(this.id() ?? -1), entry = detail?.entries.find(item => item.entryKey === entryKey);
    if (!detail || !entry) return;
    const decision = this.model.decisions.forLead(detail.id).find(item => item.leadId === detail.id &&
      (item.entryId === entry.id || (entry.taskId !== null && item.taskId === entry.taskId)));
    if (decision) this.leads.open('queue', { key: `decision:${decision.id}` });
    else if (entry.taskId !== null) void this.openTask(String(entry.taskId));
  }

  private readonly stopped = signal<{ id: number; task: string } | null>(null);
  protected readonly stoppedTask = computed(() => {
    const stopped = this.stopped();
    return stopped && stopped.id === this.id() ? stopped.task : null;
  });

  protected message(intent: { readonly taskId: string; readonly text: string }): void {
    const id = this.id();
    this.stopped.set(null);
    if (id) void this.leads.messageAgent(Number(intent.taskId), intent.text, id);
  }
  protected async stop(taskId: string): Promise<void> {
    const id = this.id();
    this.stopped.set(null);
    if (id && await this.leads.stopAgent(Number(taskId), id) && this.id() === id)
      this.stopped.set({ id, task: taskId });
  }

  protected async takeOver(taskId: string): Promise<void> {
    const row = this.lead(), task = this.model.ledTasks().get(taskId);
    if (!row || Number(row.id) !== this.id()) return;
    const index = this.entries().findIndex(entry => entry.taskId === taskId);
    const moved = await this.leads.releaseTask(Number(taskId), {
      task: task?.title ?? this.entries()[index]?.title ?? 'This task', lead: row.title,
    }, Number(row.id));
    if (!moved || !this.active() || this.id() !== Number(row.id)) return;
    // Focus moves to the next card, never to <body> (plan §4.12).
    requestAnimationFrame(() => {
      const cards = [...this.root.querySelectorAll<HTMLElement>('ex-lead-tasks [data-entry-key] button, ex-lead-tasks [tabindex="0"]')];
      (cards[Math.min(index, cards.length - 1)] ?? this.root.querySelector<HTMLElement>('header ex-icon-button button'))?.focus({ preventScroll: true });
    });
  }
}
