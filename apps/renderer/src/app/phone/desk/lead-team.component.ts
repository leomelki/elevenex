import { ChangeDetectionStrategy, Component, computed, input, signal } from '@angular/core';
import type { LeadGoal, LeadMoment, LeadWorker } from '@elevenex/shared';
import { LiveClockComponent } from '../../leads/live-clock.component';
import { ago, WORKER_LABELS } from '../../leads/lead-view';
import { WorkerGlyphComponent } from '../../leads/worker-glyph.component';
import { ButtonComponent, FoldComponent, IconComponent, StatusGlyphComponent } from '../../ui';
import { canTake, fits, handbackBlock, leadKey, workerGroups } from './desk-model';
import type { DeskPlan } from './desk-plan';

@Component({
  selector: 'ex-phone-lead-team',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [WorkerGlyphComponent, ButtonComponent, FoldComponent, IconComponent, StatusGlyphComponent, LiveClockComponent],
  templateUrl: './lead-team.component.html',
  styleUrls: ['./desk-fields.css', './lead-team.component.css'],
})
export class LeadTeamComponent {
  readonly plan = input.required<DeskPlan>();
  readonly goal = input.required<LeadGoal>();
  protected readonly labels = WORKER_LABELS;
  protected readonly roles = { builder: 'Builder', investigator: 'Investigator', verifier: 'Verifier' };
  protected readonly icons: Record<LeadMoment['kind'], string> = {
    plan: 'plan', joined: 'merged', failed: 'x', fixed: 'reset', passed: 'check', asked: 'chat', added: 'plus',
    done: 'check', pause: 'stop', blocked: 'clock', returned: 'back', decided: 'check', closed: 'archive', reopened: 'reset',
  };
  protected readonly ago = ago;
  protected readonly canTake = canTake;
  protected readonly canGroup = computed(() => new Set(this.goal().workers.map(worker => worker.group.trim())).size > 1);
  protected readonly groups = computed(() => {
    const plan = this.plan();
    return workerGroups(plan.rows(), plan.view().replaced, this.canGroup() && plan.place().byGroup());
  });
  protected readonly more = signal(false);
  protected readonly moments = computed(() => this.plan().view().moments.slice(0, this.more() ? 24 : 5));
  protected readonly expanded = computed(() => this.plan().place().expanded());
  // Keep the outgoing row for Fold, without mounting up to 64 sets of hidden controls.
  protected readonly collapsing = signal<number | null>(null);
  protected readonly worker = computed(() => this.workerFor(this.expanded()));
  protected readonly takeover = signal<{ scope: string; revision: number; worker: LeadWorker } | null>(null);
  protected readonly block = computed(() => {
    const detail = this.plan().detail(), worker = this.worker();
    return detail && worker ? handbackBlock(detail, worker) : '';
  });
  private readonly field = computed(() => {
    const worker = this.worker();
    return worker ? leadKey(this.goal()) + '/handback/' + leadKey(worker) : '';
  });
  protected readonly note = computed(() => this.plan().desk.draft(this.field()));
  protected readonly full = computed(() => this.plan().desk.full(this.field()));
  protected readonly invalid = computed(() => !!this.note().trim() && !fits(this.note(), 4000));
  protected readonly composing = signal(false);

  protected since(session: number): number {
    return this.plan().hub.leads.started()[session] ?? this.plan().detail()?.started?.[session] ?? 0;
  }
  private readonly workers = computed(() => new Map(this.goal().workers.map(worker => [worker.task, worker])));
  protected workerFor(task: number | null): LeadWorker | undefined { return task === null ? undefined : this.workers().get(task); }
  protected toggle(row: LeadWorker): void {
    this.takeover.set(null);
    this.collapsing.set(this.expanded());
    this.plan().place().expanded.set(this.expanded() === row.task ? null : row.task);
  }
  protected prepare(row: LeadWorker): void {
    const scope = this.plan().hub.scope();
    if (scope && canTake(row)) this.takeover.set({ scope, revision: this.goal().revision, worker: row });
  }
  protected take(row: LeadWorker): void {
    const choice = this.takeover();
    if (!choice || choice.scope !== this.plan().hub.scope() || choice.revision !== this.goal().revision ||
        choice.worker.task !== row.task || choice.worker.session !== row.session || this.worker() !== row) return;
    this.takeover.set(null);
    void this.plan().change(this.goal(), { action: 'take', child: row.task });
  }
  protected write(value: string) {
    this.plan().desk.write(this.field(), value);
  }
  protected async handback(row: LeadWorker): Promise<void> {
    const value = this.note(), key = this.field(), plan = this.plan();
    if (this.invalid() || this.composing() || this.worker() !== row || this.block()) return;
    if (await plan.change(this.goal(), { action: 'handback', child: row.task, note: value.trim() })) {
      plan.desk.clearSent(key, value);
    }
  }
}
