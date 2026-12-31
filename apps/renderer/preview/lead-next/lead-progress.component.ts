import { ChangeDetectionStrategy, Component, computed, inject, linkedSignal, signal } from '@angular/core';
import { AgentMarkComponent } from '../../src/app/conversation';
import { FlipDirective, FoldComponent, IconComponent, TooltipDirective } from '../../src/app/ui';
import { ago, type WorkerMark, type WorkerRow } from '../../src/app/leads/lead-view';
import { LeadStore } from '../../src/app/leads/lead.store';
import { WorkerGlyphComponent } from '../../src/app/leads/worker-glyph.component';
import { DoingLineComponent } from './doing-line.component';
import { stagesOf, working, type MomentKind } from './lead-next.models';
import { LiveClock, NextLeadStore } from './lead-next.store';
import { LiveClockComponent } from './live-clock.component';

const NOW: readonly WorkerMark[] = ['running', 'you', 'yours', 'returned'];
const RECENT = 5;

/** The work behind a goal, as one tool of the side panel: who is at it, what comes next, and how it got here. */
@Component({
  selector: 'ex-lead-progress', changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AgentMarkComponent, DoingLineComponent, FlipDirective, FoldComponent, IconComponent, LiveClockComponent, TooltipDirective, WorkerGlyphComponent],
  templateUrl: './lead-progress.component.html',
  styleUrls: ['../../src/app/leads/lead-scroll.css', './lead-progress.component.css'],
})
export class LeadProgressComponent {
  protected readonly leads = inject(LeadStore) as NextLeadStore;
  protected readonly view = this.leads.view;
  protected readonly live = computed(() => working(this.view().phase));
  protected readonly stages = computed(() => stagesOf(this.view().phase, this.view().checks));
  protected readonly finished = computed(() => this.view().phase === 'ready' || this.view().phase === 'done');
  /** A task that failed and was done again is one task. The story still tells it. */
  protected readonly rows = computed(() => { const gone = new Set(this.view().replaced); return this.leads.rows().filter(row => !gone.has(row.worker.task)); });
  protected readonly now = computed(() => this.rows().filter(row => NOW.includes(row.mark)));
  protected readonly next = computed(() => this.rows().filter(row => row.mark !== 'done' && !NOW.includes(row.mark)));
  protected readonly done = computed(() => this.rows().filter(row => row.mark === 'done'));
  protected readonly order = computed(() => [...this.now(), 0, ...this.next(), 0, ...this.done()].map(row => row === 0 ? '/' : (row as WorkerRow).worker.task).join());
  /** A check that found something is not over: it runs again after the fix. */
  protected readonly again = (row: WorkerRow) => row.mark === 'failed' && row.worker.role === 'verifier';
  protected readonly agents = computed(() => new Set(this.leads.goal()?.workers.map(worker => worker.session)).size + 1);
  protected readonly current = computed(() => this.leads.worker()?.task);
  protected readonly unfolded = linkedSignal<number, boolean>({ source: () => this.view().task, computation: () => false });
  protected readonly whole = signal(false);
  protected readonly moments = computed(() => { const all = this.view().moments; return this.whole() ? all : all.slice(0, RECENT); });
  protected readonly older = computed(() => this.view().moments.length - RECENT);
  protected readonly icons: Readonly<Record<MomentKind, string>> = { plan: 'plan', joined: 'merged', failed: 'x', fixed: 'reset', passed: 'check', asked: 'chat', added: 'plus', done: 'check' };
  /** When an agent began with a task. The engine has it as the time of the assignment. */
  protected startOf(task: number): number { return this.view().started?.[task] ?? this.view().since; }
  private readonly clock = inject(LiveClock);
  /** Read again with the clock, so that an open panel never says “just now” for long. */
  protected ago(at: number): string { return ago(at, this.clock.now()); }
  protected open(task: number | undefined): void { const worker = this.leads.goal()?.workers.find(row => row.task === task); if (worker) void this.leads.open(worker); }
}
