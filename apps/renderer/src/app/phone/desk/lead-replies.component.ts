import { ChangeDetectionStrategy, Component, computed, input, output, signal } from '@angular/core';
import type { LeadGoal, LeadTalk } from '@elevenex/shared';
import { MarkdownComponent } from '../../conversation';
import { unread } from '../../leads/goal-view';
import { LiveClockComponent } from '../../leads/live-clock.component';
import { ago, withoutContext } from '../../leads/lead-view';
import { IconComponent, StatusGlyphComponent } from '../../ui';
import type { DeskPlan } from './desk-plan';
import { LeadQueueComponent } from './lead-queue.component';

@Component({
  selector: 'ex-phone-lead-replies',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [IconComponent, StatusGlyphComponent, MarkdownComponent, LeadQueueComponent, LiveClockComponent],
  templateUrl: './lead-replies.component.html',
  styleUrls: ['./desk-fields.css', './lead-replies.component.css'],
})
export class LeadRepliesComponent {
  readonly plan = input.required<DeskPlan>();
  readonly goal = input.required<LeadGoal>();
  readonly exchangeSelected = output<void>();
  readonly followRequested = output<string>();
  protected readonly withoutContext = withoutContext;
  protected readonly unread = unread;
  protected readonly ago = ago;
  protected readonly copied = signal<string | null>(null);
  protected readonly copyError = signal('');
  protected readonly chosen = computed(() => {
    const plan = this.plan(), talks = plan.talks(), place = plan.place(), context = place.context();
    const id = place.talk() ?? (context?.kind === 'reply' ? context.id : null);
    return talks.find(row => row.id === id) ?? talks.find(unread) ?? talks[0];
  });
  protected readonly others = computed(() => this.plan().talks().filter(row => row.id !== this.chosen()?.id));
  protected readonly children = computed(() => this.goal().workers.filter(row => this.chosen()?.tasks.includes(row.task)));
  protected readonly held = computed(() => this.plan().talks().find(row => row.held && row.state === 'waiting'));
  protected readonly active = computed(() => {
    const context = this.plan().place().context();
    return context?.kind === 'reply' ? context.id : null;
  });
  protected select(row: LeadTalk): void {
    this.plan().place().selectTalk(row.id);
    this.copyError.set('');
    this.copied.set(null);
    this.exchangeSelected.emit();
  }
  protected async read(row: LeadTalk): Promise<void> {
    if (this.active() === row.id) return;
    const plan = this.plan(), place = plan.place();
    if (await plan.change(this.goal(), { action: 'read', prompt: row.id }) && place.talk() === row.id) place.talk.set(null);
  }
  protected async copy(text: string): Promise<void> {
    const row = this.chosen();
    try {
      await navigator.clipboard.writeText(text);
      if (this.plan().current() && this.chosen() === row) this.copied.set(text);
    } catch { if (this.plan().current() && this.chosen() === row) this.copyError.set('Clipboard is unavailable on this phone.'); }
  }
}
