import { createHash } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { ConflictException } from '@nestjs/common';
import type { DrizzleDB } from '../database/database.provider.js';
import {
  orchestrators,
  orchestratorReceipts,
  sessionCompletionNotices,
} from '../database/schema/index.js';

export function fingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
export function touch(db: Pick<DrizzleDB, 'update'>, id: number) {
  db.update(orchestrators)
    .set({
      version: sql`${orchestrators.version}+1`,
      updatedAt: new Date().toISOString(),
    })
    .where(eq(orchestrators.id, id))
    .run();
}
/** The saved reply for a request ID, if that request already committed. */
export function receipt<T>(
  db: Pick<DrizzleDB, 'select'>,
  key: string,
  input: unknown,
  read: (value: unknown) => T,
): T | undefined {
  const prior = db
    .select()
    .from(orchestratorReceipts)
    .where(eq(orchestratorReceipts.key, key))
    .get();
  if (!prior) return undefined;
  if (prior.fingerprint !== fingerprint(input))
    throw new ConflictException(
      'Request ID already used with different inputs.',
    );
  return read(prior.result);
}
/** The transaction owner commits the receipt with the domain mutation. */
export function once<T>(
  db: DrizzleDB,
  key: string,
  input: unknown,
  read: (value: unknown) => T,
  run: () => T,
): T {
  return db.transaction(
    (tx) => {
      const prior = receipt(tx, key, input, read);
      if (prior !== undefined) return prior;
      const result = run();
      tx.insert(orchestratorReceipts)
        .values({ key, fingerprint: fingerprint(input), result })
        .run();
      return result;
    },
    { behavior: 'immediate' },
  );
}
export interface OrchestratorEvent {
  kind: string;
  key: string;
  summary: string;
  report?: string;
  sessionId?: number;
  entryId?: number;
  ownershipVersion?: number;
}
/** Use the same durable delivery outbox as session delegation. */
export function enqueue(
  db: Pick<DrizzleDB, 'insert'>,
  lead: { id: number; sessionId: number | null },
  event: OrchestratorEvent,
) {
  if (!lead.sessionId) return;
  // Launch receipts, elapsed-time observations and already published replies
  // stay inspectable without starting a model turn just to check progress.
  const informational =
    event.kind === 'task_started' ||
    event.kind === 'parallel_result' ||
    event.kind === 'quiet' ||
    event.kind === 'long_command';
  const now = new Date().toISOString();
  db.insert(sessionCompletionNotices)
    .values({
      orchestratorId: lead.id,
      entryId: event.entryId,
      ownershipVersion: event.ownershipVersion,
      recipientId: lead.sessionId,
      sessionId: event.sessionId ?? lead.sessionId,
      state: informational ? 'consumed' : 'ready',
      processedAt: informational ? now : null,
      outcome: event.kind === 'failed' ? 'failed' : 'completed',
      eventKey: `${lead.id}:${event.key}`,
      kind: event.kind,
      payload: event.summary.slice(0, 1500),
      replyText: event.report?.slice(0, 8000),
      createdAt: now,
    })
    .onConflictDoNothing({ target: sessionCompletionNotices.eventKey })
    .run();
}
export function expectVersion(row: { version: number }, expected: number) {
  if (row.version !== expected)
    throw new ConflictException(
      'This lead changed. Refresh before continuing.',
    );
}
