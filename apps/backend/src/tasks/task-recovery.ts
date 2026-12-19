import { setImmediate as yieldToRuntime } from 'node:timers/promises';
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  notExists,
  or,
  sql,
} from 'drizzle-orm';
import type { DrizzleDB } from '../database/database.provider.js';
import { TASK_CHECKOUT_MODES } from './task.types.js';
import { sessions, workspaces } from '../database/schema/index.js';

function missingInitialConversation(db: DrizzleDB) {
  return and(
    eq(workspaces.taskState, 'ready'),
    ne(workspaces.taskRequestId, ''),
    notExists(
      db
        .select({ one: sql`1` })
        .from(sessions)
        .where(
          and(
            eq(sessions.workspaceId, workspaces.id),
            eq(sessions.surface, 'session'),
          ),
        ),
    ),
    ne(workspaces.taskConfig, ''),
  );
}

/** Recovery needs lifecycle fields only. SQLite can check even archived
 * conversations using the workspace/surface index without loading history. */
export async function* taskRecoveryCandidates(
  db: DrizzleDB,
  signal?: AbortSignal,
) {
  if (signal?.aborted) return;
  const pageSize = 64;
  // New requests own their own preparation, even when a previous recovery
  // page yielded to Git or the event loop before these tasks were created.
  const newest = db
    .select({ id: workspaces.id })
    .from(workspaces)
    .orderBy(desc(workspaces.id))
    .limit(1)
    .get();
  if (!newest) return;
  const query = db
    .select({
      id: workspaces.id,
      taskState: workspaces.taskState,
      taskError: workspaces.taskError,
      taskFinishRequest: workspaces.taskFinishRequest,
    })
    .from(workspaces)
    .where(
      and(
        gt(workspaces.id, sql.placeholder('cursor')),
        lte(workspaces.id, newest.id),
        isNull(workspaces.archivedAt),
        inArray(workspaces.checkoutMode, TASK_CHECKOUT_MODES),
        or(
          inArray(workspaces.taskState, ['finishing', 'releasing']),
          and(
            eq(workspaces.taskState, 'preparing'),
            ne(workspaces.taskConfig, ''),
          ),
          and(eq(workspaces.taskState, 'failed'), ne(workspaces.taskError, '')),
          and(
            eq(workspaces.taskState, 'ready'),
            isNotNull(workspaces.taskFinishRequest),
          ),
          missingInitialConversation(db),
        ),
      ),
    )
    .orderBy(asc(workspaces.id))
    .limit(pageSize)
    .prepare();

  let cursor = 0;
  while (!signal?.aborted) {
    const rows = query.all({ cursor });
    for (const row of rows) {
      if (signal?.aborted) return;
      yield row;
    }
    if (rows.length < pageSize) return;
    cursor = rows[rows.length - 1].id;
    await yieldToRuntime();
  }
}

/** A conversation or finish can land while another recovered task is running. */
export function prepareTaskMissingConversation(
  db: DrizzleDB,
  taskId: number,
): boolean {
  return (
    db
      .update(workspaces)
      .set({ taskState: 'preparing', updatedAt: new Date().toISOString() })
      .where(
        and(
          eq(workspaces.id, taskId),
          isNull(workspaces.archivedAt),
          missingInitialConversation(db),
        ),
      )
      .run().changes > 0
  );
}
