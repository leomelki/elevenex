import { ChangeDetectionStrategy, Component, DOCUMENT, computed, inject, linkedSignal, output } from '@angular/core';
import type { TaskArtefactAddress } from '@elevenex/shared';
import { AgentMarkComponent } from '../../src/app/conversation';
import { ButtonComponent, EaseSwapComponent, FlipDirective, IconButtonComponent, IconComponent, StatusGlyphComponent, TickerComponent, TooltipDirective } from '../../src/app/ui';
import { ago } from '../../src/app/leads/lead-view';
import { LeadStore } from '../../src/app/leads/lead.store';
import { DoingLineComponent } from './doing-line.component';
import { GoalRingComponent } from './goal-ring.component';
import { LeadCheckComponent } from './lead-check.component';
import { PHASE_LABELS, working, type LooseEnd } from './lead-next.models';
import { LeadViews, NextLeadStore } from './lead-next.store';
import { LiveClockComponent } from './live-clock.component';

/** The goal itself: what it should do, how much of that is proven, and the one thing to do next. */
@Component({
  selector: 'ex-lead-result', changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AgentMarkComponent, ButtonComponent, DoingLineComponent, EaseSwapComponent, FlipDirective, GoalRingComponent, IconButtonComponent, IconComponent, LeadCheckComponent, LiveClockComponent, StatusGlyphComponent, TickerComponent, TooltipDirective],
  templateUrl: './lead-result.component.html', styleUrl: './lead-result.component.css',
})
export class LeadResultComponent {
  readonly trial = output<TaskArtefactAddress>();
  readonly changes = output<void>();
  protected readonly leads = inject(LeadStore) as NextLeadStore;
  protected readonly views = inject(LeadViews);
  private readonly document = inject(DOCUMENT);
  protected readonly labels = PHASE_LABELS;
  protected readonly ago = ago;
  protected readonly view = this.leads.view;
  protected readonly live = computed(() => working(this.view().phase));
  protected readonly passed = computed(() => this.view().checks.filter(check => check.state === 'passed').length);
  protected readonly opened = linkedSignal<number, string | null>({ source: () => this.view().task, computation: () => null });
  protected readonly order = computed(() => this.view().ends.map(end => end.id).join());
  /** Whoever is closest to the work speaks: an agent on a task before the lead that waits for it. */
  protected readonly doing = computed(() => {
    const goal = this.leads.goal(), live = this.leads.live();
    if (!goal) return null;
    const running = [...goal.workers].reverse().map(worker => live.get(worker.session)).find(row => row?.status === 'running' && row.doing) ?? live.get(goal.session);
    return { harness: running?.harness, text: running?.doing || (this.view().phase === 'planning' ? 'Reading the project' : 'Bringing the work together') };
  });
  protected readonly checker = computed(() => [...this.leads.goal()?.workers ?? []].reverse().find(worker => worker.role === 'verifier' && worker.state === 'checked'));
  protected toggle(id: string): void { this.opened.update(open => open === id ? null : id); }
  /** The next message is about this outcome. The composer says so. */
  protected ask(text: string): void {
    this.leads.about.set(text);
    this.document.querySelector<HTMLTextAreaElement>('ex-session-chat ex-composer textarea')?.focus();
  }
  protected take(end: LooseEnd): void {
    this.views.patch(this.view().task, view => ({ ends: view.ends.map(item => item.id === end.id ? { ...item, taken: true } : item) }));
    this.views.tell(this.view().task, end.ask);
  }
  protected drop(end: LooseEnd): void { this.views.patch(this.view().task, view => ({ ends: view.ends.filter(item => item.id !== end.id) })); }
  protected open(): void { const goal = this.leads.goal(); if (goal) this.trial.emit({ taskId: goal.task, id: 'result', revision: 1 }); }
}
