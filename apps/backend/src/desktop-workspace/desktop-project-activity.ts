import { and, eq, inArray, isNull, ne, notInArray, sql } from 'drizzle-orm';
import type { DrizzleDB } from '../database/database.provider.js';
import { projects, repos, sessions, workspaces } from '../database/schema/index.js';
import { TASK_CHECKOUT_MODES } from '../tasks/task.types.js';
import type { DesktopWorkspaceActivityService } from './desktop-workspace-activity.service.js';

/** Project ownership comes from the task. SQLite CROSS JOIN keeps the bounded
 * live ID set outermost, followed by one primary-key lookup per ownership hop. */
export async function readProjectActivity(db: DrizzleDB, activity: DesktopWorkspaceActivityService) {
  const total = { running: 0, attention: 0 };
  const byProject = new Map<number, typeof total>();
  const ids = activity.priorityCandidateIds();
  if (!ids.length) return { byProject, total };

  const candidates = await db.select({
    projectId: projects.id,
    id: sessions.id,
    status: sessions.status,
    activeAgentProvider: sessions.activeAgentProvider,
    claudeSessionId: sessions.claudeSessionId,
    codexSessionId: sessions.codexSessionId,
    piSessionPath: sessions.piSessionPath,
    opencodeSessionId: sessions.opencodeSessionId,
    antigravitySessionId: sessions.antigravitySessionId,
    hasUnreviewedCompletion: sessions.hasUnreviewedCompletion,
    lastCompletionAt: sessions.lastCompletionAt,
  }).from(sql`json_each(${JSON.stringify(ids)}) as live_ids`)
    .crossJoin(sessions)
    .crossJoin(workspaces)
    .crossJoin(repos)
    .crossJoin(projects)
    .where(and(
      eq(sessions.id, sql`live_ids.value`),
      eq(workspaces.id, sessions.workspaceId), eq(repos.id, workspaces.repoId), eq(projects.id, repos.projectId),
      eq(sessions.surface, 'session'), eq(sessions.isTemporary, false),
      notInArray(sessions.status, ['archived', 'stopped']),
      inArray(workspaces.checkoutMode, TASK_CHECKOUT_MODES),
      eq(workspaces.isDefault, false), isNull(workspaces.archivedAt), ne(workspaces.taskState, 'finished'),
      eq(projects.hidden, false), isNull(projects.archivedAt),
    ));
  for (const session of candidates) {
    const turn = activity.turnStatus(session);
    const status = turn === 'failed' ? 'attention' : turn;
    if (status !== 'running' && status !== 'attention') continue;
    const counts = byProject.get(session.projectId) ?? { running: 0, attention: 0 };
    counts[status]++;
    total[status]++;
    byProject.set(session.projectId, counts);
  }
  return { byProject, total };
}
