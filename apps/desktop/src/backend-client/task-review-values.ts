import { isTaskReviewComparison, type TaskReviewWindowContext } from '@elevenex/shared';
import { chatObject, chatText, chatId } from '@elevenex/shared/backend-http';
import { invalidResponse } from './transport';

export function reviewWindowContext(value: unknown): TaskReviewWindowContext {
  const raw = chatObject(value), comparison = raw['comparison'], turn = raw['turn'] === undefined ? undefined : chatObject(raw['turn']);
  if ((!isTaskReviewComparison(comparison) && comparison !== 'turn') || (comparison === 'turn' && !turn) ||
      typeof raw['repositoryAvailable'] !== 'boolean' || (comparison !== 'turn' && !raw['repositoryAvailable'])) throw invalidResponse();
  const source = turn?.['source'];
  if (source !== undefined && source !== 'net' && source !== 'command' && source !== 'provider') throw invalidResponse();
  return { taskId: chatId(raw['taskId']), taskName: chatText(raw['taskName'], 1000), comparison, repositoryAvailable: raw['repositoryAvailable'],
    ...(turn ? { turn: { sessionId: chatId(turn['sessionId']), turnId: chatText(turn['turnId']),
      ...(turn['path'] === undefined ? {} : { path: chatText(turn['path']) }), source } } : {}) };
}
