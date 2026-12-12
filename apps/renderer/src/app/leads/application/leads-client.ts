import type { BackendClientError, BackendResult, ElevenexBridge, LeadInput, LeadOperation, LeadResult } from '@elevenex/shared';

/**
 * Calls one named Leads operation on the scope that supplied its IDs. Older
 * desktops/engines omit the optional bridge method: that is "unavailable", never
 * a generic dispatch. A thrown IPC failure after dispatch is an unknown outcome
 * for mutations; callers reconcile durable state before offering a retry.
 */
export async function callLead<K extends LeadOperation>(
  bridge: ElevenexBridge, operation: K, scopeId: string, input: LeadInput<K>,
): Promise<BackendResult<LeadResult<K>>> {
  const method = bridge[operation] as ((scope: string, value: LeadInput<K>) => Promise<BackendResult<LeadResult<K>>>) | undefined;
  if (!method) return failure('unavailable', 'This machine needs an update before it can run leads.');
  try { return await method.call(bridge, scopeId, input); }
  catch { return failure('outcome-unknown', 'The machine did not confirm this change.'); }
}

export function failure(code: BackendClientError['code'], message: string): { readonly ok: false; readonly error: BackendClientError } {
  return { ok: false, error: { code, message } };
}

/** Errors after which a mutation may have been applied by the backend. */
export function outcomeUnknown(error: BackendClientError): boolean {
  return error.code === 'outcome-unknown' || error.code === 'transport' || error.code === 'timeout';
}
