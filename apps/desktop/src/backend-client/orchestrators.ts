import {
  leadOperations, type BackendResult, type LeadMessagePage, type LeadMessagesInput,
} from '@elevenex/shared';
import { handleForWindow, type TrustedSender } from '../ipc';
import type { BackendClient } from './client';
import { invalidResponse, requestBackendJson } from './transport';

function matchesMessagePage(input: LeadMessagesInput, page: LeadMessagePage): boolean {
  const { root, messages, nextBefore } = page;
  if (input.checkMessageId !== undefined &&
      (messages.length !== 1 || messages[0]?.id !== input.checkMessageId || messages[0].author !== 'user'))
    return false;
  if (root?.id !== input.rootId || (root && (root.leadId !== input.leadId || root.rootId !== null)))
    return false;
  const side = input.view === undefined ? root?.side ?? false : input.view === 'side';
  if ((root && root.side !== side) || messages.length > (input.limit ?? 100))
    return false;

  // The Threads index is ordered by activity, so root ids can run backwards.
  const threads = !root && input.view === 'threads';
  const seen = new Set<number>();
  let previous = 0;
  for (const message of messages) {
    if (message.leadId !== input.leadId || message.rootId !== (root?.id ?? null) ||
        message.side !== side || seen.has(message.id))
      return false;
    seen.add(message.id);
    const position = threads ? message.lastReplyId : message.id;
    if (position === undefined || position <= previous ||
        (input.before !== undefined && position >= input.before) ||
        (threads && (!message.replyCount || position <= message.id)))
      return false;
    previous = position;
  }
  return nextBefore === undefined ||
    nextBefore === (threads ? messages[0]?.lastReplyId : messages[0]?.id);
}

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
    matches?: (input: I, result: O) => boolean,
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
        ...(name === 'leadSendMessage' && { leadResponseVersion: 1 }),
        ...((name === 'leadsGet' || name === 'workStartAgentCatalog') && { antigravityLeads: true }),
      };
      return client.execute(
        windowId,
        scope,
        contract.mutation ? null : name + JSON.stringify(input),
        contract.mutation,
        async (endpoint, signal) => {
          // A bounded 1 MiB window can include a separate root with cards.
          const limit = name === 'leadMessages' ? 2 * 1024 * 1024 : 512 * 1024;
          const value = await requestBackendJson(
            endpoint,
            { path, method: 'POST', body, limit },
            signal,
          );
          try {
            const result = contract.result(value);
            if (matches && !matches(input, result)) throw invalidResponse();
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
      'orchestrators:leadMessages',
      trusted,
      handler('leadMessages', leadOperations.leadMessages, matchesMessagePage),
    ),
    handleForWindow(
      'orchestrators:leadSendMessage',
      trusted,
      handler('leadSendMessage', leadOperations.leadSendMessage, (input, message) => {
        const side = input.rootId === undefined ? input.side ?? false : input.side;
        return message.author === 'user' && message.leadId === input.leadId &&
          message.requestId === input.requestId && message.rootId === (input.rootId ?? null) &&
          (side === undefined || message.side === side);
      }),
    ),
    handleForWindow(
      'orchestrators:leadMarkRead',
      trusted,
      handler('leadMarkRead', leadOperations.leadMarkRead),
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
