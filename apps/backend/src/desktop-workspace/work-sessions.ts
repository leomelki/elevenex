import { and, desc, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import type { WorkSection } from '@elevenex/shared';
import type { DrizzleDB } from '../database/database.provider.js';
import {
  orchestratorActivity as routing,
  orchestratorDecisions as decisions,
  projects,
  repos,
  sessions,
  workspaces as tasks,
} from '../database/schema/index.js';
import type { DesktopWorkspaceActivityService } from './desktop-workspace-activity.service.js';
import { workContext, type WorkWindow } from './work-overview-page.js';

type Activity = Pick<
  DesktopWorkspaceActivityService,
  'transientIds' | 'turnStatus' | 'workActivity'
>;

const taskScope = and(
  sql`${tasks.role} = 'task' and ${tasks.isDefault} = 0 and ${tasks.archivedAt} is null`,
  eq(repos.id, tasks.repoId),
  eq(projects.id, repos.projectId),
);
// Literal predicates match the partial indexes generated for the Work view.
const sessionScope = and(
  taskScope,
  eq(tasks.id, sessions.workspaceId),
  eq(sessions.repoId, tasks.repoId),
  sql`${sessions.surface} = 'session' and ${sessions.isTemporary} = 0 and ${sessions.status} != 'archived'`,
);
const sessionFields = {
  ...workContext,
  id: sessions.id,
  taskId: tasks.id,
  taskName: tasks.name,
  name: sessions.name,
  lastCompletionAt: sessions.lastCompletionAt,
  hasUnreviewedCompletion: sessions.hasUnreviewedCompletion,
};

/** Drive the query from the small live set, never from an enumeration of tasks.
 * The owner and the exact native action determine whether a human is needed. */
function liveSessions(db: DrizzleDB, page: WorkWindow, activity?: Activity) {
  const ids = activity?.transientIds() ?? [];
  const occupied: number[] = [];
  if (!activity || !ids.length) return occupied;
  const rows = db
    .select({
      ...sessionFields,
      status: sessions.status,
      activeAgentProvider: sessions.activeAgentProvider,
      claudeSessionId: sessions.claudeSessionId,
      codexSessionId: sessions.codexSessionId,
      opencodeSessionId: sessions.opencodeSessionId,
      piSessionPath: sessions.piSessionPath,
      antigravitySessionId: sessions.antigravitySessionId,
      lastStateChangeAt: sessions.lastStateChangeAt,
      owner: tasks.ownerOrchestratorId,
      pending: routing.pendingKey,
      escalated: decisions.pendingActionKey,
    })
    .from(sql`json_each(${JSON.stringify(ids)}) as live_ids`)
    .crossJoin(sessions)
    .crossJoin(tasks)
    .crossJoin(repos)
    .crossJoin(projects)
    .leftJoin(
      routing,
      and(
        eq(routing.sessionId, sessions.id),
        eq(routing.orchestratorId, tasks.ownerOrchestratorId),
        eq(routing.ownershipVersion, tasks.ownershipVersion),
      ),
    )
    .leftJoin(
      decisions,
      and(
        eq(decisions.orchestratorId, tasks.ownerOrchestratorId),
        eq(decisions.sourceOwnerVersion, tasks.ownershipVersion),
        eq(decisions.state, 'open'),
        eq(decisions.sourceSessionId, sessions.id),
      ),
    )
    .where(
      and(
        sessionScope,
        eq(sessions.id, sql`live_ids.value`),
        ne(sessions.status, 'stopped'),
        ne(tasks.taskState, 'finished'),
        page.visible(tasks.name, sessions.name),
      ),
    )
    .all();

  // A decision may already exist when the asynchronous routing projection
  // catches up. Match its exact request even in that interval.
  const escalated = new Set(rows.map((row) => row.escalated));
  const unique = new Map(rows.map((row) => [row.id, row]));
  for (const session of unique.values()) {
    const turn = activity.turnStatus(session);
    if (!['running', 'attention', 'failed', 'queued'].includes(turn)) continue;
    const { working, request, since, queuePaused } =
      activity.workActivity(session);
    if (session.owner !== null) {
      // The lead represents its internal workers. Only surface their unresolved
      // human inputs. Native permissions require the user even before escalation.
      if (!page.input.includeLeads || turn !== 'attention') continue;
      if (request?.key && escalated.has(request.key)) continue;
      if (
        session.pending &&
        (!request?.key || request.key === session.pending) &&
        request?.kind !== 'permission'
      )
        continue;
    }
    occupied.push(session.id);
    const actionable = turn === 'attention' && !!request;
    const signal =
      turn === 'attention'
        ? (request?.kind ?? 'attention')
        : turn === 'failed'
          ? 'failed'
          : turn === 'running'
            ? 'running'
            : queuePaused
              ? 'paused'
              : 'queued';
    const section =
      turn === 'attention' || turn === 'failed' ? 'attention' : 'progress';
    page.add(section, {
      key: 'session:' + session.id,
      projectName: session.projectName,
      repoName: session.repoName,
      repoId: session.repoId,
      title: session.name?.trim() || 'Session',
      taskName: session.taskName,
      destination: {
        kind: 'task',
        projectId: session.projectId,
        taskId: session.taskId,
        sessionId: session.id,
        actionable,
      },
      signal,
      at: since ?? session.lastStateChangeAt,
      text: actionable ? (request?.question ?? null) : null,
      unread: session.hasUnreviewedCompletion && !!session.lastCompletionAt,
      working: turn === 'running' || working,
      ...(actionable && request && { blocking: request.blocking }),
    });
  }
  return occupied;
}

export function collectSessions(
  db: DrizzleDB,
  page: WorkWindow,
  activity?: Activity,
) {
  const occupied = liveSessions(db, page, activity);
  const { projectId, query } = page.input;
  // Resolve matching task names once per index seek instead of joining and
  // lowercasing the entire ownership chain for every historical session.
  const matchingTasks = query
    ? db
        .select({ id: tasks.id })
        .from(tasks)
        .innerJoin(repos, eq(repos.id, tasks.repoId))
        .innerJoin(projects, eq(projects.id, repos.projectId))
        .where(
          and(
            taskScope,
            isNull(tasks.ownerOrchestratorId),
            page.visible(tasks.name),
          ),
        )
    : undefined;
  const nameFilter = matchingTasks
    ? or(
        sql`instr(lower(${sessions.name}),lower(${query})) > 0`,
        inArray(sessions.workspaceId, matchingTasks),
      )
    : undefined;
  const repoFilter = projectId
    ? inArray(
        sessions.repoId,
        db
          .select({ id: repos.id })
          .from(repos)
          .where(eq(repos.projectId, projectId)),
      )
    : undefined;
  for (const kind of ['unread', 'completed', 'idle'] as const) {
    const section = kind === 'unread' ? 'results' : 'recent';
    if (!page.sections.includes(section)) continue;
    const at = kind === 'idle' ? sessions.createdAt : sessions.lastCompletionAt;
    const completion =
      kind === 'idle'
        ? isNull(sessions.lastCompletionAt)
        : sql`${sessions.lastCompletionAt} is not null and ${sessions.hasUnreviewedCompletion} = ${kind === 'unread' ? sql`1` : sql`0`}`;
    const rows = db
      .select({ ...sessionFields, at })
      .from(sessions)
      .crossJoin(tasks)
      .crossJoin(repos)
      .crossJoin(projects)
      .where(
        and(
          completion,
          repoFilter,
          nameFilter,
          sessionScope,
          eq(tasks.taskState, 'ready'),
          isNull(tasks.ownerOrchestratorId),
          page.scope(),
          page.seek('session', at, sessions.id),
          occupied.length
            ? sql`${sessions.id} not in (select value from json_each(${JSON.stringify(occupied)}))`
            : undefined,
        ),
      )
      .orderBy(desc(at), desc(sessions.id))
      .limit(page.limit + 1)
      .all();
    for (const row of rows) {
      const { id, taskId, taskName, projectId, projectName, repoId, repoName } =
        row;
      page.add(section, {
        key: 'session:' + id,
        projectName,
        repoId,
        repoName,
        taskName,
        title: row.name?.trim() || 'Session',
        destination: {
          kind: 'task',
          projectId,
          taskId,
          sessionId: id,
          actionable: false,
        },
        signal: kind,
        at: row.at,
        text: null,
        unread: kind === 'unread',
        working: false,
      });
    }
  }
}

const taskStages = [
  ['failed', 'attention', 'failed'],
  ['preparing', 'progress', 'preparing'],
  ['ready', 'recent', 'idle'],
  ['released', 'recent', 'idle'],
] as const satisfies readonly [string, WorkSection, string][];

/** Setup and empty tasks have a passive task destination, never a create-session action. */
export function collectTasks(db: DrizzleDB, page: WorkWindow) {
  for (const [state, section, signal] of taskStages) {
    if (!page.sections.includes(section)) continue;
    const order = page.order(section);
    const rows = db
      .select({
        ...workContext,
        id: tasks.id,
        title: tasks.name,
        at: tasks.createdAt,
      })
      .from(tasks)
      .crossJoin(repos)
      .crossJoin(projects)
      .where(
        and(
          taskScope,
          isNull(tasks.ownerOrchestratorId),
          eq(tasks.taskState, state),
          page.visible(tasks.name),
          page.seek('task', tasks.createdAt, tasks.id, state === 'failed'),
          state === 'ready'
            ? sql`not exists (select 1 from sessions s where s.workspace_id = ${tasks.id}
          and s.surface = 'session' and s.is_temporary = 0 and s.status != 'archived')`
            : undefined,
        ),
      )
      .orderBy(order(tasks.createdAt), order(tasks.id))
      .limit(page.limit + 1)
      .all();
    for (const { id, projectId, ...row } of rows)
      page.add(section, {
        ...row,
        key: 'task:' + id,
        signal,
        text: null,
        unread: false,
        working: false,
        destination: {
          kind: 'task',
          projectId,
          taskId: id,
          sessionId: null,
          actionable: false,
        },
      });
  }
}
