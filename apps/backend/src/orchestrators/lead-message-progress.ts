import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { LeadMessage, LeadMessagePage } from '@elevenex/shared';
import type { DrizzleDB } from '../database/database.provider.js';
import {
  leadMessages as messages,
  leadParallelRequests,
  orchestrators as leads,
  orchestratorTurns as turns,
  sessions,
  workspaces,
} from '../database/schema/index.js';
import { latestLeadTurn } from './chat-records.js';

/** Both endpoints carry the private native binding. Resolve the visible IDs
 * in one indexed read, including when their peers are on another page. */
export function withPrimaryResponses(
  db: DrizzleDB,
  leadId: number,
  page: LeadMessagePage,
): LeadMessagePage {
  const visible = [...page.messages, ...(page.root ? [page.root] : [])];
  const ids = visible
    .filter(
      (row) =>
        !row.side &&
        !row.response &&
        (row.author === 'lead' || row.delivery === 'completed'),
    )
    .map((row) => row.id);
  if (!ids.length) return page;
  const rows = db
    .select({ id: messages.id, delivery: turns.delivery })
    .from(messages)
    .innerJoin(
      turns,
      and(
        eq(turns.sessionId, messages.hostSessionId),
        eq(turns.promptId, messages.promptId),
      ),
    )
    .where(
      and(
        inArray(messages.id, ids),
        eq(messages.leadId, leadId),
        eq(messages.side, false),
      ),
    )
    .all();
  const bindings = new Map(rows.map((row) => [row.id, row.delivery]));
  const project = (row: LeadMessage): LeadMessage => {
    const binding = bindings.get(row.id);
    if (
      !binding?.completed ||
      binding.leadId !== leadId ||
      binding.wakeId ||
      !binding.messageId ||
      !binding.resultMessageId
    )
      return row;
    const { messageId: sourceMessageId, resultMessageId } = binding;
    if (row.author === 'user' && row.id === sourceMessageId)
      return { ...row, response: { sourceMessageId, resultMessageId } };
    if (row.author === 'lead' && row.id === resultMessageId)
      return { ...row, response: { sourceMessageId } };
    return row;
  };
  return {
    ...page,
    messages: page.messages.map(project),
    ...(page.root && { root: project(page.root) }),
  };
}

/** Project only the claimed human message. Neither a worker count nor the
 * host's activity alone proves a particular message was received. */
export function withLeadProgress(
  db: DrizzleDB,
  lead: typeof leads.$inferSelect,
  page: LeadMessagePage,
): LeadMessagePage {
  const { sessionId, checkoutWorkspaceId } = lead;
  if (!sessionId || !checkoutWorkspaceId || lead.state === 'closed')
    return page;
  const candidates = [
    ...page.messages,
    ...(page.root ? [page.root] : []),
  ].filter(
    (row) =>
      !row.side &&
      !row.response &&
      row.author === 'user' &&
      (row.delivery === 'accepted' || row.delivery === 'unconfirmed'),
  );
  if (!candidates.length) return page;
  const source = db
    .select({
      id: messages.id,
      promptId: messages.promptId,
      delivery: messages.delivery,
    })
    .from(messages)
    .leftJoin(
      leadParallelRequests,
      eq(leadParallelRequests.messageId, messages.id),
    )
    .innerJoin(sessions, eq(sessions.id, messages.hostSessionId))
    .innerJoin(workspaces, eq(workspaces.id, sessions.workspaceId))
    .where(
      and(
        eq(messages.leadId, lead.id),
        isNull(leadParallelRequests.messageId),
        eq(messages.side, false),
        eq(messages.author, 'user'),
        eq(messages.hostSessionId, sessionId),
        eq(sessions.surface, 'session'),
        eq(sessions.activeAgentProvider, lead.leadAgent.provider),
        eq(workspaces.id, checkoutWorkspaceId),
        eq(workspaces.role, 'lead_checkout'),
        eq(workspaces.repoId, lead.repoId),
        isNull(workspaces.archivedAt),
        inArray(
          messages.id,
          candidates.map((row) => row.id),
        ),
      ),
    )
    .get();
  if (!source) return page;
  const turn = latestLeadTurn(db, sessionId);
  const delivery = turn?.delivery;
  const bound =
    delivery &&
    delivery.leadId === lead.id &&
    !delivery.completed &&
    !delivery.wakeId &&
    delivery.messageId === source.id &&
    turn.promptId === source.promptId &&
    !lead.turnInterrupted
      ? delivery
      : undefined;
  const phase =
    source.delivery === 'unconfirmed'
      ? 'unconfirmed'
      : bound?.syncingAt
        ? 'syncing'
        : bound && lead.thinking
          ? 'active'
          : 'accepted';
  const update =
    phase === 'active' && !bound?.postId ? bound?.publicProgress : undefined;
  const progress: NonNullable<LeadMessage['progress']> = {
    phase,
    sessionId,
    ...(phase === 'syncing' && { updatedAt: bound?.syncingAt }),
    ...(update && { milestone: update.text, updatedAt: update.updatedAt }),
  };
  const project = (row: LeadMessage) =>
    row.id === source.id && row.delivery === source.delivery
      ? { ...row, progress }
      : row;
  return {
    ...page,
    messages: page.messages.map(project),
    ...(page.root && { root: project(page.root) }),
  };
}
