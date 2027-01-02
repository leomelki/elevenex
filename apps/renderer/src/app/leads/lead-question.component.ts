import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, computed, inject, input, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NgTemplateOutlet } from '@angular/common';
import type { LeadOption, LeadQuestion } from '@elevenex/shared';
import { FoldComponent, IconComponent, KbdComponent } from '../ui';
import { ArriveDirective } from './lead-travel';
import { LeadStore } from './lead.store';

/** Long enough that a pointer on its way elsewhere does not flicker the plan. */
const POINT = 90;

/** One judgement: why now, and the options on one scale. The Desk and a lead's conversation show this same thing. */
@Component({
  selector: 'ex-lead-question',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './lead-question.component.html',
  styleUrl: './lead-question.component.css',
  imports: [ArriveDirective, FoldComponent, IconComponent, KbdComponent, NgTemplateOutlet],
  host: { '[class.compact]': 'compact()', '[class.pair]': 'compact() && choice().options.length < 3' },
})
export class LeadQuestionComponent {
  protected readonly leads = inject(LeadStore);
  readonly question = input.required<LeadQuestion>();
  /** The size it has over a composer. Whoever shows it there gives it a title. */
  readonly compact = input(false);
  /** Folded, it stays mounted and leaves the keys alone. */
  readonly active = input(true);
  protected readonly choice = computed(() => this.question().choice);
  protected readonly evidence = signal(false);
  protected readonly changes = signal(false);
  protected readonly picked = computed(() => this.choice().options[this.leads.pick()]);
  private readonly root = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private pointing?: ReturnType<typeof setTimeout>;

  constructor() {
    this.leads.keys.pipe(takeUntilDestroyed()).subscribe(event => {
      if (!this.active()) return;
      const digit = /^[1-4]$/.exec(event.key)?.[0], option = digit ? Number(digit) - 1 : -1;
      if (this.choice().options[option]) { event.preventDefault(); this.take(option); }
      else if (event.key.toLowerCase() === 'e') { event.preventDefault(); this.evidence.update(open => !open); }
    });
    inject(DestroyRef).onDestroy(() => { clearTimeout(this.pointing); this.leads.preview.set(null); });
  }

  protected point(option: LeadOption | null): void {
    clearTimeout(this.pointing);
    this.pointing = setTimeout(() => this.leads.preview.set(option), option ? POINT : POINT / 2);
  }
  protected take(option: number): void { this.leads.pick.set(option); }
  /** On the picked option, where Enter takes it and the arrow keys change it. */
  focus(): boolean {
    const option = this.root.querySelector<HTMLElement>('.option[aria-checked="true"]');
    option?.focus({ preventScroll: true });
    return !!option && option === this.root.ownerDocument.activeElement;
  }
  /** Arrow keys move the choice, like in any group of radio buttons. */
  protected move(event: KeyboardEvent): void {
    const by = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0;
    if (!by || event.altKey || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    const count = this.choice().options.length, next = (this.leads.pick() + by + count) % count;
    this.take(next);
    this.root.querySelectorAll<HTMLElement>('.option')[next]?.focus({ preventScroll: true });
  }
  protected wins(measure: number, option: number): boolean { return this.choice().better?.[measure] === option; }
  /** Without a winner named for any measure, nothing is dimmed. */
  protected readonly ranked = computed(() => !!this.choice().better?.some(index => index >= 0));
  protected nameOf(task: number): string { return this.leads.goal()?.workers.find(worker => worker.task === task)?.name ?? 'Another task'; }
}
