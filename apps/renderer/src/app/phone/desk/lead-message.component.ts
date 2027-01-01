import { ChangeDetectionStrategy, ChangeDetectorRef, Component, ElementRef, computed, inject, input, signal, viewChild } from '@angular/core';
import type { LeadGoal } from '@elevenex/shared';
import { IconComponent } from '../../ui';
import { unread } from '../../leads/goal-view';
import { fits } from './desk-model';
import { messageKey } from './desk-session';
import type { DeskPlan } from './desk-plan';

@Component({
  selector: 'ex-phone-lead-message',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [IconComponent],
  templateUrl: './lead-message.component.html',
  styleUrl: './lead-message.component.css',
})
export class LeadMessageComponent {
  readonly goal = input.required<LeadGoal>();
  readonly plan = input.required<DeskPlan>();
  protected readonly context = computed(() => this.plan().place().context());
  protected readonly key = computed(() => messageKey(this.goal(), this.context()));
  private readonly field = viewChild.required<ElementRef<HTMLTextAreaElement>>('field');
  private readonly changes = inject(ChangeDetectorRef);
  protected readonly text = computed(() => this.plan().desk.draft(this.key()));
  protected readonly composing = signal(false);
  protected readonly invalid = computed(() => !!this.text().trim() && !fits(this.text(), 16000));
  protected readonly target = computed(() => {
    const context = this.context(), proof = this.goal().proof;
    if (!context) return '';
    if (context.kind === 'reply') {
      const row = this.plan().talks().find(talk => talk.id === context.id && unread(talk));
      return row ? 'Reply to “' + (row.text || row.reply).slice(0, 100) + '”' : null;
    }
    return proof && !proof.stale && proof.task === context.task && proof.checkedAt === context.checkedAt &&
      context.candidate === this.goal().candidate && context.candidate === proof.candidate ?
      context.candidate.slice(0, 10) + ' · ' + context.subject : null;
  });
  protected readonly enabled = computed(() => !this.plan().disabled() && !this.goal().paused && this.target() !== null &&
    !this.composing() && !this.invalid() && !!this.text().trim());
  focus(): void {
    // Install the new focus key while the tap can still summon the native keyboard.
    this.changes.detectChanges();
    this.field().nativeElement.focus({ preventScroll: true });
  }
  protected write(value: string): void {
    this.plan().desk.write(this.key(), value, this.context()?.kind !== 'result');
  }
  protected async send(): Promise<void> {
    if (!this.enabled()) return;
    const plan = this.plan(), context = this.context(), value = this.text(), key = this.key(), place = plan.place();
    const sent = await plan.change(this.goal(), { action: 'tell', mode: 'auto', text: value.trim(),
      ...(context?.kind === 'reply' ? { replyTo: context.id } : context ? { candidate: context.candidate } : {}) });
    if (!sent) return;
    plan.desk.clearSent(key, value);
    if (place.context() === context && !plan.desk.draft(key)) place.context.set(null);
  }
  protected shortcut(event: KeyboardEvent): void {
    if (!event.isComposing && event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      void this.send();
    }
  }
}
