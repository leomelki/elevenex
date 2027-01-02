import { isTaskArtefactId, type LeadDetail, type LeadEvidence, type LeadGoal, type LeadPage, type LeadProof, type LeadQuestion, type LeadReceipt, type LeadRepo, type LeadTalk, type LeadWorker } from '@elevenex/shared';
import { invalidResponse } from './transport';
import { boolean, count, id, list, nullable, object, optional, text, uuid } from './workspace-values';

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

/** The field unless it is absent or null. */
const given = <K extends string, T>(row: Row, name: K, parse: (value: unknown) => T) => row[name] === null ? {} : optional(row, name, parse);

function talks(value: unknown, desk = false): readonly LeadTalk[] {
  return list(value ?? [], desk ? 1 : 8, item => {
    const row = object(item);
    return { id: uuid(row['id']), item: nullable(row['item'] ?? null), at: id(row['at']), text: text(row['text'], desk ? 480 : 16000),
      unread: count(row['unread'] ?? 0), held: boolean(row['held'] ?? false),
      state: member(row['state'], 'waiting', 'replying', 'answered', 'stopped'), cut: boolean(row['cut']),
      tasks: list(row['tasks'], 64, id), reply: text(row['reply'], desk ? 960 : 4000) };
  });
}

function started(value: unknown): Readonly<Record<number, number>> {
  const entries = Object.entries(object(value ?? {}));
  if (entries.length > 4096) throw invalidResponse();
  return Object.fromEntries(entries.map(([session, at]) => [id(Number(session)), id(at)]));
}

export function leadPage(value: unknown): LeadPage {
  const page = object(value);
  const card = (item: unknown) => {
    const row = object(item), q = row['question'] === null ? null : object(row['question']);
    return { ...identity(row), done: count(row['done']), talks: talks(row['talks'], true),
      ...(row['repos'] == null ? {} : { repoNames: strings(row['repos'], 20) }),
      ...given(row, 'support', value => list(value, 64, id)),
      ...given(row, 'troubles', value => list(value, 64, item => {
        const trouble = object(item);
        return { task: id(trouble['task']), repo: words(trouble['repo']), kind: member(trouble['kind'], 'setup', 'left') };
      })),
      projectName: row['projectName'] === undefined ? undefined : words(row['projectName']),
      checks: list(row['checks'] ?? [], 8, state => member(state, 'passed', 'failed', 'untested', 'open')),
      accepted: boolean(row['accepted'] ?? false), checking: boolean(row['checking'] ?? false), stale: boolean(row['stale'] ?? false),
      closing: row['closed'] != null && id(row['closed']) > 0, stopped: boolean(row['stopped'] ?? false),
      headline: text(row['headline'] ?? '', 120), children: list(row['children'], 64, child => {
      const w = object(child);
      return { ...target(w), name: words(w['name']), finished: boolean(w['finished'] ?? false),
        state: member(w['state'] ?? 'planned', 'planned', 'assigned', 'blocked', 'held', 'failed', 'returned', 'integrated', 'checked'),
        replaces: w['replaces'] == null ? null : id(w['replaces']) };
    }), question: q && { id: uuid(q['id']), created: id(q['created']), deferred: boolean(q['deferred']),
      urgent: boolean(q['urgent']), blocked: count(q['blocked']), title: words(q['title']), reason: words(q['reason']) } };
  };
  return { more: boolean(page['more']), items: list(page['items'], 32, card),
    // The first release with nullable limits always sent started, even on an empty Desk.
    optionalLeadLimits: page['optionalLeadLimits'] === undefined
      ? page['started'] != null : boolean(page['optionalLeadLimits']),
    started: started(page['started']), closed: list(page['closed'] ?? [], 5, item => {
      const row = object(item);
      return { ...target(row), title: words(row['title']), project: id(row['project']), revision: id(row['revision']), published: boolean(row['published']) };
    }),
    requests: page['requests'] === undefined ? [] : list(page['requests'], 64, item => {
      const row = object(item);
      return { ...target(row), name: words(row['name']), project: id(row['project']), projectName: words(row['projectName']) };
    }), moreRequests: page['moreRequests'] === undefined ? false : boolean(page['moreRequests']),
    running: page['running'] === undefined ? [] : list(page['running'], 4096, id),
    pinned: page['pinned'] === undefined ? [] : list(page['pinned'], 177, card) };
}

