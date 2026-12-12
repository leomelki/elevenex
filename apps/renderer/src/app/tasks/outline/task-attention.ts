import { matchesSessionFilter, unloadedChildCounts, type TaskOutline, type TaskSession } from '../task.models';

/**
 * One session in your tasks that waits on you (a question, a permission or a
 * failure), with the task context it is shown under outside the outline.
 */
export interface TaskAttentionItem {
  /** Stable across reorders: `attention:<taskId>:<sessionId>`. */
  readonly key: `attention:${string}:${string}`;
  readonly taskId: string;
  readonly session: TaskSession;
  /** Project (optional) · task, or task › sub-task. */
  readonly context: string;
}

/**
 * Derives the Needs you shortcuts of a task window: sessions in open tasks and
 * unmerged sub-tasks that need you or failed, plus a parent whose hidden
 * children need you. Closed tasks never contribute.
 */
export function deriveTaskAttention(
  tasks: readonly TaskOutline[],
  options: { readonly showProjects: boolean },
): TaskAttentionItem[] {
  const items: TaskAttentionItem[] = [];
  for (const task of tasks) {
    if (task.stage === 'closed') continue;
    const context = [options.showProjects ? task.project?.name : null, task.title].filter(Boolean).join(' · ');
    const hidden = unloadedChildCounts(task.sessions);
    const visit = (session: TaskSession, sessionContext: string): void => {
      const childNeedsYou = !!session.childSummary && matchesSessionFilter(session.childSummary.status, 'attention') &&
        (hidden.get(session.id) ?? 0) > 0;
      if (matchesSessionFilter(session.status, 'attention') || childNeedsYou)
        items.push({
          key: `attention:${task.id}:${session.id}`,
          taskId: task.id,
          session,
          context: childNeedsYou ? sessionContext + ' · Agent needs you' : sessionContext,
        });
    };
    for (const session of task.sessions) visit(session, context);
    for (const subtask of task.subtasks ?? []) {
      if (!subtask.merged)
        for (const session of subtask.sessions ?? []) visit(session, `${context} › ${subtask.title}`);
    }
  }
  return items;
}

/**
 * Keeps keyed items in the order they first arrived, even if the owner
 * reorders its window: survivors keep their previous positions and new items
 * follow in their current order.
 */
export function orderByArrival<T extends { readonly key: string }>(
  previous: readonly T[] | undefined,
  next: readonly T[],
): T[] {
  const remaining = new Map(next.map(item => [item.key, item]));
  const ordered: T[] = [];
  for (const item of previous ?? []) {
    const current = remaining.get(item.key);
    if (current) {
      ordered.push(current);
      remaining.delete(item.key);
    }
  }
  return [...ordered, ...remaining.values()];
}
