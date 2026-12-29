import type { InboxDecision, InboxDetail, InboxEvent, InboxOutcome, InboxPage, InboxQuery } from '@elevenex/shared';
import { invalidResponse } from './transport';
import { boolean, count, id, list, nullable, object, optional, savedCommitId, text, word } from './workspace-values';

const nullableId = (value: unknown) => value === null ? null : id(value);
const content = (value: unknown) => text(value, 65_536);

function outcome(value: unknown): InboxOutcome {
  const raw = object(value);
  return {
    id: id(raw['id']), projectId: nullableId(raw['projectId']), project: text(raw['project'], 128),
    taskId: id(raw['taskId']), ownerId: id(raw['ownerId']), owner: text(raw['owner'], 256),
    role: word(raw['role'], ['main', 'lead', 'worker']), parentId: nullableId(raw['parentId']),
    title: text(raw['title'], 512), headline: content(raw['headline']),
    state: word(raw['state'], ['active', 'paused', 'stopped', 'recovery', 'ready', 'accepted']),
    priority: boolean(raw['priority']), running: boolean(raw['running']), decisions: count(raw['decisions']),
    resultId: nullableId(raw['resultId']), generation: id(raw['generation']), revision: id(raw['revision']),
    updatedAt: count(raw['updatedAt']),
  };
}

function event(value: unknown): InboxEvent {
  const raw = object(value);
  return {
    id: id(raw['id']), kind: word(raw['kind'], ['goal', 'message', 'correction', 'reply', 'activity', 'finding',
      'decision', 'answer', 'result', 'control', 'recovery']),
    text: content(raw['text']), authorId: nullableId(raw['authorId']), revision: id(raw['revision']), at: count(raw['at']),
    sourceId: nullableId(raw['sourceId']), evidence: nullable(raw['evidence'], 65_536), gaps: nullable(raw['gaps'], 65_536),
    candidate: raw['candidate'] === null ? null : savedCommitId(raw['candidate']), stale: boolean(raw['stale']),
  };
}

function decision(value: unknown): InboxDecision {
  const raw = object(value);
  return {
    id: id(raw['id']), question: content(raw['question']), choices: list(raw['choices'], 8, content),
    recommendation: content(raw['recommendation']), affected: content(raw['affected']),
  };
}

function checkPage(items: readonly { readonly id: number }[], cursor: number | null, before?: number): void {
  if ((cursor !== null && cursor !== items.at(-1)?.id) ||
      items.some((row, i) => row.id >= (i === 0 ? before ?? Infinity : items[i - 1]!.id))) throw invalidResponse();
}

export function inboxPage(value: unknown, query: InboxQuery & { readonly limit: number }): InboxPage {
  const raw = object(value);
  const page = {
    items: list(raw['items'], query.limit, outcome), before: nullableId(raw['before']),
    attention: count(raw['attention']), ready: count(raw['ready']),
    ...optional(raw, 'lead', outcome), ...optional(raw, 'main', outcome), ...optional(raw, 'mainReady', boolean),
  };
  checkPage(page.items, page.before, query.before);
  if ((page.main && page.main.role !== 'main') ||
      (page.lead && (page.lead.role !== 'lead' || page.lead.projectId !== query.projectId)) ||
      (query.projectId !== undefined && page.items.some(row => row.projectId !== query.projectId))) throw invalidResponse();
  return page;
}

export function inboxDetail(value: unknown, outcomeId: number, before?: number): InboxDetail {
  const raw = object(value);
  const detail = {
    outcome: outcome(raw['outcome']), goal: content(raw['goal']), brief: content(raw['brief']),
    decisions: list(raw['decisions'], 8, decision),
    result: raw['result'] === null ? null : event(raw['result']),
    events: list(raw['events'], 32, event), before: nullableId(raw['before']),
  };
  checkPage(detail.events, detail.before, before);
  if (detail.outcome.id !== outcomeId ||
      (detail.result && (detail.result.kind !== 'result' || detail.result.id !== detail.outcome.resultId)) ||
      new Set(detail.decisions.map(row => row.id)).size !== detail.decisions.length) throw invalidResponse();
  return detail;
}
