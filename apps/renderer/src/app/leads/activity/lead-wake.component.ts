import { ChangeDetectionStrategy, Component, input, output, signal } from '@angular/core';
import { ButtonComponent, FoldComponent, IconComponent, StatusGlyphComponent } from '../../ui';
import { AgentMarkComponent } from '../../conversation/agents';
import { TaskPeekDirective, TaskToolActionsComponent, type TaskPeekProvider, type TaskToolRequest } from '../../tasks';
import { MarkdownComponent } from '../../conversation/markdown/markdown.component';
import type { WakeEvent, WakeKind } from './activity.models';

export const WAKE_VERBS: Readonly<Record<WakeKind, string>> = {
  message: 'Messaged lead',
  git: 'Branch update',
  reported: 'Reported',
  asked: 'Asked',
  failed: 'Failed',
  quiet: 'Went quiet',
  long_command: 'Long command',
  you: 'You wrote',
  answered: 'You answered',
  decision: 'You decided',
  adopted: 'Given to the lead',
  released: 'You took it over',
  started: 'Started',
};

const TIME = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });

/**
 * What woke the lead, at the top of a turn you didn't start: one row per
 * event, oldest first, in a quiet well (neither your bubble nor the lead's
 * reply). A row with a report opens in place onto it and Open session.
 */
@Component({
  selector: 'ex-lead-wake',
  imports: [ButtonComponent, FoldComponent, IconComponent, StatusGlyphComponent, AgentMarkComponent, MarkdownComponent, TaskPeekDirective, TaskToolActionsComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './lead-wake.component.html',
  styleUrl: './lead-wake.component.css',
  host: { '[class.is-new]': 'isNew()' },
})
export class LeadWakeComponent {
  readonly events = input.required<readonly WakeEvent[]>();
  /** Arrived while you watch: grows in. History never animates. */
  readonly isNew = input(false);
  /** Inside `LeadActivity`: no well and no overline of its own. */
  readonly bare = input(false);
  /** Distinct per mounted instance. */
  readonly idPrefix = input('wake');
  readonly peek = input<TaskPeekProvider | null>(null);
  readonly toolRequested = output<TaskToolRequest>();
  readonly openSession = output<WakeEvent>();
  protected readonly opened = signal<string | null>(null);
  protected verb(kind: WakeKind): string { return WAKE_VERBS[kind]; }
  protected time(at: number): string { return TIME.format(at); }
  protected toggle(id: string): void { this.opened.update(current => current === id ? null : id); }
}