function worker(value: unknown): LeadWorker {
  const row = object(value);
  return { ...target(row), name: words(row['name']), group: words(row['group']), branch: words(row['branch']),
    replaces: row['replaces'] == null ? null : id(row['replaces']),
    agent: words(row['agent']), brief: words(row['brief']), after: list(row['after'], 16, id), scope: strings(row['scope'], 12),
    role: member(row['role'], 'builder', 'verifier', 'investigator'), note: words(row['note']), tip: nullable(row['tip']),
    changed: id(row['changed']), state: member(row['state'], 'planned', 'assigned', 'blocked', 'held', 'failed', 'returned', 'integrated', 'checked'),
    ...given(row, 'repo', id), ...given(row, 'harness', words), ...given(row, 'why', words),
    ...optional(row, 'model', value => nullable(value)), ...optional(row, 'effort', value => nullable(value)) };
}

const publication = (value: unknown) => {
  const row = object(value);
  return { remote: words(row['remote']), candidate: text(row['candidate'], 64) };
};

function repos(value: unknown): readonly LeadRepo[] {
  const rows = list(value, 20, item => {
    const row = object(item);
    return { repo: id(row['repo']), name: words(row['name']), path: words(row['path']), task: id(row['task']),
      branch: words(row['branch']), candidate: text(row['candidate'], 64), ...given(row, 'published', publication) };
  });
  if (new Set(rows.map(row => row.repo)).size !== rows.length) throw invalidResponse();
  return rows;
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

function evidence(value: unknown): LeadEvidence {
  const row = object(value), kind = member(row['kind'], 'count', 'change', 'shots');
  if (kind === 'shots') {
    const shots = list(row['shots'], 4, item => {
      const image = object(item), key = image['id'];
      if (!isTaskArtefactId(key)) throw invalidResponse();
      return { id: key, version: id(image['version']), label: text(image['label'], 64) };
    });
    if (!shots.length) throw invalidResponse();
    return { kind, shots };
  }
  const unit = text(row['unit'], 40);
  if (kind === 'count') return { kind, unit, value: count(row['value']), items: list(row['items'] ?? [], 48, item => text(item, 64)) };
  const before = row['before'], after = row['after'];
  if (typeof before !== 'number' || typeof after !== 'number' || !Number.isFinite(before) || !Number.isFinite(after)) throw invalidResponse();
  return { kind, unit, before, after };
}

function proof(value: unknown): LeadProof | null {
  if (value === null) return null;
  const row = object(value);
  const trial = row['result'] === null ? null : object(row['result']);
  return { ...target(row), candidate: text(row['candidate'], 64),
    ...given(row, 'candidates', value => list(value, 20, item => {
      const other = object(item);
      return { repo: id(other['repo']), candidate: text(other['candidate'], 64) };
    })), checker: words(row['checker']), stale: boolean(row['stale']), accepted: boolean(row['accepted']),
    checkedAt: count(row['checkedAt'] ?? 0), headline: text(row['headline'] ?? '', 120),
    attempts: list(row['attempts'] ?? [], 8, id),
    open: list(row['open'] ?? [], 6, item => {
      const point = object(item);
      return { kind: member(point['kind'], 'risk', 'untested'), text: text(point['text'], 100) };
    }),
    ...(trial ? { result: { id: text(trial['id'], 256), version: id(trial['version']), title: words(trial['title']) } } : {}),
    gaps: words(row['gaps']), risk: words(row['risk']), undo: words(row['undo']), checks: list(row['checks'], 8, item => {
      const check = object(item);
      return { criterion: words(check['criterion']), observation: words(check['observation']), verdict: member(check['verdict'], 'passed', 'failed', 'untested'),
        ...(check['proof'] == null ? {} : { proof: evidence(check['proof']) }) };
    }) };
}

export function leadDetail(value: unknown, task: number): LeadDetail {
  const raw = object(value), row = object(raw['goal']), limits = object(row['limits']);
  if (row['task'] !== task) throw invalidResponse();
  const closed = row['closed'] == null ? null : object(row['closed']);
  const goal: LeadGoal = { ...identity(row), candidate: text(row['candidate'], 64), branch: words(row['branch']), brief: text(row['brief'], 8000),
    summary: words(row['summary']), criteria: strings(row['criteria'], 8), changes: strings(row['changes'], 12), used: count(row['used']),
    workers: list(row['workers'], 64, worker), question: question(row['question']), proof: proof(row['proof']),
    dated: row['dated'] === undefined ? [] : list(row['dated'], 12, count),
    started: count(row['started'] ?? 0),
    ...(closed ? { closed: { remote: nullable(closed['remote']), at: id(closed['at']) } } : {}),
    ...given(row, 'published', publication),
    ...given(row, 'repos', repos),
    moments: list(row['moments'] ?? [], 24, item => {
      const moment = object(item);
      return { revision: id(moment['revision']), at: id(moment['at']), task: moment['task'] === null ? null : id(moment['task']),
        text: text(moment['text'], 64), kind: member(moment['kind'], 'plan', 'asked', 'decided', 'added', 'joined', 'fixed', 'passed', 'blocked', 'returned', 'failed', 'done', 'pause', 'closed', 'reopened') };
    }),
    canUndo: row['undo'] !== null && !!object(row['undo']),
    ...(row['undo'] === null ? {} : { chosen: text(object(row['undo'])['chosen'] ?? '', 4096) }),
    limits: { parallel: limits['parallel'] == null ? null : id(limits['parallel']), assignments: limits['assignments'] == null ? null : id(limits['assignments']), integrate: boolean(limits['integrate']),
      builder: nullable(limits['builder']), investigator: nullable(limits['investigator']), verifier: nullable(limits['verifier']) },
  };
  const home = goal.repos?.[0];
  if (home && (home.task !== goal.task || home.candidate !== goal.candidate)) throw invalidResponse();
  if (goal.proof && !goal.proof.stale && (goal.proof.candidate !== goal.candidate ||
    goal.proof.candidates?.some(other => goal.repos?.find(row => row.repo === other.repo)?.candidate !== other.candidate) ||
    goal.proof.checks.length !== goal.criteria.length ||
    goal.proof.checks.some((check, index) => check.criterion !== goal.criteria[index]) ||
    !goal.workers.some(w => w.task === goal.proof?.task && w.session === goal.proof.session && w.role === 'verifier'))) throw invalidResponse();
  return { goal, problem: nullable(raw['problem']), talks: talks(raw['talks']), remote: nullable(raw['remote'] ?? null),
    ...given(raw, 'remotes', value => list(value, 20, item => {
      const row = object(item);
      return { repo: id(row['repo']), remote: nullable(row['remote']) };
    })), started: started(raw['started']), live: list(raw['live'], 65, item => {
    const entry = object(item);
    return { session: id(entry['session']), status: words(entry['status']), agent: words(entry['agent']),
      ...(entry['harness'] === undefined ? {} : { harness: words(entry['harness']) }), doing: nullable(entry['doing'] ?? null) };
  }) };
}

export function leadReceipt(value: unknown, task: number): LeadReceipt {
  const raw = object(value);
  if (raw['task'] !== task) throw invalidResponse();
  return { ...target(raw), revision: id(raw['revision']), prompt: nullable(raw['prompt']), delivery: nullable(raw['delivery']),
    ...(raw['closedTasks'] === undefined ? {} : { closedTasks: list(raw['closedTasks'], 65, id) }),
    child: raw['child'] === null ? null : id(raw['child']) };
}
