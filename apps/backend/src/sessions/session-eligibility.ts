import { inArray, sql } from 'drizzle-orm';
import { sessions, workspaces } from '../database/schema/index.js';
import { TASK_CHECKOUT_MODES } from '../tasks/task.types.js';

// Sessions without a workspace (including older missions) are still valid.
// Correlate by primary key so authentication never enumerates the task list.
export function supportedSessionWorkspace() {
  return sql`(${sessions.workspaceId} IS NULL OR EXISTS (
    SELECT 1 FROM ${workspaces}
    WHERE ${workspaces.id} = ${sessions.workspaceId}
      AND ${inArray(workspaces.checkoutMode, TASK_CHECKOUT_MODES)}
  ))`;
}
