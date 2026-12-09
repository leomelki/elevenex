import { ConflictException, Injectable } from '@nestjs/common';
import { and, count, eq, inArray, ne } from 'drizzle-orm';
import {
  orchestratorPlanEntries as entries,
  sessions,
  workspaces,
} from '../database/schema/index.js';
import { NavigationEventsService } from '../navigation/navigation-events.service.js';
import { TaskGitService } from '../tasks/task-git.service.js';
import { TasksService } from '../tasks/tasks.service.js';
import { OrchestratorBoard } from './board.service.js';
import { touch } from './orchestrator-events.js';

/** A task holds a branch and one managed checkout. Its sessions share that
 * checkout, so a lead may add conversations without allocating a worktree. */
export const LEAD_TASK_SESSION_LIMIT = 5;
const REOPEN_WAIT_MS = 30000;
type Entry = Pick<typeof entries.$inferSelect, 'id' | 'stage' | 'lastReport'>;

/**
 * Lets a lead release a checkout it no longer needs and recover it later.
 * Closing never discards edits or stops work: the checkout must be clean and
 * idle, and the branch, task and conversations remain available to reopen.
 */
@Injectable()
export class OrchestratorTaskLifecycle {
  constructor(
    private readonly board: OrchestratorBoard,
    private readonly tasks: TasksService,
    private readonly git: TaskGitService,
    private readonly navigation: NavigationEventsService,
  ) {}

  /** Non-archived conversations per task. Bounded by the plan's 40 entries. */
  sessionCounts(taskIds: readonly number[]) {
    if (!taskIds.length) return new Map<number, number>();
    return new Map(
      this.board.db
        .select({ taskId: sessions.workspaceId, n: count() })
        .from(sessions)
        .where(
          and(
            inArray(sessions.workspaceId, [...taskIds]),
            eq(sessions.surface, 'session'),
            ne(sessions.status, 'archived'),
          ),
        )
        .groupBy(sessions.workspaceId)
        .all()
        .map((row) => [row.taskId!, row.n]),
    );
  }

  /** Live conversations in one task, for targeting message_agent and stop_agent. */
  conversations(taskId: number) {
    return this.board.db
      .select({
        sessionId: sessions.id,
        name: sessions.name,
        status: sessions.status,
      })
      .from(sessions)
      .where(
        and(
          eq(sessions.workspaceId, taskId),
          eq(sessions.surface, 'session'),
          ne(sessions.status, 'archived'),
        ),
      )
      .orderBy(sessions.id)
      .limit(20)
      .all();
  }

  /** Checkout state for each task, keyed by task ID. */
  checkouts(taskIds: readonly number[]) {
    if (!taskIds.length)
      return new Map<number, 'open' | 'preparing' | 'closed'>();
    return new Map(
      this.board.db
        .select({
          id: workspaces.id,
          archivedAt: workspaces.archivedAt,
          state: workspaces.taskState,
        })
        .from(workspaces)
        .where(inArray(workspaces.id, [...taskIds]))
        .all()
        .map((row) => [
          row.id,
          row.archivedAt
            ? ('closed' as const)
            : row.state === 'ready'
              ? ('open' as const)
              : ('preparing' as const),
        ]),
    );
  }

  /** Verifies that the lead may open another conversation in this task. */
  assertSessionCapacity(taskId: number) {
    const task = this.board.db
      .select({
        archivedAt: workspaces.archivedAt,
        state: workspaces.taskState,
      })
      .from(workspaces)
      .where(eq(workspaces.id, taskId))
      .get();
    if (!task || task.archivedAt)
      throw new ConflictException(
        'This task is closed. Use reopen_task first, or plan a new task if the follow-up needs a fresh base.',
      );
    if (task.state !== 'ready')
      throw new ConflictException('Wait until the task checkout is ready.');
    if (
      (this.sessionCounts([taskId]).get(taskId) ?? 0) >= LEAD_TASK_SESSION_LIMIT
    )
      throw new ConflictException(
        `This task already has ${LEAD_TASK_SESSION_LIMIT} open conversations. Reuse one with message_agent, or plan a separate task.`,
      );
  }

  async close(leadId: number, entry: Entry, taskId: number, outcome: string) {
    if (['planned', 'queued', 'starting'].includes(entry.stage))
      throw new ConflictException('This entry has not started work yet.');
    const task = await this.tasks.record(taskId);
    if (task.archivedAt)
      return { taskId, checkout: 'closed' as const, stage: entry.stage };
    if (task.taskState !== 'ready')
      throw new ConflictException(
        'Wait for the task checkout to settle before closing it.',
      );
    const running = await this.tasks.finishPreview(taskId);
    if (running.agents || running.terminals || running.actions || running.apps)
      throw new ConflictException({
        code: 'running_work',
        message:
          'The task still has running work. Wait for its report or use stop_agent. Ask the person before closing their terminals or apps.',
        ...running,
      });
    if (task.path && task.linkStatus === 'linked') {
      const status = await this.git.status(task.path);
      if (status.dirty)
        throw new ConflictException(
          'The checkout has uncommitted changes. Ask its agent to commit them, or ask the person whether to discard them, before closing the task.',
        );
    }
    // Record the outcome first so the task-closed observer does not report the
    // lead's own action back to it as an owner close.
    const previous = { stage: entry.stage, lastReport: entry.lastReport };
    const stage = entry.stage === 'merged' ? 'merged' : 'closed';
    this.board.db.transaction((tx) => {
      tx.update(entries)
        .set({
          stage,
          lastReport: `Closed by lead: ${outcome}`.slice(0, 1500),
          updatedAt: new Date().toISOString(),
        })
        .where(eq(entries.id, entry.id))
        .run();
      touch(tx, leadId);
    });
    try {
      await this.tasks.finish(taskId);
    } catch (error) {
      const current = await this.tasks.record(taskId).catch(() => null);
      if (!current?.archivedAt)
        this.board.db
          .update(entries)
          .set(previous)
          .where(and(eq(entries.id, entry.id), eq(entries.stage, stage)))
          .run();
      this.navigation.orchestratorChanged(leadId);
      throw error;
    }
    this.navigation.orchestratorChanged(leadId);
    return { taskId, checkout: 'closed' as const, stage };
  }

  async reopen(
    leadId: number,
    entry: Entry,
    taskId: number,
    signal: AbortSignal,
  ) {
    const before = await this.tasks.record(taskId);
    if (!before.archivedAt && entry.stage !== 'closed')
      return { taskId, taskState: before.taskState, stage: entry.stage };
    if (entry.stage !== 'closed')
      throw new ConflictException(
        'Only a closed task can be reopened. Plan a new task from the default branch to follow up on merged work.',
      );
    await this.tasks.reopen(taskId);
    // The task is visible again, so the Git observer no longer treats a
    // reported entry as closed by its owner.
    this.board.db.transaction((tx) => {
      tx.update(entries)
        .set({ stage: 'reported', updatedAt: new Date().toISOString() })
        .where(and(eq(entries.id, entry.id), eq(entries.stage, 'closed')))
        .run();
      touch(tx, leadId);
    });
    this.navigation.orchestratorChanged(leadId);
    const { task } = await this.tasks.waitForPreparation(
      taskId,
      REOPEN_WAIT_MS,
      signal,
    );
    if (task.taskState === 'failed')
      throw new ConflictException(
        task.error?.message ??
          'The task checkout could not be prepared. Ask the person to inspect it.',
      );
    return { taskId, taskState: task.taskState, stage: 'reported' as const };
  }
}
