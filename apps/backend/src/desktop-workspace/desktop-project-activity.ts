import { and, eq, inArray, isNull, ne, notInArray, sql } from 'drizzle-orm';
import type { DrizzleDB } from '../database/database.provider.js';
import {
  orchestratorActivity,
  orchestratorDecisions,
  orchestrators,
  projects,
  repos,
  sessions,
  workspaces,
} from '../database/schema/index.js';
import type { DesktopWorkspaceActivityService } from './desktop-workspace-activity.service.js';

type Counts = { running: number; attention: number };
type ActivitySource = Pick<
  DesktopWorkspaceActivityService,
  'priorityCandidateIds' | 'turnStatus'
>;

export interface ProjectActivityOptions {
  /**
   * Lead-aware attention (requested only by desktops that show Leads): a led
   * session whose question is routed to its lead isn't yours; open decisions
   * and leads that stopped responding are. Each ask counts once.
   */
  readonly leads?: boolean;
}

/** Open decisions are capped at 10 per lead; this bounds the count read. */
const decisionReadLimit = 2000;

/** Project ownership comes from the task. SQLite CROSS JOIN keeps the bounded
 * live ID set outermost, followed by one primary-key lookup per ownership hop. */
export async function readProjectActivity(
  db: DrizzleDB,
  activity: ActivitySource,
  options: ProjectActivityOptions = {},
) {
  const total: Counts = { running: 0, attention: 0 };
  const byProject = new Map<number, Counts>();
  const add = (projectId: number, status: keyof Counts) => {
    const counts = byProject.get(projectId) ?? { running: 0, attention: 0 };
    counts[status]++;
    total[status]++;
    byProject.set(projectId, counts);
  };
  /** Sessions already counted as asking you; a decision raised from one adds nothing. */
  const askingSessions = new Set<number>();

  const ids = activity.priorityCandidateIds();
  if (ids.length) {
    const candidates = await db
      .select({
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
        owner: workspaces.ownerOrchestratorId,
        routedTo: orchestratorActivity.orchestratorId,
        routedKey: orchestratorActivity.pendingKey,
      })
      .from(sql`json_each(${JSON.stringify(ids)}) as live_ids`)
      .crossJoin(sessions)
      .crossJoin(workspaces)
      .crossJoin(repos)
      .crossJoin(projects)
      .leftJoin(
        orchestratorActivity,
        eq(orchestratorActivity.sessionId, sessions.id),
      )
      .where(
        and(
          eq(sessions.id, sql`live_ids.value`),
          eq(workspaces.id, sessions.workspaceId),
          eq(repos.id, workspaces.repoId),
          eq(projects.id, repos.projectId),
          eq(sessions.surface, 'session'),
          eq(sessions.isTemporary, false),
          notInArray(sessions.status, ['archived', 'stopped']),
          eq(workspaces.isDefault, false),
          isNull(workspaces.archivedAt),
          ne(workspaces.taskState, 'finished'),
          eq(projects.hidden, false),
          isNull(projects.archivedAt),
        ),
      );
    for (const session of candidates) {
      const turn = activity.turnStatus(session);
      const status = turn === 'failed' ? 'attention' : turn;
      if (status !== 'running' && status !== 'attention') continue;
      // A led agent's question is its lead's to answer while it is routed there.
      // Until the route exists (or for an ask the lead can't take) it stays yours.
      if (
        options.leads &&
        status === 'attention' &&
        session.owner != null &&
        session.routedTo === session.owner &&
        session.routedKey
      )
        continue;
      if (status === 'attention') askingSessions.add(session.id);
      add(session.projectId, status);
    }
  }
  if (!options.leads) return { byProject, total };

  const live = and(
    ne(orchestrators.state, 'closed'),
    eq(projects.hidden, false),
    isNull(projects.archivedAt),
  );
  const decisions = await db
    .select({
      projectId: orchestrators.projectId,
      leadId: orchestrators.id,
      kind: orchestratorDecisions.kind,
      sourceSessionId: orchestratorDecisions.sourceSessionId,
    })
    .from(orchestratorDecisions)
    .innerJoin(
      orchestrators,
      eq(orchestrators.id, orchestratorDecisions.orchestratorId),
    )
    .innerJoin(projects, eq(projects.id, orchestrators.projectId))
    .where(and(eq(orchestratorDecisions.state, 'open'), live))
    .limit(decisionReadLimit);
  /** Leads whose failure is already represented by an open lead-level stuck decision. */
  const raisedStuck = new Set<number>();
  for (const decision of decisions) {
    if (decision.kind === 'stuck' && decision.sourceSessionId === null)
      raisedStuck.add(decision.leadId);
    if (
      decision.sourceSessionId !== null &&
      askingSessions.has(decision.sourceSessionId)
    )
      continue;
    add(decision.projectId, 'attention');
  }
  const failing = await db
    .select({ id: orchestrators.id, projectId: orchestrators.projectId })
    .from(orchestrators)
    .innerJoin(projects, eq(projects.id, orchestrators.projectId))
    .where(and(inArray(orchestrators.health, ['stuck', 'failed']), live));
  for (const lead of failing)
    if (!raisedStuck.has(lead.id)) add(lead.projectId, 'attention');
  return { byProject, total };
}
