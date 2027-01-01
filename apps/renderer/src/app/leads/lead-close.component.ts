import { ChangeDetectionStrategy, Component, computed, inject, linkedSignal } from '@angular/core';
import type { LeadGoal } from '@elevenex/shared';
import { ButtonComponent, IconComponent, ModalLayerComponent, SwitchComponent } from '../ui';
import { isPushed, repositories } from './lead-view';
import { LeadStore } from './lead.store';

/** One repository as it was when the person was asked. */
interface Place {
  readonly repo: number;
  readonly name: string;
  readonly branch: string;
  readonly candidate: string;
  /** Where it can go. Nowhere when it was pushed already. */
  readonly remote: string | null;
  readonly pushed: string | null;
}
interface Choice { readonly goal: LeadGoal; readonly places: readonly Place[]; readonly push: ReadonlySet<number> }

/** Asks once before a goal closes, and says for every repository whether its work is pushed or stays here. */
@Component({
  selector: 'ex-lead-close', changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ButtonComponent, IconComponent, ModalLayerComponent, SwitchComponent],
  templateUrl: './lead-close.component.html', styleUrl: './lead-close.component.css',
})
export class LeadCloseComponent {
  protected readonly leads = inject(LeadStore);
  private readonly goalId = computed(() => this.leads.lead() ? this.leads.workspace.scopeId() + '/' + this.leads.view().task : null);
  protected readonly choice = linkedSignal({ source: this.goalId, computation: (): Choice | null => null });
  /** Kept while the dialog leaves. */
  protected readonly shown = linkedSignal<Choice | null, Choice | null>({ source: this.choice, computation: (next, previous) => next ?? previous?.value ?? null });
  protected readonly pushes = computed(() => !!this.shown()?.places.some(place => this.target(place)));
  protected readonly published = computed(() => !!this.shown()?.places.some(place => place.pushed));
  protected readonly changed = computed(() => {
    const choice = this.choice(), now = this.leads.goal();
    return !!choice && (choice.goal.revision !== now?.revision || !this.same(choice, now) || !!now.proof?.stale ||
      this.places(now).some((place, index) => this.target(choice.places[index]!) && place.remote !== choice.places[index]!.remote));
  });

  ask(goal: LeadGoal, push: boolean): void {
    const places = this.places(goal);
    this.choice.set({ goal, places, push: new Set(push ? places.filter(place => place.remote).map(place => place.repo) : []) });
  }
  protected cancel(): void { this.choice.set(null); }
  protected set(place: Place, push: boolean): void {
    const choice = this.choice();
    if (!choice || this.leads.busy()) return;
    const next = new Set(choice.push);
    if (push) next.add(place.repo); else next.delete(place.repo);
    this.choice.set({ ...choice, push: next });
  }
  protected target(place: Place): string | null { return this.shown()?.push.has(place.repo) ? place.remote : null; }

  protected async close(): Promise<void> {
    const choice = this.choice();
    if (!choice || this.leads.disabled() || this.changed()) return;
    const { goal, places } = choice, [home, ...others] = places;
    const closed = await this.leads.command({ action: 'close', candidate: goal.candidate, remote: this.target(home!), children: goal.workers.map(worker => worker.task),
      ...(others.length ? { remotes: others.flatMap(place => { const remote = this.target(place); return remote ? [{ repo: place.repo, remote }] : []; }) } : {}) }, goal);
    if (this.choice() !== choice) return;
    if (closed) { this.choice.set(null); return; }
    // A push can stop half way, which changes the goal. As long as every commit is the one that
    // was agreed to, the person can go on from here and sees what has been pushed.
    const now = this.leads.goal();
    if (now && this.same(choice, now)) this.choice.set({ goal: now, places: this.places(now), push: choice.push });
  }

  private places(goal: LeadGoal): readonly Place[] {
    const many = repositories(goal), remotes = this.leads.remotes();
    if (!many.length) return [{ repo: 0, name: goal.title, branch: goal.branch, candidate: goal.candidate, remote: this.leads.remote(), pushed: isPushed(goal) ? goal.published!.remote : null }];
    return many.map(row => {
      const pushed = isPushed(row) ? row.published!.remote : null;
      return { repo: row.repo, name: row.name, branch: row.branch, candidate: row.candidate, pushed, remote: pushed ? null : remotes.get(row.repo) ?? null };
    });
  }
  /** The same work: every commit, and the same tasks to close. */
  private same(choice: Choice, now: LeadGoal): boolean {
    const places = this.places(now);
    return choice.goal.task === now.task && places.length === choice.places.length &&
      places.every((place, index) => place.repo === choice.places[index]!.repo && place.candidate === choice.places[index]!.candidate) &&
      now.workers.map(worker => worker.task).join() === choice.goal.workers.map(worker => worker.task).join();
  }
}
