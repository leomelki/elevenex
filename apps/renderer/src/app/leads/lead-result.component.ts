import { ChangeDetectionStrategy, Component, computed, effect, inject, linkedSignal, output, signal } from '@angular/core';
import type { LeadImage, TaskArtefactAddress } from '@elevenex/shared';
import { ARTEFACT_CLIENT, safeArtefactImageUrl } from '../artefacts';
import { AgentMarkComponent } from '../conversation';
import { ButtonComponent, EaseSwapComponent, FlipDirective, FoldComponent, IconComponent, StatusGlyphComponent, TooltipDirective } from '../ui';
import { PHASE_LABELS, STEP_LABELS, stepOf, working, type LooseEnd, type Step } from './goal-view';
import { LeadCheckComponent } from './lead-check.component';
import { ago, isPushed, listed, repoOf, repositories } from './lead-view';
import { LeadStore } from './lead.store';

/** Everything about the outcome of a goal: what is proven and how, what changed where, and what is left open. */
@Component({
  selector: 'ex-lead-result', changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AgentMarkComponent, ButtonComponent, EaseSwapComponent, FlipDirective, FoldComponent, IconComponent, LeadCheckComponent, StatusGlyphComponent, TooltipDirective],
  templateUrl: './lead-result.component.html', styleUrl: './lead-result.component.css',
})
export class LeadResultComponent {
  readonly trial = output<TaskArtefactAddress>();
  /** The task whose branch holds the changes to look at. */
  readonly changes = output<number>();
  readonly ask = output<string>();
  readonly stepped = output<Step>();
  protected readonly leads = inject(LeadStore);
  private readonly client = inject(ARTEFACT_CLIENT);
  protected readonly labels = PHASE_LABELS;
  protected readonly steps = STEP_LABELS;
  protected readonly ago = ago;
  protected readonly view = this.leads.view;
  protected readonly live = computed(() => working(this.view().phase));
  /** While agents work, and while a question is open, the line above and the card below say it already. */
  protected readonly speaks = computed(() => !this.live() && this.view().phase !== 'asking');
  protected readonly blocked = computed(() => this.view().phase === 'ready' && !!this.leads.goal()?.question);
  protected readonly step = computed(() => this.blocked() ? null : stepOf(this.view().phase, this.leads.canPush()));
  protected readonly repos = computed(() => {
    const goal = this.leads.goal();
    return repositories(goal).map(row => {
      const joined = goal!.workers.filter(worker => worker.role === 'builder' && worker.state === 'integrated' && repoOf(worker, goal!)?.repo === row.repo);
      return { ...row, says: joined.length ? listed(joined.map(worker => worker.name), 4) : 'Nothing joined yet', pushed: isPushed(row) ? row.published!.remote : '',
        diff: row.task === goal!.task ? this.view().diff : undefined };
    });
  });
  protected readonly brief = linkedSignal({ source: computed(() => this.view().task), computation: () => false });
  protected readonly opened = linkedSignal({
    source: computed(() => [this.leads.workspace.scopeId(), this.view().task, this.leads.goal()?.proof?.task].join('/')),
    computation: (): string | null => null,
  });
  protected readonly order = computed(() => this.view().ends.map(end => end.id).join());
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
