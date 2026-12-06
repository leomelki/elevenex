import { ChangeDetectionStrategy, Component, computed, input, output, signal } from '@angular/core';
import { EaseSwapComponent, FoldComponent, IconButtonComponent, IconComponent, StatusGlyphComponent } from '../../src/app/ui';
import { AgentMarkComponent } from '../../src/app/conversation/composer/agent-mark.component';
import type { Decision, LeadSummary, LeadTask } from './lead.models';

/**
 * The Tasks side view of a lead: what waits on you first, then every task in
 * plan order (never re-sorted by status) with its agent, what it is doing now
 * or what it reported, and its branch, diff and PR. Message and Stop appear on
 * hover or focus; a message to an agent is also shown to its lead. Take over
 * makes the task yours: it leaves the lead for your Tasks.
 */
@Component({
  selector: 'ex-lead-tasks',
  imports: [EaseSwapComponent, FoldComponent, IconButtonComponent, IconComponent, StatusGlyphComponent, AgentMarkComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './lead-tasks.component.html',
  styleUrl: './lead-tasks.component.css',
})
export class LeadTasksComponent {
  readonly lead = input.required<LeadSummary>();
  readonly decisions = input<readonly Decision[]>([]);
  readonly selectedTask = input<string | null>(null);
  readonly openTask = output<string>();
  readonly openDecision = output<string>();
  readonly messageSent = output<{ readonly taskId: string; readonly text: string }>();
  readonly stop = output<string>();
  readonly takeOver = output<string>();

  protected readonly messaging = signal<string | null>(null);
  protected readonly draft = signal('');
  /** Tasks you took over are yours: they leave the lead's side view. */
  protected readonly shown = computed(() => this.lead().tasks.filter(task => !task.released));
  protected readonly summary = computed(() => {
    const tasks = this.shown().filter(task => !task.planned);
    const working = tasks.filter(task => task.status === 'running' || task.askedLead).length;
    const waiting = tasks.filter(task => task.status === 'attention').length;
    const done = tasks.filter(task => task.status === 'done' || task.status === 'review').length;
    const next = this.shown().length - tasks.length;
    return [waiting && `${waiting} waiting on you`, working && `${working} working`, done && `${done} done`, next && `${next} next`]
      .filter(Boolean).join(' · ') || 'Nothing started yet';
  });

  protected state(task: LeadTask): { readonly label: string; readonly tone: string } {
    if (task.planned) return { label: task.after ? `Up next · ${task.after}` : 'Up next', tone: 'planned' };
    if (task.status === 'attention') return { label: 'Waiting on you', tone: 'attention' };
    if (task.askedLead) return { label: 'Asked the lead', tone: 'lead' };
    if (task.status === 'running') return { label: `Working · ${task.time ?? ''}`, tone: 'running' };
    if (task.status === 'failed') return { label: 'Failed', tone: 'failed' };
    return { label: `Reported · ${task.time ?? ''}`, tone: 'done' };
  }

  protected toggleMessage(taskId: string): void {
    this.messaging.update(current => current === taskId ? null : taskId);
    this.draft.set('');
  }

  protected send(taskId: string): void {
    const text = this.draft().trim();
    if (!text) return;
    this.messageSent.emit({ taskId, text });
    this.messaging.set(null);
    this.draft.set('');
  }

  protected text(event: Event): string { return event.target instanceof HTMLInputElement ? event.target.value : ''; }
}
