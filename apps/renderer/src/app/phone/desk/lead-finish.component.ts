import { ChangeDetectionStrategy, Component, ElementRef, Injector, afterNextRender, computed, inject, input, signal, viewChild } from '@angular/core';
import type { LeadDetail, LeadGoal } from '@elevenex/shared';
import { ButtonComponent, IconComponent } from '../../ui';
import { permitted, publishTarget, sameDecision, verified, type DeskCommand } from './desk-model';
import type { DeskPlan } from './desk-plan';

type FinalCommand = Extract<DeskCommand, { action: 'accept' | 'close' | 'reopen' }>;
interface Decision {
  readonly scope: string;
  readonly detail: LeadDetail;
  readonly command: FinalCommand;
  readonly finished: boolean;
}

@Component({
  selector: 'ex-phone-lead-finish',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ButtonComponent, IconComponent],
  templateUrl: './lead-finish.component.html',
  styleUrls: ['./desk-fields.css', './lead-finish.component.css'],
})
export class LeadFinishComponent {
  readonly plan = input.required<DeskPlan>();
  readonly goal = input.required<LeadGoal>();
  protected readonly decision = signal<Decision | null>(null);
  protected readonly acknowledged = signal(false);
  protected readonly remote = computed(() => {
    const detail = this.plan().detail();
    return detail ? publishTarget(detail) : null;
  });
  protected readonly checked = computed(() => verified(this.goal()));
  protected readonly occupied = computed(() => !!this.plan().running() ||
    this.plan().detail()?.live.some(row => row.status === 'running' || row.status === 'waiting'));
  protected readonly changed = computed(() => {
    const decision = this.decision(), plan = this.plan(), detail = plan.detail();
    return !decision || !detail || decision.scope !== plan.hub.scope() || decision.finished !== plan.finished() ||
      !sameDecision(decision.detail, detail, decision.command) || !permitted(detail, decision.command, [], plan.finished()) ||
      decision.command.action === 'close' && this.occupied();
  });
  private readonly injector = inject(Injector);
  private readonly heading = viewChild<ElementRef<HTMLElement>>('heading');
  private trigger?: HTMLElement;

  protected review(action: FinalCommand['action'], event: Event, remote: string | null = null): void {
    const plan = this.plan(), scope = plan.hub.scope(), detail = plan.detail();
    if (!scope || !detail || plan.disabled()) return;
    const goal = detail.goal, candidate = goal.candidate;
    const command: FinalCommand = action === 'accept' ? { action, candidate } : action === 'reopen' ? { action } :
      { action, remote, candidate, children: goal.workers.map(w => w.task) };
    if (!permitted(detail, command, [], plan.finished())) return;
    this.trigger = event.currentTarget instanceof HTMLElement ? event.currentTarget : undefined;
    this.acknowledged.set(false);
    this.decision.set({ scope, detail, command, finished: plan.finished() });
    afterNextRender(() => {
      const heading = this.heading()?.nativeElement;
      heading?.focus({ preventScroll: true });
      heading?.scrollIntoView?.({ block: 'start' });
    }, { injector: this.injector });
  }

  protected cancel(): void {
    this.decision.set(null);
    const key = this.trigger?.dataset['focus'];
    afterNextRender(() => {
      if (key) this.root.querySelector<HTMLElement>('[data-focus="' + key + '"]')?.focus();
    }, { injector: this.injector });
  }
  private readonly root = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  protected async confirm(): Promise<void> {
    const choice = this.decision(), plan = this.plan(), route = plan.route();
    if (!choice || this.changed() || plan.disabled() ||
        choice.command.action === 'close' && choice.command.remote && !this.acknowledged()) return;
    // Leave no armed confirmation behind after an attempt, including an inconclusive one.
    this.decision.set(null);
    this.acknowledged.set(false);
    const ok = await plan.change(this.goal(), choice.command);
    if (!ok || !plan.owns(choice.scope, route)) return;
    if (choice.command.action === 'close' || choice.command.action === 'reopen') plan.hub.nav.select('desk');
  }
}
