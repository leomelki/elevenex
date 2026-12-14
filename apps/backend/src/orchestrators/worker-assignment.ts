import { ConflictException } from '@nestjs/common';
import { and, eq, ne } from 'drizzle-orm';
import type { LeadPlanEntry } from '@elevenex/shared';
import type { DrizzleDB } from '../database/database.provider.js';
import {
  orchestratorReceipts as receipts,
  sessionCompletionNotices as notices,
  sessions,
} from '../database/schema/index.js';
import { latestLeadTurn } from './chat-records.js';
import { fingerprint } from './orchestrator-events.js';

type Objective = Pick<
  LeadPlanEntry,
  | 'id'
  | 'title'
  | 'brief'
  | 'doneWhen'
  | 'scope'
  | 'agentSessionId'
  | 'taskId'
  | 'origin'
>;

/** Extra sessions share a checkout, not the primary worker's assignment.
 * Preserve a bounded excerpt even if the session is later renamed. */
export function recordWorkerAssignment(
  db: DrizzleDB,
  leadId: number,
  entryId: number,
  version: number,
  sessionId: number,
  input: { title: string; brief: string; readOnly: boolean },
) {
  db.insert(receipts)
    .values({
      key: assignmentKey(leadId, entryId, version, sessionId),
      fingerprint: fingerprint([input.title, input.brief, input.readOnly]),
      result: {
        title: input.title,
        brief: input.brief.slice(0, 320),
        readOnly: input.readOnly,
      },
    })
    .onConflictDoNothing()
    .run();
}

function assignmentKey(
  leadId: number,
  entryId: number,
  version: number,
  sessionId: number,
) {
  return `worker-scope:${leadId}:${entryId}:${version}:${sessionId}`;
}

export function workerAssignment(
  db: DrizzleDB,
  leadId: number,
  entry: Objective,
  version: number,
  sessionId: number,
  turnId?: number,
) {
  const session = db
    .select({ name: sessions.name })
    .from(sessions)
    .where(
      and(
        eq(sessions.id, sessionId),
        eq(sessions.workspaceId, entry.taskId!),
        eq(sessions.surface, 'session'),
        ne(sessions.status, 'archived'),
      ),
    )
    .get();
  if (!session)
    throw new ConflictException(
      'This conversation is no longer available in the task.',
    );
  const key = assignmentKey(leadId, entry.id, version, sessionId);
  const primary =
    entry.agentSessionId === sessionId && entry.origin !== 'adopted';
  const saved = primary
    ? undefined
    : db
        .select({ result: receipts.result, hash: receipts.fingerprint })
        .from(receipts)
        .where(eq(receipts.key, key))
        .get();
  const assignment = primary
    ? { title: entry.title, brief: entry.brief.slice(0, 320) }
    : (saved?.result ?? { sessionName: session.name, assignmentUnknown: true });
  const scope = fingerprint([
    key,
    entry.title,
    entry.brief,
    entry.doneWhen,
    entry.scope,
    primary,
    saved?.hash,
    assignment,
  ]).slice(0, 24);
  const assignmentId = turnAssignmentId(scope, turnId);
  return { assignmentId, assignment };
}

// Require a fresh choice on a new human turn. Once queued, an instruction
// remains bound to its objective even after that turn ends.
export function turnAssignmentId(scope: string, turnId?: number) {
  return turnId ? fingerprint([scope, turnId]).slice(0, 24) : scope;
}

export function linkedWorkerWake(
  db: DrizzleDB,
  hostId: number,
  leadId: number,
  entryId: number,
  version: number,
  sessionId: number,
) {
  const delivery = latestLeadTurn(db, hostId)?.delivery;
  if (
    !delivery?.wakeId ||
    delivery.leadId !== leadId ||
    delivery.messageId ||
    delivery.completed ||
    delivery.syncingAt
  )
    return false;
  return !!db
    .select({ id: notices.id })
    .from(notices)
    .where(
      and(
        eq(notices.wakeId, delivery.wakeId),
        eq(notices.recipientId, hostId),
        eq(notices.orchestratorId, leadId),
        eq(notices.entryId, entryId),
        eq(notices.ownershipVersion, version),
        eq(notices.sessionId, sessionId),
      ),
    )
    .get();
}
