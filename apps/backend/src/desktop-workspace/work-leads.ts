import { and, asc, eq, inArray, or, sql } from 'drizzle-orm';
import type { WorkSignal } from '@elevenex/shared';
import type { DrizzleDB } from '../database/database.provider.js';
import {
  leadMessages as messages,
  orchestrators as leads,
  orchestratorDecisions as decisions,
  orchestratorPlanEntries as entries,
  projects,
  repos,
  sessions,
  workspaces as tasks,
} from '../database/schema/index.js';
import { leadSummaryFields } from '../orchestrators/board.service.js';
import {
  latestPublicMessageId,
  publicPreview,
} from '../orchestrators/public-updates.js';
import { workContext, type WorkWindow } from './work-overview-page.js';

const openLead = and(
  inArray(leads.state, ['active', 'paused', 'done']),
  eq(repos.projectId, leads.projectId),
);

/** Separate keys let a Lead ask a question and offer a review at the same time. */
function collectDecisions(db: DrizzleDB, page: WorkWindow) {
  if (!page.sections.includes('attention')) return;
  const rows = db
    .select({
      ...workContext,
      id: decisions.id,
      leadId: leads.id,
      title: leads.title,
      taskName: tasks.name,
      decisionKind: decisions.kind,
      text: decisions.question,
      version: decisions.version,
      at: decisions.createdAt,
      active: sql<number>`(${leads.thinking} = 1 or ${leadSummaryFields.working} > 0)`,
    })
    .from(decisions)
    .innerJoin(leads, eq(leads.id, decisions.orchestratorId))
    .innerJoin(projects, eq(projects.id, leads.projectId))
    .innerJoin(repos, eq(repos.id, leads.repoId))
    .leftJoin(
      entries,
      and(
        eq(entries.id, decisions.entryId),
        eq(entries.orchestratorId, leads.id),
      ),
    )
    .leftJoin(
      tasks,
      and(
        eq(tasks.id, entries.taskId),
        eq(tasks.ownerOrchestratorId, leads.id),
        eq(tasks.repoId, leads.repoId),
      ),
    )
    .leftJoin(
      sessions,
      and(
        eq(sessions.id, decisions.sourceSessionId),
        eq(sessions.workspaceId, tasks.id),
        eq(sessions.surface, 'session'),
        eq(sessions.isTemporary, false),
      ),
    )
    .where(
      and(
        openLead,
        eq(decisions.state, 'open'),
        page.visible(leads.title, tasks.name, sessions.name),
        page.seek('decision', decisions.createdAt, decisions.id),
        // Older engines raised timeout alerts as decisions. They have no human action.
        sql`not (${decisions.kind} = 'stuck' and ${decisions.escalatedBy} = 'elevenex'
        and ${decisions.entryId} is null and ${decisions.sourceSessionId} is null)`,
      ),
    )
    .orderBy(asc(decisions.createdAt), asc(decisions.id))
    .limit(page.limit + 1)
    .all();
  for (const {
    id,
    projectId,
    leadId,
    version,
    taskName,
    active,
    ...row
  } of rows) {
    page.add('attention', {
      ...row,
      key: 'decision:' + id,
      signal: 'decision',
      unread: false,
      working: !!active,
      ...(taskName && { taskName }),
      destination: {
        kind: 'decision',
        projectId,
        leadId,
        decisionId: id,
        version,
      },
    });
  }
}

// A newer, already read main post must not send a reader away from the unread
// reply. Use the indexed unread roots and the author's actual reply ID.
const unreadPostId = sql<number>`coalesce(nullif(max(
  coalesce((select m.id from lead_messages m where m.lead_id = ${leads.id} and m.side = 0
    and m.root_id is null and m.author = 'lead' and m.id > coalesce(${leads.messagesReadThroughId},0)
    order by m.id desc limit 1),0),
  coalesce((select max((select reply.id from lead_messages reply
    where reply.lead_id = root.lead_id and reply.side = 0 and reply.root_id = root.id
      and reply.author = 'lead' order by reply.id desc limit 1))
    from lead_messages root where root.lead_id = ${leads.id} and root.side = 0 and root.unread_count > 0),0)
),0), ${latestPublicMessageId})`;

