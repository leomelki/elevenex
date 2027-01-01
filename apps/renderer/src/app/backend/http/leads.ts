import type { LeadDetail, LeadGoal, LeadPage, LeadProof, LeadQuestion, LeadReceipt, LeadWorker } from '@elevenex/shared';
import { invalidResponse } from './transport';
import { boolean, count, id, list, nullable, object, text, uuid } from './workspace-values';

type Row = Record<string, unknown>;
const words = (value: unknown) => text(value, 4096);
const strings = (value: unknown, length: number) => list(value, length, words);
const target = (row: Row) => ({ task: id(row['task']), session: id(row['session']) });
const identity = (row: Row) => ({
  ...target(row), project: id(row['project']), title: words(row['title']), next: words(row['next']),
  revision: id(row['revision']), paused: boolean(row['paused']),
});
function member<const T extends string>(value: unknown, ...choices: T[]): T {
  const match = choices.find(item => item === value);
  if (!match) throw invalidResponse();
  return match;
}

export function leadPage(value: unknown): LeadPage {
  const page = object(value);
  const card = (item: unknown) => {
    const row = object(item), q = row['question'] === null ? null : object(row['question']);
    return { ...identity(row), done: count(row['done']), children: list(row['children'], 64, child => {
      const w = object(child);
      return { ...target(w), name: words(w['name']) };
    }), question: q && { id: uuid(q['id']), created: id(q['created']), deferred: boolean(q['deferred']),
      urgent: boolean(q['urgent']), blocked: count(q['blocked']), title: words(q['title']), reason: words(q['reason']) } };
  };
  return { more: boolean(page['more']), items: list(page['items'], 32, card),
    requests: page['requests'] === undefined ? [] : list(page['requests'], 64, item => {
      const row = object(item);
      return { ...target(row), name: words(row['name']), project: id(row['project']), projectName: words(row['projectName']) };
    }), moreRequests: page['moreRequests'] === undefined ? false : boolean(page['moreRequests']),
    running: page['running'] === undefined ? [] : list(page['running'], 4096, id),
    pinned: page['pinned'] === undefined ? [] : list(page['pinned'], 33, card) };
}

function worker(value: unknown): LeadWorker {
  const row = object(value);
  return { ...target(row), name: words(row['name']), group: words(row['group']), branch: words(row['branch']),
    agent: words(row['agent']), brief: words(row['brief']), after: list(row['after'], 16, id), scope: strings(row['scope'], 12),
    role: member(row['role'], 'builder', 'verifier', 'investigator'), note: words(row['note']), tip: nullable(row['tip']),
    changed: id(row['changed']), state: member(row['state'], 'planned', 'assigned', 'blocked', 'held', 'failed', 'returned', 'integrated', 'checked') };
}

function question(value: unknown): LeadQuestion | null {
  if (value === null) return null;
  const row = object(value), q = object(row['choice']), measures = strings(q['measures'], 6);
  const options = list(q['options'], 4, item => {
    const option = object(item), values = strings(option['values'], 6);
    if (values.length !== measures.length) throw invalidResponse();
    return { title: words(option['title']), risk: words(option['risk']), values, impacts: list(option['impacts'], 12, input => {
      const impact = object(input);
      return { task: id(impact['task']), brief: words(impact['brief']) };
    }) };
  });
  const recommend = count(q['recommend']);
  if (options.length < 2 || recommend >= options.length) throw invalidResponse();
  const better = q['better'] === undefined ? [] : list(q['better'], 6, index => {
    if (typeof index !== 'number' || !Number.isInteger(index) || index < -1 || index >= options.length) throw invalidResponse();
    return index;
  });
  return { id: uuid(row['id']), deferred: boolean(row['deferred']), choice: {
    title: words(q['title']), reason: words(q['reason']), evidence: words(q['evidence']), waiting: words(q['waiting']),
    continues: words(q['continues']), delegable: boolean(q['delegable']), measures, options, better, recommend,
  } };
}

function proof(value: unknown): LeadProof | null {
  if (value === null) return null;
  const row = object(value);
  const trial = row['result'] === null ? null : object(row['result']);
  return { ...target(row), candidate: text(row['candidate'], 64), checker: words(row['checker']), stale: boolean(row['stale']), accepted: boolean(row['accepted']),
    ...(trial ? { result: { id: text(trial['id'], 256), version: id(trial['version']), title: words(trial['title']) } } : {}),
    gaps: words(row['gaps']), risk: words(row['risk']), undo: words(row['undo']), checks: list(row['checks'], 8, item => {
      const check = object(item);
      return { criterion: words(check['criterion']), observation: words(check['observation']), verdict: member(check['verdict'], 'passed', 'failed', 'untested') };
    }) };
}

export function leadDetail(value: unknown, task: number): LeadDetail {
  const raw = object(value), row = object(raw['goal']), limits = object(row['limits']);
  if (row['task'] !== task) throw invalidResponse();
  const goal: LeadGoal = { ...identity(row), candidate: text(row['candidate'], 64), branch: words(row['branch']), brief: text(row['brief'], 8000),
    summary: words(row['summary']), criteria: strings(row['criteria'], 8), changes: strings(row['changes'], 12), used: count(row['used']),
    workers: list(row['workers'], 64, worker), question: question(row['question']), proof: proof(row['proof']),
    dated: row['dated'] === undefined ? [] : list(row['dated'], 12, count),
    canUndo: row['undo'] !== null && !!object(row['undo']),
    ...(row['undo'] === null ? {} : { chosen: text(object(row['undo'])['chosen'] ?? '', 4096) }),
    limits: { parallel: id(limits['parallel']), assignments: id(limits['assignments']), integrate: boolean(limits['integrate']),
      builder: nullable(limits['builder']), investigator: nullable(limits['investigator']), verifier: nullable(limits['verifier']) },
  };
  return { goal, problem: nullable(raw['problem']), live: list(raw['live'], 65, item => {
    const entry = object(item);
    return { session: id(entry['session']), status: words(entry['status']), agent: words(entry['agent']),
      ...(entry['harness'] === undefined ? {} : { harness: words(entry['harness']) }), doing: nullable(entry['doing'] ?? null) };
  }) };
}

export function leadReceipt(value: unknown, task: number): LeadReceipt {
  const raw = object(value);
  if (raw['task'] !== task) throw invalidResponse();
  return { ...target(raw), revision: id(raw['revision']), prompt: nullable(raw['prompt']), delivery: nullable(raw['delivery']),
    child: raw['child'] === null ? null : id(raw['child']) };
}
