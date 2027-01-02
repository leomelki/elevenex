import { ChangeDetectionStrategy, Component, ElementRef, Injector, afterNextRender, computed, inject, input, linkedSignal, viewChild } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import type { LeadAnswer, LeadQuestion } from '@elevenex/shared';
import { ButtonComponent, EaseSwapComponent, FoldComponent, KbdComponent, KeysPipe } from '../ui';
import { LeadStore } from './lead.store';

/**
 * The answer to the open question, always under it. On the Desk
 * it also holds the field: what is written there asks, adds a condition to the
 * picked option, or is the answer. Enter in a field never takes an option.
 */
@Component({
  selector: 'ex-lead-answer',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './lead-answer.component.html',
  styleUrl: './lead-answer.component.css',
  imports: [ButtonComponent, EaseSwapComponent, FoldComponent, KbdComponent, KeysPipe],
})
export class LeadAnswerComponent {
  protected readonly leads = inject(LeadStore);
  readonly question = input.required<LeadQuestion>();
  /** Beside a conversation its composer is the field. */
  readonly field = input(false);
  /** Folded, it stays mounted and leaves the keys alone. */
  readonly active = input(true);
  protected readonly choice = computed(() => this.question().choice);
  protected readonly option = computed(() => this.choice().options[this.leads.pick()]);
  private readonly key = computed(() => (this.field() ? 'desk-' : 'answer-') + this.question().id);
  protected readonly text = linkedSignal({ source: this.key, computation: key => this.leads.draft(key) });
  protected readonly writing = computed(() => !!this.text().trim());
  /** Over a composer another answer needs a field of its own. */
  protected readonly own = linkedSignal({ source: this.key, computation: () => false });
  protected readonly disabled = computed(() => this.leads.disabled() || !!this.leads.goal()?.paused);
  protected readonly label = computed(() => {
    if (this.field() && this.writing()) return 'Ask the lead';
    if (this.own()) return 'Use my answer';
    return this.option()?.title ?? 'Choose';
  });
  private readonly injector = inject(Injector);
  private readonly editor = viewChild<ElementRef<HTMLTextAreaElement>>('editor');

  constructor() {
    this.leads.keys.pipe(takeUntilDestroyed()).subscribe(event => {
      const key = event.key.toLowerCase();
      if (key === '/' && this.field()) { event.preventDefault(); this.editor()?.nativeElement.focus(); return; }
      if (!this.active() || this.disabled() || event.repeat) return;
      if (key === 'l') { event.preventDefault(); this.later(); }
      else if (key === 'y' && this.choice().delegable) { event.preventDefault(); void this.answer({ kind: 'delegate' }); }
      else if (key === 'enter' && !this.own() && !this.writing()) { event.preventDefault(); this.take(); }
    });
  }

  protected write(text: string): void { this.text.set(text); this.leads.write(this.key(), text); }
  protected main(): void {
    if (this.field() && this.writing()) void this.ask();
    else if (this.own()) void this.answer({ kind: 'custom', text: this.text().trim() });
    else this.take();
  }
  protected take(note = ''): void { void this.answer({ kind: 'option', index: this.leads.pick(), ...(note ? { note } : {}) }); }
  protected later(): void { void this.leads.command({ action: 'defer', question: this.question().id }); }
  protected toggleOwn(): void {
    this.own.update(own => !own);
    // Its fold lets nothing in before it is open.
    if (this.own()) afterNextRender(() => this.editor()?.nativeElement.focus({ preventScroll: true }), { injector: this.injector });
  }
  protected async answer(answer: LeadAnswer): Promise<void> {
    const key = this.key();
    if (this.disabled() || !await this.leads.decide(answer)) return;
    this.leads.write(key, '');
  }
  protected async ask(): Promise<void> {
    const key = this.key(), text = this.text().trim();
    if (this.disabled() || !text || !await this.leads.ask(text)) return;
    if (this.leads.draft(key).trim() === text) this.leads.write(key, '');
    if (this.key() === key && this.text().trim() === text) this.text.set('');
  }
  protected keyed(event: KeyboardEvent): void {
    if (event.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault(); event.stopPropagation();
      if (this.own() && !this.writing()) this.own.set(false);
      this.editor()?.nativeElement.blur();
    } else if (event.key === 'Enter' && !event.shiftKey && this.writing()) {
      event.preventDefault();
      if (this.field() && event.altKey) this.take(this.text().trim());
      else if (!event.altKey) this.main();
    }
  }
}
