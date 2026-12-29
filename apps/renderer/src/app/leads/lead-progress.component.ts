import { ChangeDetectionStrategy, Component, computed, inject, input, linkedSignal, signal } from '@angular/core';
import type { LeadGoal, LeadWorker } from '@elevenex/shared';
import { ButtonComponent, FoldComponent, IconComponent, StatusGlyphComponent, TooltipDirective, type Status } from '../ui';
import { LeadStore, finished } from './lead.store';

@Component({
  selector:'ex-lead-progress', changeDetection:ChangeDetectionStrategy.OnPush,
  templateUrl:'./lead-progress.component.html', styleUrl:'./lead-progress.component.css',
  imports:[ButtonComponent, FoldComponent, IconComponent, StatusGlyphComponent, TooltipDirective],
})
export class LeadProgressComponent {
  readonly goal = input.required<LeadGoal>();
  protected readonly leads = inject(LeadStore);
  protected readonly filter = signal<'All' | 'Running' | 'Blocked'>('All');
  protected readonly filters = ['All', 'Running', 'Blocked'] as const;
  protected readonly expanded = signal(false);
  protected readonly complete = computed(() => this.goal().workers.filter(finished));
  protected readonly running = computed(() => this.goal().workers.filter(w => this.status(w) === 'running').length);
  protected readonly groups = computed(() => {
    const groups = new Map<string, LeadWorker[]>();
    for (const w of this.goal().workers) {
      if (finished(w)) continue;
      if (this.filter() === 'Running' && this.status(w) !== 'running') continue;
      if (this.filter() === 'Blocked' && !['attention','failed'].includes(this.status(w))) continue;
      const list = groups.get(w.group) ?? [];
      list.push(w);
      groups.set(w.group, list);
    }
    return [...groups].map(([name, workers]) => ({ name, workers }));
  });
  protected readonly updates = linkedSignal<LeadGoal, ReadonlySet<number>>({
    source:this.goal, computation:(goal, prior) => {
      if (!prior || goal.task !== prior.source.task) return new Set();
      if (goal.revision === prior.source.revision) return prior.value;
      return new Set(goal.workers.filter(w => w.changed > prior.source.revision).map(w => w.task));
    },
  });
  protected impact(id:number) { return this.leads.preview()?.impacts.find(i => i.task === id); }
  protected wait(w:LeadWorker) {
    return w.after.map(id => this.goal().workers.find(item => item.task === id)).filter(item => item && !finished(item)).map(item => item?.name).join(', ');
  }
  protected status(w:LeadWorker): Status {
    const live = this.leads.live().get(w.session)?.status;
    if (live === 'waiting' || w.state === 'blocked' || this.wait(w)) return 'attention';
    if (w.state === 'failed' || live === 'failed') return 'failed';
    if (live === 'running') return 'running';
    if (finished(w)) return 'done';
    return w.state === 'returned' ? 'review' : 'queued';
  }
  protected label(w:LeadWorker) {
    if (this.leads.live().get(w.session)?.status === 'waiting') return 'Needs you';
    if (this.status(w) === 'running') return 'Running';
    if (this.wait(w)) return 'Waiting';
    if (w.state === 'held') return 'Yours';
    if (w.state === 'assigned') return this.leads.live().get(w.session)?.status === 'queued' ? 'Queued' : 'Check reply';
    return w.state;
  }
}
