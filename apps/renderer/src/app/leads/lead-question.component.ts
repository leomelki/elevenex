import { ChangeDetectionStrategy, Component, computed, inject, input, linkedSignal, signal } from '@angular/core';
import type { LeadAnswer, LeadQuestion } from '@elevenex/shared';
import { ButtonComponent, FoldComponent, IconComponent } from '../ui';
import { LeadStore } from './lead.store';

@Component({
  selector: 'ex-lead-question', changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './lead-question.component.html', styleUrl: './lead-question.component.css',
  imports: [ButtonComponent, FoldComponent, IconComponent],
  host: { '(mouseleave)': 'leads.preview.set(null)', '(focusout)': 'leads.preview.set(null)' },
})
export class LeadQuestionComponent {
  protected readonly leads = inject(LeadStore);
  readonly question = input.required<LeadQuestion>();
  protected readonly choice = computed(() => this.question().choice);
  protected readonly selected = linkedSignal({ source: () => this.question().id, computation: () => this.choice().recommend });
  protected readonly option = computed(() => this.choice().options[this.selected()]);
  protected readonly custom = signal(false);
  protected readonly draft = linkedSignal({ source: () => this.question().id, computation: id => this.leads.draft('answer-' + id) });
  protected readonly disabled = computed(() => this.leads.disabled() || !!this.leads.goal()?.paused);
  protected update(text: string) { this.draft.set(text); this.leads.write('answer-' + this.question().id, text); }
  protected async choose(answer: LeadAnswer) {
    const question = this.question().id;
    const receipt = await this.leads.command({ action: 'decide', question, answer });
    if (receipt) this.leads.write('answer-' + question, '');
  }
  protected affected(task: number) { return this.leads.goal()?.workers.find(w => w.task === task)?.name; }
}
