import type { workspaces } from '../database/schema/index.js';

/** Older lead workspaces own a snapshot and still follow its Git lifecycle. */
export function isLeadDirectory(workspace: Pick<typeof workspaces.$inferSelect, 'role' | 'checkoutMode'>) {
  return workspace.role === 'lead_checkout' && workspace.checkoutMode === 'directory';
}
