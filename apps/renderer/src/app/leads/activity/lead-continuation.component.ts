import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import { ButtonComponent } from '../../ui';
import { MessageComponent } from '../../conversation/chat/message.component';

/**
 * The top of a lead conversation that replaced an earlier one: a divider in
 * place of the hand-over prompt, a way back to the earlier conversation, and
 * what the person wrote, as their ordinary message.
 */
@Component({
  selector: 'ex-lead-continuation',
  imports: [ButtonComponent, MessageComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="divider" role="separator" aria-labelledby="{{ idPrefix() }}-label">
      <span id="{{ idPrefix() }}-label">New conversation</span>
    </div>
    <p class="detail">
      Continued from an earlier conversation with the same plan, tasks and decisions.
      <button exButton variant="ghost" size="sm" type="button" (click)="earlierRequested.emit()">View earlier conversation</button>
    </p>
    @if (note(); as note) {
      <ex-message role="user" [messageId]="idPrefix() + '-note'" [time]="time()" [isNew]="isNew()"><p class="note">{{ note }}</p></ex-message>
    }
  `,
  styles: `
    :host { display: flex; flex-direction: column; gap: var(--space-2); }
    .divider { display: flex; align-items: center; gap: var(--space-3); color: var(--ink-muted); font-size: var(--text-caption-size); font-weight: 600; }
    .divider::before, .divider::after { content: ''; flex: 1; border-top: 1px solid var(--line); }
    .detail { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 0 var(--space-2); margin: 0; color: var(--ink-muted); font-size: var(--text-caption-size); text-align: center; }
    .note { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
  `,
})
export class LeadContinuationComponent {
  readonly note = input<string>();
  readonly time = input('');
  /** Arrived while you watch; history never animates. */
  readonly isNew = input(false);
  readonly idPrefix = input('lead-continuation');
  readonly earlierRequested = output<void>();
}
