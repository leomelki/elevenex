import { DatePipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, inject, output } from '@angular/core';
import type { InboxEvent } from '@elevenex/shared';
import { ButtonComponent, IconComponent } from '../ui';
import { InboxProseComponent, type InboxSource } from './inbox-prose.component';
import { InboxStore } from './inbox.store';

@Component({
  selector: 'ex-inbox-activity',
  imports: [ButtonComponent, DatePipe, IconComponent, InboxProseComponent],
  templateUrl: './inbox-activity.component.html',
  styleUrl: './inbox-activity.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class InboxActivityComponent {
  readonly source = output<InboxSource>();
  readonly result = output<InboxEvent>();
  protected readonly store = inject(InboxStore);
  protected readonly lookup = computed(() => new Map(this.store.events().map(event => [event.id, event])));
  protected readonly names: Readonly<Record<InboxEvent['kind'], string>> = {
    goal: 'Original request', message: 'Question', correction: 'Change requested', reply: 'Reply', activity: 'Activity',
    finding: 'Finding', decision: 'Decision', answer: 'Answer', result: 'Result', control: 'Work controls', recovery: 'Recovery',
  };
}
