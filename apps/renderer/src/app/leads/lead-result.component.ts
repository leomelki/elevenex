import { ChangeDetectionStrategy, Component, computed, effect, inject, linkedSignal, output, signal } from '@angular/core';
import type { LeadImage, TaskArtefactAddress } from '@elevenex/shared';
import { ARTEFACT_CLIENT, safeArtefactImageUrl } from '../artefacts';
import { AgentMarkComponent } from '../conversation';
import { ButtonComponent, EaseSwapComponent, FlipDirective, IconComponent, StatusGlyphComponent, TickerComponent, TooltipDirective } from '../ui';
import { DoingLineComponent } from './doing-line.component';
import { GoalRingComponent } from './goal-ring.component';
import { PHASE_LABELS, working, type LooseEnd } from './goal-view';
import { LeadCheckComponent } from './lead-check.component';
import { ago } from './lead-view';
import { LeadStore } from './lead.store';
import { LiveClockComponent } from './live-clock.component';

@Component({
  selector: 'ex-lead-result', changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AgentMarkComponent, ButtonComponent, DoingLineComponent, EaseSwapComponent, FlipDirective, GoalRingComponent, IconComponent, LeadCheckComponent, LiveClockComponent, StatusGlyphComponent, TickerComponent, TooltipDirective],
  templateUrl: './lead-result.component.html', styleUrl: './lead-result.component.css',
})
export class LeadResultComponent {
  readonly trial = output<TaskArtefactAddress>();
  readonly changes = output<void>();
  readonly ask = output<string>();
  readonly closeGoal = output<void>();
  protected readonly leads = inject(LeadStore);
  private readonly client = inject(ARTEFACT_CLIENT);
  protected readonly labels = PHASE_LABELS;
  protected readonly ago = ago;
  protected readonly view = this.leads.view;
  protected readonly live = computed(() => working(this.view().phase));
  protected readonly passed = computed(() => this.view().checks.filter(check => check.state === 'passed').length);
  protected readonly opened = linkedSignal({
    source: computed(() => [this.leads.workspace.scopeId(), this.view().task, this.leads.goal()?.proof?.task].join('/')),
    computation: (): string | null => null,
  });
  protected readonly order = computed(() => this.view().ends.map(end => end.id).join());
  protected readonly doing = computed(() => {
    const goal = this.leads.goal(), live = this.leads.live();
    if (!goal) return null;
    const owner = [...goal.workers].reverse().find(worker => live.get(worker.session)?.status === 'running');
    const running = live.get(owner?.session ?? goal.session);
    return { harness: running?.harness, text: running?.doing || owner?.note || goal.next || 'Working on the goal' };
  });
  protected readonly checker = computed(() => this.leads.goal()?.proof);
  protected readonly pictures = signal<ReadonlyMap<string, string>>(new Map());
  protected readonly disabled = computed(() => this.leads.disabled() || !!this.leads.goal()?.paused);
  private readonly requested = linkedSignal({
    source: computed(() => [this.leads.workspace.scopeId(), this.view().task, this.checker()?.candidate, this.checker()?.checkedAt].join('/')),
    computation: () => new Set<string>(),
  });
  protected readonly taken = this.requested.asReadonly();

  // A collapsed proof never downloads an image. Keep the four possible leases
  // only for this check and reject images from any other task or revision.
  constructor() {
    const images = computed(() => {
      const proof = this.view().checks.find(c => c.id === this.opened())?.proof;
      return proof?.kind === 'shots' ? proof.shots : [];
    }, { equal: (a, b) => a.length === b.length && a.every((s, i) => s.id === b[i]?.id && s.version === b[i]?.version) });
    const owner = computed(() => this.checker()?.task);
    effect(onCleanup => {
      const scope = this.leads.workspace.scopeId(), taskId = owner(), shots = images();
      this.pictures.set(new Map());
      if (!scope || !taskId || this.leads.workspace.offline() || !shots.length) return;
      let active = true;
      const requests = shots.map(({ id, version }) => {
        const request = crypto.randomUUID();
        void this.client.taskArtefactOpen(scope, { taskId, id, revision: version }, request).then(response => {
          if (!active || !response.ok || this.leads.workspace.scopeId() !== scope) return;
          const { artefact, payload } = response.value;
          if (artefact.taskId !== taskId || artefact.id !== id || artefact.revision !== version || payload.kind !== 'image') return;
          const url = safeArtefactImageUrl(payload.url);
          if (url) this.pictures.update(known => new Map(known).set(id + '@' + version, url));
        }).catch(() => undefined); // The revision link still opens the viewer with its own retry.
        return request;
      });
      onCleanup(() => {
        active = false;
        for (const id of requests) void this.client.taskArtefactRelease(scope, id).catch(() => undefined);
      });
    });
  }

  protected toggle(id: string): void { this.opened.update(open => open === id ? null : id); }
  protected async take(end: LooseEnd): Promise<void> {
    const goal = this.leads.goal(), scope = this.leads.workspace.scopeId();
    if (!goal?.proof || this.taken().has(end.id)) return;
    if (await this.leads.tell(goal, end.ask, { candidate: goal.proof.candidate }) && this.leads.workspace.scopeId() === scope &&
        this.view().task === goal.task && this.checker()?.candidate === goal.proof.candidate && this.checker()?.checkedAt === goal.proof.checkedAt)
      this.requested.update(previous => new Set(previous).add(end.id));
  }
  protected picture(image: LeadImage): void {
    const proof = this.checker();
    if (proof) this.trial.emit({ taskId: proof.task, id: image.id, revision: image.version });
  }
}
