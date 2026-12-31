import { DestroyRef, Injectable, computed, inject, linkedSignal, signal } from '@angular/core';
import type { LeadGoal } from '@elevenex/shared';
import { LeadStore, type LeadTab } from '../../src/app/leads/lead.store';
import { aboutQuestion, aboutResult } from '../../src/app/leads/lead-view';
import type { GoalView, Talk } from './lead-next.models';

/** The receipt of a closed goal. */
export const CLOSED = 'closed';
const EMPTY: GoalView = { task: 0, phase: 'planning', headline: '', checks: [], ends: [], moments: [], since: 0 };

/** The additive fields and what is being said to leads. The fixture writes here what the engine would send. */
@Injectable({ providedIn: 'root' })
export class LeadViews {
  readonly goals = signal<ReadonlyMap<number, GoalView>>(new Map());
  readonly talks = signal<readonly Talk[]>([]);
  /** Set by the fixture: tell a lead something from anywhere. */
  tell: (goal: number, text: string) => void = () => undefined;
  accept: (goal: number) => void = () => undefined;
  close: (goal: number) => void = () => undefined;
  reopen: () => void = () => undefined;
  of(task: number | undefined): GoalView { return (task === undefined ? undefined : this.goals().get(task)) ?? EMPTY; }
  patch(task: number, change: Partial<GoalView> | ((view: GoalView) => Partial<GoalView>)): void {
    this.goals.update(all => {
      const view = all.get(task) ?? { ...EMPTY, task };
      return new Map(all).set(task, { ...view, ...(typeof change === 'function' ? change(view) : change) });
    });
  }
  talk(id: number, change: Partial<Talk>): void { this.talks.update(all => all.map(talk => talk.id === id ? { ...talk, ...change } : talk)); }
  /** Read, or about to be: it leaves the Desk. */
  see(goal: number): void { if (this.talks().some(talk => talk.goal === goal && !talk.seen)) this.talks.update(all => all.map(talk => talk.goal === goal ? { ...talk, seen: true } : talk)); }
  /** What was last said to a lead. */
  latest(goal: number | undefined): Talk | undefined { return this.talks().filter(talk => talk.goal === goal).at(-1); }
  readonly unread = computed(() => this.talks().filter(talk => !talk.seen));
}

/** One clock for everything that counts seconds on the screen. */
@Injectable({ providedIn: 'root' })
export class LiveClock {
  readonly now = signal(Date.now());
  constructor() {
    const timer = setInterval(() => this.now.set(Date.now()), 1000);
    inject(DestroyRef).onDestroy(() => clearInterval(timer));
  }
}

/** The production store. Only what a goal opens on and what the composer is about change. */
@Injectable()
export class NextLeadStore extends LeadStore {
  private readonly views = inject(LeadViews);
  readonly view = computed(() => this.views.of(this.current()?.task));
  /** One outcome the next message is about. */
  readonly about = linkedSignal<number | undefined, string | null>({ source: () => this.current()?.task, computation: () => null });
  /** Closing a goal can be taken back from the same receipt as an answer. */
  override async undoAnswer(): Promise<void> {
    if (this.answered()?.question !== CLOSED) return super.undoAnswer();
    this.answered.set(null);
    this.views.reopen();
  }
  override readonly tab = linkedSignal<LeadGoal | null, LeadTab>({
    source: this.goal,
    computation: (goal, previous) => goal && goal.task === previous?.source?.task && (previous.value !== 'Question' || goal.question)
      ? previous.value : goal?.question ? 'Question' : 'Result',
  });
  override readonly context = computed(() => {
    const goal = this.goal(), about = this.about();
    if (!goal || !this.lead()) return '';
    if (about) return aboutQuestion(about);
    if (this.tab() === 'Question' && goal.question) return aboutQuestion(goal.question.choice.title);
    return this.tab() === 'Result' && this.view().phase === 'ready' ? aboutResult(goal.candidate) : '';
  });
}
