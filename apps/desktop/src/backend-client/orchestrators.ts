import { leadOperations, type BackendResult } from '@elevenex/shared';
import { handleForWindow, type TrustedSender } from '../ipc';
import type { BackendClient } from './client';
import { invalidResponse, requestBackendJson } from './transport';

export function registerOrchestratorIpc(
  client: BackendClient,
  trusted: TrustedSender,
): () => void {
  function handler<I, O>(
    name: keyof typeof leadOperations,
    contract: {
      input: (raw: unknown) => I;
      result: (raw: unknown) => O;
      mutation: boolean;
    },
  ) {
    return (
      windowId: number,
      ...args: [scopeId: string, input: I]
    ): Promise<BackendResult<O>> => {
      const [scope, raw] = args;
      if (
        args.length !== 2 ||
        typeof scope !== 'string' ||
        !/^[a-f0-9-]{36}$/.test(scope)
      )
        throw new Error('Invalid backend scope.');
      const input = contract.input(raw);
      const path = '/api/desktop-workspace/orchestrators/' + name;
      const body = {
        input,
        ...(name === 'leadsGet' && { leadHostVersion: 1 }),
        ...((name === 'leadsGet' || name === 'workStartAgentCatalog') && { antigravityLeads: true }),
      };
      return client.execute(
        windowId,
        scope,
        contract.mutation ? null : name + JSON.stringify(input),
        contract.mutation,
        async (endpoint, signal) => {
          const value = await requestBackendJson(
            endpoint,
            { path, method: 'POST', body, limit: 512 * 1024 },
            signal,
          );
          try {
            const result = contract.result(value);
            if (name === 'workStartAgentCatalog' && input && typeof input === 'object' &&
                'provider' in input && input.provider !== undefined &&
                (!result || typeof result !== 'object' || !('provider' in result) || result.provider !== input.provider))
              throw invalidResponse();
            if (
              typeof input === 'number' &&
              ['leadsGet', 'decisionsGet', 'briefsGet'].includes(name) &&
              (!result ||
                typeof result !== 'object' ||
                Reflect.get(result, 'id') !== input)
            )
              throw invalidResponse();
            return result;
          } catch {
            throw invalidResponse();
          }
        },
        // These wait for Git or provider work before replying.
        name === 'tasksCreateWithSession' || name === 'leadsClose' ||
          name === 'leadsNewConversation'
          ? 130000
          : 30000,
      );
    };
  }
  const cleanups = [
    handleForWindow(
      'orchestrators:workStartAgentCatalog',
      trusted,
      handler('workStartAgentCatalog', leadOperations.workStartAgentCatalog),
    ),
    handleForWindow(
      'orchestrators:leadsList',
      trusted,
      handler('leadsList', leadOperations.leadsList),
    ),
    handleForWindow(
      'orchestrators:leadsGet',
      trusted,
      handler('leadsGet', leadOperations.leadsGet),
    ),
    handleForWindow(
      'orchestrators:leadsCreate',
      trusted,
      handler('leadsCreate', leadOperations.leadsCreate),
    ),
    handleForWindow(
      'orchestrators:leadsUpdate',
      trusted,
      handler('leadsUpdate', leadOperations.leadsUpdate),
    ),
    handleForWindow(
      'orchestrators:leadsPause',
      trusted,
      handler('leadsPause', leadOperations.leadsPause),
    ),
    handleForWindow(
      'orchestrators:leadsResume',
      trusted,
      handler('leadsResume', leadOperations.leadsResume),
    ),
    handleForWindow(
      'orchestrators:leadsRetry',
      trusted,
      handler('leadsRetry', leadOperations.leadsRetry),
    ),
    handleForWindow(
      'orchestrators:leadsNewConversation',
      trusted,
      handler('leadsNewConversation', leadOperations.leadsNewConversation),
    ),
    handleForWindow(
      'orchestrators:leadsPreviewClose',
      trusted,
      handler('leadsPreviewClose', leadOperations.leadsPreviewClose),
    ),
    handleForWindow(
      'orchestrators:leadsClose',
      trusted,
      handler('leadsClose', leadOperations.leadsClose),
    ),
    handleForWindow(
      'orchestrators:leadsAdoptTask',
      trusted,
      handler('leadsAdoptTask', leadOperations.leadsAdoptTask),
    ),
    handleForWindow(
      'orchestrators:leadsReleaseTask',
      trusted,
      handler('leadsReleaseTask', leadOperations.leadsReleaseTask),
    ),
    handleForWindow(
      'orchestrators:leadsMessageAgent',
      trusted,
      handler('leadsMessageAgent', leadOperations.leadsMessageAgent),
    ),
    handleForWindow(
      'orchestrators:leadsStopAgent',
      trusted,
      handler('leadsStopAgent', leadOperations.leadsStopAgent),
    ),
    handleForWindow(
      'orchestrators:leadsRules',
      trusted,
      handler('leadsRules', leadOperations.leadsRules),
    ),
    handleForWindow(
      'orchestrators:leadsRevokeRule',
      trusted,
      handler('leadsRevokeRule', leadOperations.leadsRevokeRule),
    ),
    handleForWindow(
      'orchestrators:decisionsList',
      trusted,
      handler('decisionsList', leadOperations.decisionsList),
    ),
    handleForWindow(
      'orchestrators:decisionsGet',
      trusted,
      handler('decisionsGet', leadOperations.decisionsGet),
    ),
    handleForWindow(
      'orchestrators:decisionsAnswer',
      trusted,
      handler('decisionsAnswer', leadOperations.decisionsAnswer),
    ),
    handleForWindow(
      'orchestrators:briefsGet',
      trusted,
      handler('briefsGet', leadOperations.briefsGet),
    ),
    handleForWindow(
      'orchestrators:tasksCreateWithSession',
      trusted,
      handler('tasksCreateWithSession', leadOperations.tasksCreateWithSession),
    ),
  ];
  return () => cleanups.forEach((stop) => stop());
}
