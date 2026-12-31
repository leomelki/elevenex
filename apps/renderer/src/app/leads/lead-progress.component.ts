import { ChangeDetectionStrategy, Component, computed, effect, inject, input, linkedSignal, signal } from '@angular/core';
import type { LeadCard, LeadDetail, LeadMoment } from '@elevenex/shared';
import { toSignal } from '@angular/core/rxjs-interop';
import { map, timer } from 'rxjs';
import { AgentMarkComponent } from '../conversation';
import { FlipDirective, FoldComponent, IconComponent, TooltipDirective } from '../ui';
import { ago, workerRow, type WorkerMark, type WorkerRow } from './lead-view';
import { LeadStore } from './lead.store';
import { WorkerGlyphComponent } from './worker-glyph.component';
import { DoingLineComponent } from './doing-line.component';
import { goalView, stagesOf, working } from './goal-view';
import { LiveClockComponent } from './live-clock.component';

const NOW: readonly WorkerMark[] = ['running', 'you', 'yours', 'returned'];
const RECENT = 5;

/** The work behind a goal, as one tool of the side panel: who is at it, what comes next, and how it got here. */
@Component({
  selector: 'ex-lead-progress', changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AgentMarkComponent, DoingLineComponent, FlipDirective, FoldComponent, IconComponent, LiveClockComponent, TooltipDirective, WorkerGlyphComponent],
  templateUrl: './lead-progress.component.html',
  styleUrls: ['./lead-scroll.css', './lead-progress.component.css'],
})
export class LeadProgressComponent {
  readonly card = input.required<LeadCard>();
  protected readonly leads = inject(LeadStore);
  private readonly own = computed(() => this.card().task === this.leads.current()?.task);
  private readonly targetId = computed(() => this.leads.workspace.scopeId() + '/' + this.card().task);
  private readonly pinned = linkedSignal({ source: this.targetId, computation: (): LeadDetail | null => null });
  protected readonly problem = signal('');
  protected readonly goal = computed(() => this.own() ? this.leads.goal() :
    this.pinned()?.goal.task === this.card().task ? this.pinned()?.goal ?? null : null);
  protected readonly view = computed(() => this.own() ? this.leads.view() :
    goalView(this.goal(), !!this.leads.working(this.card()), this.leads.summary(this.card()).since, null, this.card().stopped));
  protected readonly option = computed(() => this.own() ? this.leads.looking() : null);
  private readonly retry = signal(0);

  constructor() {
    // When pinned to a different task the panel follows that goal alone.
    const target = computed(() => this.own() ? null : { task: this.card().task, revision: this.card().revision },
      { equal: (a, b) => a?.task === b?.task && a?.revision === b?.revision });
    effect(onCleanup => {
      const current = target(), scope = this.leads.workspace.scopeId();
      this.retry();
      this.problem.set('');
      if (!current || !scope || this.leads.workspace.offline()) { this.pinned.set(null); return; }
      let active = true;
      void this.leads.readPlan(current.task, true).then(result => {
        if (!active || this.leads.workspace.scopeId() !== scope) return;
        if (result.ok) this.pinned.set(result.value);
        else this.problem.set(result.error.message);
      });
      onCleanup(() => { active = false; });
    });
  }
  protected reload(): void { this.retry.update(value => value + 1); }
  protected readonly live = computed(() => working(this.view().phase));
  protected readonly stages = computed(() => stagesOf(this.view().phase, this.view().checks));
  protected readonly finished = computed(() => this.view().phase === 'ready' || this.view().phase === 'done');
  /** A task that failed and was done again is one task. The story still tells it. */
  protected readonly rows = computed(() => {
    const goal = this.goal();
    if (!goal) return [];
    const hidden = new Set(this.view().replaced);
    const rows = this.own() ? this.leads.rows() : goal.workers.map(w => {
      const live = this.pinned()?.live.find(row => row.session === w.session);
      return workerRow(w, goal, live ? { ...live, status: this.leads.atWork(w.session) ? 'running' : live.status === 'running' ? 'done' : live.status } : undefined);
    });
    return rows.filter(row => !hidden.has(row.worker.task) || row.worker.task === this.current());
  });
  protected readonly now = computed(() => this.rows().filter(row => NOW.includes(row.mark)));
  protected readonly next = computed(() => this.rows().filter(row => row.mark !== 'done' && !NOW.includes(row.mark)));
  protected readonly done = computed(() => this.rows().filter(row => row.mark === 'done'));
  protected readonly order = computed(() => [this.now(), this.next(), this.done()].map(rows => rows.map(row => row.worker.task).join()).join('/'));
  /** A check that found something is not over: it runs again after the fix. */
  protected readonly again = (row: WorkerRow) => row.mark === 'failed' && row.worker.role === 'verifier';
  protected readonly agents = computed(() => new Set(this.goal()?.workers.map(worker => worker.session)).size + 1);
  protected readonly current = computed(() => this.leads.worker()?.task);
  protected readonly unfolded = linkedSignal({ source: this.targetId, computation: () => false });
  protected readonly whole = linkedSignal({ source: this.targetId, computation: () => false });
  protected readonly detail = linkedSignal({ source: this.targetId, computation: (): number | null => null });
  protected readonly moments = computed(() => { const all = this.view().moments; return this.whole() ? all : all.slice(0, RECENT); });
  protected readonly older = computed(() => this.view().moments.length - RECENT);
  protected readonly icons: Readonly<Record<LeadMoment['kind'], string>> = { plan: 'plan', joined: 'merged', failed: 'x', fixed: 'reset', passed: 'check', asked: 'chat', added: 'plus', done: 'check', pause: 'stop', blocked: 'clock', returned: 'back', decided: 'check', closed: 'archive', reopened: 'reset' };
  protected startOf(session: number): number { return this.leads.started()[session] ?? this.pinned()?.started?.[session] ?? 0; }
  private readonly time = toSignal(timer(30000, 30000).pipe(map(() => Date.now())), { initialValue: Date.now() });
  protected ago(at: number): string { return at ? ago(at, this.time()) : ''; }
  protected open(task: number | null): void { const worker = this.goal()?.workers.find(row => row.task === task); if (worker) void this.leads.open(worker); }
}
