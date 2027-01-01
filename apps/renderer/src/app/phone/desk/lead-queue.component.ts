import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, input, signal } from '@angular/core';
import type { LeadGoal, LeadTalk, SessionChatState } from '@elevenex/shared';
import { ButtonComponent, IconComponent } from '../../ui';
import type { DeskPlan } from './desk-plan';

interface QueueReview {
  readonly scope: string;
  readonly revision: number;
  readonly id: string;
  readonly reason: NonNullable<SessionChatState['queueHeld']>;
  readonly rows: SessionChatState['queue'];
}

/** Resuming acts on the entire chat queue. Read it again at confirmation and refuse changed or partial lists. */
@Component({
  selector: 'ex-phone-lead-queue',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ButtonComponent, IconComponent],
  templateUrl: './lead-queue.component.html',
  styleUrls: ['./desk-fields.css'],
})
export class LeadQueueComponent {
  readonly plan = input.required<DeskPlan>();
  readonly goal = input.required<LeadGoal>();
  readonly talk = input.required<LeadTalk>();
  protected readonly review = signal<QueueReview | null>(null);
  protected readonly loading = signal(false);
  protected readonly issue = signal('');
  protected readonly disabled = computed(() => this.plan().disabled() || this.goal().paused || this.goal().closed ||
    this.plan().finished() || this.loading());
  private readonly destroy = inject(DestroyRef);
  private cancel?: () => void;

  constructor() { this.destroy.onDestroy(() => this.cancel?.()); }

  private async readQueue(scope: string, id: string): Promise<QueueReview | null> {
    const plan = this.plan(), goal = this.goal(), requestId = crypto.randomUUID();
    this.cancel = () => void plan.hub.api.sessionChatCancel(scope, requestId);
    const result = await plan.hub.api.sessionChatRead(scope, { taskId: goal.task, sessionId: goal.session, requestId });
    this.cancel = undefined;
    if (this.destroy.destroyed || !plan.current() || plan.hub.scope() !== scope || goal.revision !== this.goal().revision ||
        id !== this.talk().id || !this.talk().held) return null;
    if (!result.ok) { this.issue.set(result.error.message); return null; }
    const { state, taskId, sessionId } = result.value;
    if (taskId !== goal.task || sessionId !== goal.session || !state.queueHeld || state.queue.length >= 50 ||
        state.permission || state.question || state.phase === 'running' || state.phase === 'waiting' ||
        !state.queue.some(row => row.id === id)) {
      this.issue.set('Review the current queue and any waiting requests in the conversation.');
      return null;
    }
    return { scope, revision: goal.revision, id, rows: state.queue, reason: state.queueHeld };
  }

  protected async inspect(): Promise<void> {
    const scope = this.plan().hub.scope(), id = this.talk().id;
    if (!scope || this.disabled()) return;
    this.loading.set(true);
    this.issue.set('');
    try {
      this.review.set(await this.readQueue(scope, id));
    } finally { this.loading.set(false); }
  }

  protected async resume(): Promise<void> {
    const plan = this.plan(), review = this.review(), goal = this.goal();
    if (!review || this.disabled() || review.scope !== plan.hub.scope() || review.id !== this.talk().id ||
        review.revision !== goal.revision) return;
    this.review.set(null);
    await plan.desk.run(goal, { action: 'resume-queue' }, async () => {
      const current = await this.readQueue(review.scope, review.id);
      if (!current || this.destroy.destroyed || plan.outdated() || plan.error() || plan.loading()) return false;
      if (JSON.stringify(current) !== JSON.stringify(review)) {
        this.issue.set('The queue changed. Check the messages again before resuming.');
        return false;
      }
      return true;
    });
    if (plan.hub.scope() === review.scope && !this.destroy.destroyed) plan.refresh();
  }
}
