import type { BackendResult, InboxApi, InboxCommand, InboxQuery, InboxReceipt } from '@elevenex/shared';
import type { HttpClient } from './client';
import { inboxDetail, inboxPage } from './inbox-values';
import { invalidResponse, requestBackendJson } from './transport';
import { boolean, id, object, optional, text, uuid } from './workspace-values';

const base = '/api/desktop-workspace/inbox';

function message(value: unknown): string {
  const input = text(value, 16_384);
  if (!input.trim()) throw new Error('Write a message first.');
  return input;
}

/** Whitelist fields by intent. In particular a question cannot silently change the goal. */
function command(value: unknown): InboxCommand {
  const raw = object(value), requestId = uuid(raw['requestId']), kind = raw['kind'];
  if (kind === 'main') return { requestId, kind, text: message(raw['text']) };
  if (kind === 'new') return {
    requestId, kind, projectId: id(raw['projectId']), text: message(raw['text']),
    ...optional(raw, 'repoId', id), ...optional(raw, 'title', value => text(value, 100)),
  };
  const target = { requestId, outcomeId: id(raw['outcomeId']), generation: id(raw['generation']), revision: id(raw['revision']) };
  switch (kind) {
    case 'message':
    case 'steer':
      return {
        ...target, kind, text: message(raw['text']), ...optional(raw, 'resultId', id),
        ...optional(raw, 'recipientId', id), ...optional(raw, 'projectWide', boolean),
      };
    case 'answer':
      return { ...target, kind, decisionId: id(raw['decisionId']), text: message(raw['text']) };
    case 'pause':
    case 'resume':
    case 'prioritize':
    case 'stop':
      return { ...target, kind, ...optional(raw, 'projectWide', boolean) };
    case 'handoff':
      return { ...target, kind };
    case 'accept':
      return { ...target, kind, resultId: id(raw['resultId']) };
    default:
      throw new Error('Unknown Inbox action.');
  }
}

function receipt(value: unknown, requestId: string, outcome?: number): InboxReceipt {
  const raw = object(value), outcomeId = id(raw['outcomeId']);
  if (raw['requestId'] !== requestId || (outcome !== undefined && outcomeId !== outcome)) throw invalidResponse();
  return { requestId, outcomeId, eventId: id(raw['eventId']), revision: id(raw['revision']), generation: id(raw['generation']) };
}

function query(input: unknown): InboxQuery & { readonly limit: number } {
  const raw = object(input), limit = raw['limit'] === undefined ? 40 : id(raw['limit']);
  if (limit > 80) throw new Error('Inbox pages can contain at most 80 goals.');
  return { limit, ...optional(raw, 'before', id), ...optional(raw, 'projectId', id), ...optional(raw, 'attentionOnly', boolean) };
}

export function createInboxApi(client: HttpClient): InboxApi {
  function read<T>(scope: string, path: string, parse: (value: unknown) => T): Promise<BackendResult<T>> {
    return client.execute(scope, path, false, async (endpoint, signal) =>
      parse(await requestBackendJson(endpoint, { path, limit: 4 * 1024 * 1024 }, signal)));
  }
  return {
    inbox(scope, input) {
      const page = query(input);
      const params = new URLSearchParams(Object.entries(page).map(([field, value]) => [field, String(value)]));
      return read(scope, base + '?' + params, value => inboxPage(value, page));
    },
    inboxDetail(scope, outcomeId, before) {
      const path = base + '/' + id(outcomeId) + (before === undefined ? '' : '?before=' + id(before));
      return read(scope, path, value => inboxDetail(value, outcomeId, before));
    },
    inboxReceipt(scope, requestId) {
      return read(scope, base + '/receipts/' + uuid(requestId), value => value === null ? null : receipt(value, requestId));
    },
    inboxCommand(scope, input) {
      const body = command(input);
      return client.execute(scope, null, true, async (endpoint, signal) => {
        const value = await requestBackendJson(endpoint, { path: base + '/commands', method: 'POST', body, limit: 4096 }, signal);
        return receipt(value, body.requestId, 'outcomeId' in body ? body.outcomeId : undefined);
      }, 180_000);
    },
  };
}
