import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, computed, inject, input, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import type { LeadOption, LeadQuestion } from '@elevenex/shared';
import { FoldComponent, IconComponent, KbdComponent } from '../ui';
import { LeadReplyComponent } from './lead-reply.component';
import { ArriveDirective } from './lead-travel';
import { LeadStore } from './lead.store';

/** Long enough that a pointer on its way elsewhere does not flicker the plan. */
const POINT = 90;

/** One judgement: why now, and the options on one scale. The Desk and a lead's page show this same thing. */
@Component({
  selector: 'ex-lead-question',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './lead-question.component.html',
  styleUrl: './lead-question.component.css',
  imports: [ArriveDirective, FoldComponent, IconComponent, KbdComponent, LeadReplyComponent],
  host: { '[class.compact]': 'compact()' },
})
export class LeadQuestionComponent {
  protected readonly leads = inject(LeadStore);
  readonly question = input.required<LeadQuestion>();
  /** The size it has beside a plan. */
  readonly compact = input(false);
  protected readonly choice = computed(() => this.question().choice);
  protected readonly evidence = signal(false);
  protected readonly changes = signal(false);
  protected readonly picked = computed(() => this.choice().options[this.leads.pick()]);
  protected readonly asked = computed(() => this.leads.asked().get(this.question().id));
  private readonly root = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private pointing?: ReturnType<typeof setTimeout>;

  constructor() {
    this.leads.keys.pipe(takeUntilDestroyed()).subscribe(event => {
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