const { unread, startupPending, ready, working, done, total } =
  leadSummaryFields;
const failed = sql`${leads.health} in ('failed','stuck')`;
const moving = sql`(${leads.thinking} = 1 or ${working} > 0 or ${startupPending})`;
const results = sql`(${unread} or ${ready} > 0)`;
const filters = {
  attention: failed,
  results: sql`not ${failed} and ${results}`,
  progress: sql`not ${failed} and not ${results} and ${moving}`,
  recent: sql`not ${failed} and not ${results} and not ${moving}`,
};

export function collectLeads(db: DrizzleDB, page: WorkWindow) {
  if (!page.input.includeLeads) return;
  collectDecisions(db, page);
  const query = page.input.query;
  const names = query
    ? or(
        page.matches(leads.title),
        sql`exists (
    select 1 from workspaces w where w.owner_orchestrator_id = ${leads.id} and w.role = 'task'
      and w.repo_id = ${leads.repoId} and w.archived_at is null and w.is_default = 0 and
      (instr(lower(w.name), lower(${query})) > 0 or exists (
        select 1 from sessions s where s.workspace_id = w.id and s.surface = 'session'
        and s.is_temporary = 0 and s.status != 'archived' and instr(lower(s.name),lower(${query})) > 0)))`,
      )
    : undefined;
  const at = sql<string>`coalesce(${messages.createdAt}, ${leads.goalCompletedAt}, ${leads.createdAt})`;
  for (const section of page.sections) {
    const order = page.order(section);
    const rows = db
      .select({
        ...workContext,
        id: leads.id,
        title: leads.title,
        state: leads.state,
        health: leads.health,
        thinking: leads.thinking,
        startupPending,
        ready,
        working,
        done,
        total,
        unread,
        goalCompletedAt: leads.goalCompletedAt,
        at,
        messageId: messages.id,
        rootId: messages.rootId,
        text: sql<string | null>`substr(${messages.text},1,300)`,
        reviewTaskId: sql<
          number | null
        >`(select w.id from orchestrator_plan_entries e
        join workspaces w on w.id = e.task_id where e.orchestrator_id = ${leads.id}
        and e.stage = 'ready' and w.owner_orchestrator_id = ${leads.id} and w.archived_at is null
        and w.role = 'task' and w.task_state = 'ready' and w.repo_id = ${leads.repoId}
        order by e.position, e.id limit 1)`,
      })
      .from(leads)
      .innerJoin(projects, eq(projects.id, leads.projectId))
      .innerJoin(repos, eq(repos.id, leads.repoId))
      .leftJoin(
        messages,
        eq(
          messages.id,
          section === 'results' ? unreadPostId : latestPublicMessageId,
        ),
      )
      .where(
        and(
          openLead,
          page.scope(),
          names,
          filters[section],
          page.seek('lead', at, leads.id, section === 'attention'),
        ),
      )
      .orderBy(order(at), order(leads.id))
      .limit(page.limit + 1)
      .all();
    for (const row of rows) {
      const {
        id,
        projectId,
        projectName,
        repoName,
        repoId,
        title,
        ready,
        done,
        working,
        total,
        messageId,
        rootId,
        reviewTaskId,
        goalCompletedAt,
      } = row;
      const signal: WorkSignal =
        row.health !== 'ok'
          ? row.health
          : ready
            ? 'review'
            : row.unread
              ? 'unread'
              : row.state === 'paused'
                ? 'paused'
                : row.startupPending
                  ? 'preparing'
                  : row.thinking || working
                    ? 'running'
                    : goalCompletedAt || messageId
                      ? 'completed'
                      : 'idle';
      page.add(section, {
        key: 'lead:' + id,
        projectName,
        repoName,
        repoId,
        title,
        signal,
        text: publicPreview(row.text),
        at: row.at,
        unread: !!row.unread,
        working: !!row.thinking || working > 0,
        progress: { ready, done, working, total },
        ...(goalCompletedAt && { goalCompletedAt }),
        destination: {
          kind: 'lead',
          projectId,
          leadId: id,
          ...(signal === 'review' && reviewTaskId && { taskId: reviewTaskId }),
          ...(messageId && { messageId, ...(rootId && { rootId }) }),
        },
      });
    }
  }
}
