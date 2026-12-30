import type { BackendClient } from '../backend-client/client';
import { requestBackendJson } from '../backend-client/transport';
import { transferReply, TransferError, type TransferOperation } from './transfer-contracts';

interface TransferLease { readonly windowId: number; readonly scopeId: string; readonly taskId: number; readonly generation: string }
/** A transfer keeps its original backend lease, including during cleanup. No
 * prompt, chunk or commit is retried when a connection changes. */
export function codeTransferCall(client: BackendClient, lease: TransferLease, current: () => boolean, lifetime: AbortSignal) {
  return async (operation: TransferOperation, body: object, signal: AbortSignal): Promise<unknown> => {
    if (!current()) throw new TransferError('Task connection changed. Start a new transfer after reconnecting.');
    const result = await client.execute(lease.windowId, lease.scopeId, null, operation.startsWith('upload-') || operation === 'mkdir', async (endpoint, cancellation) => requestBackendJson(endpoint, {
      path: `/api/code-workspaces/${lease.taskId}/${operation}`, method: 'POST', body: { ...body, identity: lease.generation }, limit: 512 * 1024,
    }, cancellation), 30_000, AbortSignal.any([lifetime, signal]));
    if (!result.ok) {
      if (operation === 'upload-commit' && (result.error.code === 'outcome-unknown' || result.error.code === 'stale-scope'))
        throw new TransferError('Transfer interrupted. A file may have completed. Refresh and review the destination before starting another transfer.', true);
      throw new TransferError(result.error.reason ? result.error.message + ' Completed files were kept.'
        : 'Transfer failed. Check the connection and try again. Completed files were kept.');
    }
    if (!current()) throw new TransferError('Task connection changed. Review completed files before starting a new transfer.', operation === 'upload-commit');
    try { return transferReply(operation, result.value); }
    catch (error) {
      if (operation === 'upload-commit') throw new TransferError('Upload could not be confirmed. Refresh and review the destination before uploading again.', true);
      throw error;
    }
  };
}
