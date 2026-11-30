import { ORCHESTRATOR_PAGE_SIZE, isTaskArtefactId, type OrchestratorPage, type OrchestratorSummary,
  type OrchestratorQuestion, type OrchestratorWork, type OrchestratorWorkQuery } from '@elevenex/shared';
import { chatObject, chatText } from './session-chat-values';
import { invalidResponse } from './transport';

function number(value: unknown, min = 1): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) throw invalidResponse();
  return value;
}
const optionalId = (value: unknown) => value === null ? null : number(value);
const optionalText = (value: unknown, max: number) => value === null ? null : chatText(value, max);

export function orchestratorSummary(value: unknown): OrchestratorSummary {
  const row = chatObject(value);
  if (row['unconfirmedReturns'] !== undefined && row['unconfirmedReturns'] !== true) throw invalidResponse();
  return { sessionId: number(row['sessionId']), workspaceId: number(row['workspaceId']), projectId: number(row['projectId']),
    repoId: number(row['repoId']), repoName: chatText(row['repoName'], 256), name: chatText(row['name'], 160),
    status: chatText(row['status'], 40), pendingQuestions: number(row['pendingQuestions'], 0), ...(row['unconfirmedReturns'] === true ? { unconfirmedReturns: true } : {}) };
}

function page<T>(value: unknown, parse: (entry: unknown) => T, id: (item: T) => number, after?: number): OrchestratorPage<T> {
  const row = chatObject(value), entries = row['items'];
  if (!Array.isArray(entries) || entries.length > ORCHESTRATOR_PAGE_SIZE) throw invalidResponse();
  const items = entries.map(parse), next = optionalId(row['next']);
  let previous = after ?? Infinity;
  for (const item of items) {
    if (id(item) >= previous) throw invalidResponse();
    previous = id(item);
  }
  if (next !== null && (!items.length || next !== previous)) throw invalidResponse();
  return { items, next };
}

export function orchestratorList(value: unknown, projectId: number | null, after?: number) {
  const result = page(value, orchestratorSummary, item => item.sessionId, after);
  if (projectId !== null && result.items.some(item => item.projectId !== projectId)) throw invalidResponse();
  return result;
}

function question(value: unknown): OrchestratorQuestion {
  const row = chatObject(value), ref = chatObject(row['artefact']), id = ref['id'], options = row['options'], delivery = row['delivery'];
  if (!isTaskArtefactId(id) || !Array.isArray(options) || options.length > 4 ||
      (delivery !== null && delivery !== 'pending' && delivery !== 'accepted' && delivery !== 'failed' && delivery !== 'unconfirmed')) throw invalidResponse();
  const source = row['source'] === undefined ? undefined : chatObject(row['source']);
  const answer = optionalText(row['answer'], 4000);
  if ((answer === null) !== (delivery === null)) throw invalidResponse();
  return { id: number(row['id']), question: chatText(row['question'], 240), recommendation: optionalText(row['recommendation'], 500),
    ...(source ? { source: { sessionId: number(source['sessionId']), taskId: number(source['taskId']), name: chatText(source['name'], 160),
      ...(source['requestId'] === undefined ? {} : { requestId: chatText(source['requestId'], 1000) }) } } : {}),
    options: options.map(option => chatText(option, 160)), answer, delivery, artefact: { taskId: number(ref['taskId']), id, revision: number(ref['revision']) } };
}

export function orchestratorWork(value: unknown, query: OrchestratorWorkQuery): OrchestratorWork {
  const row = chatObject(value);
  if (row['sessionId'] !== query.sessionId) throw invalidResponse();
  const questions = page(row['questions'], question, item => item.id, query.questionsAfter);
  if (questions.items.some(item => (item.answer !== null) !== !!query.answered)) throw invalidResponse();
  const tasks = page(row['tasks'], entry => {
    const task = chatObject(entry);
    return { id: number(task['id']), name: chatText(task['name'], 256), state: chatText(task['state'], 40),
      sessionId: optionalId(task['sessionId']), parentTaskId: optionalId(task['parentTaskId']) };
  }, item => item.id, query.tasksAfter);
  const raw = row['unconfirmedReturns'];
  if (raw !== undefined && (!Array.isArray(raw) || raw.length > 16)) throw invalidResponse();
  const unconfirmedReturns = raw?.map(entry => {
    const item = chatObject(entry);
    return { assignmentId: number(item['assignmentId']), sessionId: number(item['sessionId']), taskId: number(item['taskId']), name: chatText(item['name'], 160) };
  });
  return { sessionId: query.sessionId, pendingQuestions: number(row['pendingQuestions'], 0), tasks, questions, ...(unconfirmedReturns ? { unconfirmedReturns } : {}) };
}
