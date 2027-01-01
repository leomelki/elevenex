import { ChangeDetectionStrategy, Component, ElementRef, afterRenderEffect, computed, inject, input, linkedSignal, signal } from '@angular/core';
import type { LeadGoal } from '@elevenex/shared';
import { AgentMarkComponent } from '../conversation';
import { FlipDirective, FoldComponent, IconComponent, TickerComponent, TooltipDirective } from '../ui';
import { LeadBarComponent } from './lead-bar.component';
import { WorkerGlyphComponent } from './worker-glyph.component';
import { WORKER_LABELS, barMarks, type WorkerMark, type WorkerRow } from './lead-view';
import { LeadStore } from './lead.store';

type Filter = 'running' | 'waiting';
const WAITING: readonly WorkerMark[] = ['you', 'waiting', 'failed'];

/** Where a goal stands: how far, what done means, and every task with what it does or waits for. */
@Component({
  selector: 'ex-lead-progress',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './lead-progress.component.html',
  styleUrls: ['./lead-scroll.css', './lead-progress.component.css'],
  imports: [AgentMarkComponent, FlipDirective, FoldComponent, IconComponent, LeadBarComponent, TickerComponent, TooltipDirective, WorkerGlyphComponent],
  host: { '[class.previewing]': '!!leads.looking()' },
})
export class LeadProgressComponent {
  readonly goal = input.required<LeadGoal>();
  /** Inside the strip, which already says how far it is. */
  readonly folded = input(false);
  protected readonly leads = inject(LeadStore);
  protected readonly labels = WORKER_LABELS;
  protected readonly rows = this.leads.rows;
  protected readonly bar = computed(() => barMarks(this.rows()));
  protected readonly done = computed(() => this.rows().filter(row => row.mark === 'done'));
  protected readonly running = computed(() => this.rows().filter(row => row.mark === 'running').length);
  protected readonly waiting = computed(() => this.rows().filter(row => WAITING.includes(row.mark)).length);
  protected readonly you = computed(() => this.rows().some(row => row.mark === 'you'));
  /** A filter that has nothing left to show lets go by itself. */
  protected readonly filter = linkedSignal<{ running: number; waiting: number }, Filter | null>({
    source: () => ({ running: this.running(), waiting: this.waiting() }),
    computation: (counts, previous) => previous?.value && counts[previous.value] ? previous.value : null,
  });
  protected readonly groups = computed(() => {
    const filter = this.filter(), groups = new Map<string, WorkerRow[]>();
    for (const row of this.rows()) {
      if (row.mark === 'done' || filter === 'running' && row.mark !== 'running' || filter === 'waiting' && !WAITING.includes(row.mark)) continue;
      const list = groups.get(row.worker.group);
      if (list) list.push(row); else groups.set(row.worker.group, [row]);
    }
    return [...groups].map(([name, rows]) => ({ name, rows }));
  });
  protected readonly order = computed(() => this.groups().map(group => group.name + ':' + group.rows.map(row => row.worker.task).join()).join('|') + this.done().length);
  protected readonly unfolded = signal<boolean | null>(null);
  protected readonly showDone = computed(() => this.unfolded() ?? (this.done().length > 0 && this.done().length === this.rows().length && this.done().length <= 8));
  /** What the last change to the plan touched, lit once. */
  protected readonly changed = linkedSignal<LeadGoal, ReadonlySet<number>>({
    source: this.goal,
    computation: (goal, before) => {
      if (!before || before.source.task !== goal.task) return new Set();
      if (before.source.revision === goal.revision) return before.value;
      return new Set(goal.workers.filter(worker => worker.changed > before.source.revision).map(worker => worker.task));
    },
  });
  protected readonly current = computed(() => this.leads.worker()?.task);
  protected readonly checks = computed(() => {
    const goal = this.goal(), proof = goal.proof;
    return goal.criteria.map((text, index) => {
      const check = proof?.checks.find(item => item.criterion === text) ?? proof?.checks[index];
      return { text, verdict: proof?.stale ? undefined : check?.verdict, said: check?.observation ?? '', stale: !!proof?.stale && !!check };
    });
  });

  constructor() {
    const root = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
    // A change comes into view wherever the list was. Nothing moves while its rows are in sight.
    afterRenderEffect(() => {
      const task = this.current() ?? this.leads.lastChild() ?? this.changed().values().next().value;
      if (task) root.querySelector(`[data-worker="${task}"]`)?.scrollIntoView?.({ block: 'nearest' });
    });
  }
  protected toggle(filter: Filter): void { this.filter.update(now => now === filter ? null : filter); }
}
