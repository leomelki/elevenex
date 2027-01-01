import { ChangeDetectionStrategy, Component, computed, input, linkedSignal, signal } from '@angular/core';
import type { LeadAnswer, LeadGoal, LeadQuestion } from '@elevenex/shared';
import { FittedHighlightDirective, IconComponent, StatusGlyphComponent } from '../../ui';
import { fits, leadKey, permitted } from './desk-model';
import type { DeskPlan } from './desk-plan';
import type { DecisionDraft } from './desk-session';
import { replyKey } from './reply-writing';

@Component({
  selector: 'ex-phone-decision',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FittedHighlightDirective, IconComponent, StatusGlyphComponent],
  templateUrl: './decision.component.html',
  styleUrls: ['./desk-fields.css', './decision.component.css'],
})
export class DecisionComponent {
  readonly plan = input.required<DeskPlan>();
  readonly goal = input.required<LeadGoal>();
  readonly question = input.required<LeadQuestion>();
  protected readonly comparing = signal(false);
  protected readonly composing = signal(false);
  protected readonly modes = ['Note', 'My answer', 'Ask lead'] as const;
  protected readonly choice = computed(() => this.question().choice);
  private readonly key = computed(() => leadKey(this.goal()) + '/question/' + this.question().id);
  protected readonly selected = linkedSignal({
    source: this.key,
    computation: (key): DecisionDraft => this.plan().desk.selections.get(key) ?? { pick: this.choice().recommend, mode: 'Note' },
  });
  protected readonly option = computed(() => this.choice().options[this.selected().pick]);
  private readonly field = computed(() => {
    const { mode, pick } = this.selected();
    if (mode === 'Ask lead' || mode === 'My answer') return replyKey(this.goal(), mode, this.question().id);
    return this.key() + '/' + mode + (mode === 'Note' ? '/' + pick : '');
  });
  protected readonly text = computed(() => this.plan().desk.draft(this.field()));
  protected readonly full = computed(() => this.plan().desk.full(this.field()));
  protected readonly invalid = computed(() => !!this.text().trim() && !fits(this.text(), 4000));
  readonly label = computed(() => {
    switch (this.selected().mode) {
      case 'Ask lead': return 'Ask the lead';
      case 'My answer': return 'Send my answer';
      case 'Delegate': return 'Let the lead decide';
      case 'Note': return this.option() ? 'Use “' + this.option()!.title + '”' : 'Choose an option';
    }
  });
  private readonly answer = computed((): LeadAnswer => {
    const text = this.text().trim();
    switch (this.selected().mode) {
      case 'My answer': return { kind: 'custom', text };
      case 'Delegate': return { kind: 'delegate' };
      default: return { kind: 'option', index: this.selected().pick, ...(text ? { note: text } : {}) };
    }
  });
  protected readonly eligible = computed(() => {
    const detail = this.plan().detail();
    return !!detail && permitted(detail, { action: 'decide', question: this.question().id, answer: this.answer() }, [], false);
  });
  readonly enabled = computed(() => !this.plan().disabled() && !this.goal().paused && !this.composing() && !this.invalid() &&
    (this.selected().mode === 'Ask lead' ? fits(this.text(), 4000) : this.eligible()));

  protected choose(pick: number): void {
    this.select({ pick, mode: 'Note' });
  }
  protected changeMode(mode: DecisionDraft['mode']): void {
    this.select({ ...this.selected(), mode });
  }
  private select(next: DecisionDraft): void {
    this.selected.set(next);
    const drafts = this.plan().desk.selections;
    drafts.set(this.key(), next);
    if (drafts.size > 96) drafts.delete(drafts.keys().next().value!);
  }
  protected write(value: string): void {
    const mode = this.selected().mode;
    this.plan().desk.write(this.field(), value, mode === 'My answer' || mode === 'Ask lead');
  }
  protected affected(task: number) { return this.goal().workers.find(row => row.task === task); }

  async later(): Promise<void> {
    const plan = this.plan(), scope = plan.hub.scope(), route = plan.route();
    if (await plan.change(this.goal(), { action: 'defer', question: this.question().id }) &&
        plan.owns(scope, route)) plan.hub.nav.back();
  }

  async send(): Promise<void> {
    if (!this.enabled()) return;
    const plan = this.plan(), scope = plan.hub.scope(), route = plan.route(), field = this.field(), text = this.text();
    const question = this.question().id, ask = this.selected().mode === 'Ask lead';
    const sent = await plan.change(this.goal(), ask ?
      { action: 'tell', mode: 'auto', question, text: text.trim() } : { action: 'decide', question, answer: this.answer() });
    if (!sent) return;
    plan.desk.clearSent(field, text);
    if (!plan.owns(scope, route)) return;
    if (!ask) plan.hub.nav.back();
  }
}
