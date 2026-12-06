import { ChangeDetectionStrategy, Component, computed, input, output, signal } from '@angular/core';
import { AutoHeightDirective, ButtonComponent, EaseSwapComponent, FoldComponent, IconComponent, StatusGlyphComponent } from '../../src/app/ui';
import { AgentMarkComponent } from '../../src/app/conversation/composer/agent-mark.component';
import { BriefComponent } from './brief.component';
import type { BriefEvidence, Decision, DecisionAnswer } from './lead.models';

const CUSTOM = '\u0000custom';

/**
 * A decision a lead brings you: who asked and what waits on it, the question,
 * its brief, the options (the lead's suggestion marked, never preselected), an
 * optional note, and two ways out: Send, or Let the lead decide. Answered, it
 * eases down to one line wherever it is shown (lead chat, Needs you, the queue).
 */
@Component({
  selector: 'ex-decision-card',
  imports: [AutoHeightDirective, ButtonComponent, EaseSwapComponent, FoldComponent, IconComponent, StatusGlyphComponent, AgentMarkComponent, BriefComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './decision-card.component.html',
  styleUrl: './decision-card.component.css',
  host: { '[class.focus]': "variant() === 'focus'" },
})
export class DecisionCardComponent {
  readonly decision = input.required<Decision>();
  readonly answer = input<DecisionAnswer | null>(null);
  /** `inline` in the lead's chat; `focus` alone in the main area, brief open. */
  readonly variant = input<'inline' | 'focus'>('inline');
  readonly answered = output<DecisionAnswer>();
  readonly openEvidence = output<BriefEvidence>();
  readonly openLead = output<string>();

  protected readonly custom = CUSTOM;
  protected readonly picked = signal<string | null>(null);
  protected readonly customText = signal('');
  protected readonly note = signal('');
  protected readonly remember = signal(false);
  /** The note stays out of the way until you ask for it. */
  protected readonly noting = signal(false);
  protected readonly suggested = computed(() => this.decision().options.find(option => option.suggested)?.label ?? this.decision().options[0]?.label ?? '');
  protected readonly choice = computed(() => {
    const picked = this.picked();
    return picked === CUSTOM ? this.customText().trim() : picked ?? '';
  });
  protected readonly waiting = computed(() => {
    const blocks = this.decision().blocks;
    return blocks ? `${blocks} ${blocks === 1 ? 'agent waits' : 'agents wait'}` : 'Nothing waits on it';
  });

  protected pick(label: string): void { this.picked.set(label); }

  protected keydown(event: KeyboardEvent): void {
    const target = event.target;
    const typing = target instanceof HTMLInputElement && target.type === 'text';
    if (typing && event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); this.send(); return; }
    if (typing || event.metaKey || event.ctrlKey || event.altKey) return;
    const index = Number(event.key) - 1;
    const option = this.decision().options[index];
    if (option) { event.preventDefault(); this.pick(option.label); }
    else if (event.key === 'Enter' && this.choice()) { event.preventDefault(); this.send(); }
    else if (event.key.toLowerCase() === 'l') { event.preventDefault(); this.delegate(); }
  }

  protected send(): void {
    const choice = this.choice();
    if (!choice) return;
    this.answered.emit({ choice, note: this.note().trim(), delegated: false, remember: this.remember() });
  }

  protected delegate(): void {
    this.answered.emit({ choice: this.suggested(), note: this.note().trim(), delegated: true, remember: this.remember() });
  }

  protected focusNote(field: HTMLInputElement): void {
    requestAnimationFrame(() => field.focus());
  }

  protected text(event: Event): string { return event.target instanceof HTMLInputElement ? event.target.value : ''; }
}
