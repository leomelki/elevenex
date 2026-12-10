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
      const hash = fingerprint(input);
      const prior = tx
        .select()
        .from(orchestratorReceipts)
        .where(eq(orchestratorReceipts.key, key))
        .get();
      if (prior) {
        if (prior.fingerprint !== hash)
          throw new ConflictException(
            'Request ID already used with different inputs.',
          );
        return read(prior.result);
      }
      const result = run();
      tx.insert(orchestratorReceipts)
        .values({ key, fingerprint: hash, result })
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
  db.insert(sessionCompletionNotices)
    .values({
      orchestratorId: lead.id,
      entryId: event.entryId,
      ownershipVersion: event.ownershipVersion,
      recipientId: lead.sessionId,
      sessionId: event.sessionId ?? lead.sessionId,
      state: 'ready',
      outcome: event.kind === 'failed' ? 'failed' : 'completed',
      eventKey: `${lead.id}:${event.key}`,
      kind: event.kind,
      payload: event.summary.slice(0, 1500),
      replyText: event.report?.slice(0, 8000),
      createdAt: new Date().toISOString(),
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
