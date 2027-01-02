import type { LeadGoal, LeadMoment, LeadRepo, LeadWorker, SessionAgentUpdate, SessionChatItem, SessionChatTurnTimelineRow } from '@elevenex/shared';
import { previewChatState, type SessionChatFixture } from '../session-chat-fixture';

export const PRICES = 208;
const LEAD = PRICES * 10;
const candidate = '05c3dfd826a3a7d1473d1103db80ac7d30b83854';
const branch = 'feat/prices';
const ago = (minutes: number) => Date.now() - minutes * 60_000;
const shop: LeadRepo = { repo: 1, name: 'shop', path: 'C:/code/shop', task: PRICES, branch, candidate };
const api: LeadRepo = { repo: 5, name: 'shop-api', path: 'C:/code/shop-api', task: 209, branch, candidate: 'b7714f0c9de2a1d0a5c84e7be1127f03c2a90d16' };

const astra = { harness: 'codex', model: 'gpt-6.3-astra', effort: 'high' };
const opus = { harness: 'claude', model: 'opus', effort: 'high' };
const gemini = { harness: 'antigravity', model: 'gemini-3.5-pro', effort: 'medium' };
function worker(task: number, name: string, state: LeadWorker['state'], repo: number, agent: Partial<LeadWorker>, role: LeadWorker['role'] = 'builder'): LeadWorker {
  return { task, session: task * 10, name, group: 'Prices', state, branch: role === 'builder' ? 'task-' + task : '', role, agent: agent.harness ?? 'codex',
    brief: name, scope: ['src'], after: [], note: '', changed: 1, tip: null, repo, ...agent };
}
const workers = [
  worker(401, 'Find every place that shows a price', 'returned', 1, opus, 'investigator'),
  worker(402, 'Compare two sources for exchange rates', 'returned', 5, astra, 'investigator'),
  worker(403, 'Serve the price with its currency', 'integrated', 5, astra),
  worker(404, 'Show the price on the site', 'integrated', 1, astra),
  worker(405, 'Show the price in the app', 'integrated', 1, gemini),
  worker(406, 'Print the price on every receipt, also on the ones that people ask for again', 'integrated', 5, astra),
  worker(407, 'Check the result', 'failed', 1, opus, 'verifier'),
  worker(408, 'Round by currency', 'integrated', 5, astra),
  worker(409, 'Keep the rate of the day', 'integrated', 5, astra),
  { ...worker(410, 'Check it again', 'checked', 1, opus, 'verifier'), replaces: 407 },
];
const criteria = ['Every price has the currency of the buyer', 'Receipts keep the rate of the day', 'The page opens as fast as before'];

export function pricesGoal(revision: number): LeadGoal {
  const moment = (at: number, kind: LeadMoment['kind'], text: string, task: number | null = null): LeadMoment => ({ revision: 1, kind, text, at: ago(at), task });
  return {
    task: PRICES, session: LEAD, project: 1, revision, paused: false, branch, candidate, repos: [shop, api], used: workers.length, workers, criteria, canUndo: false, question: null, changes: [],
    title: 'Show every price in the currency of the buyer on the site, in the app and on receipts, and serve it from one place',
    brief: 'People should see every price in their own currency, on the site, in the app and on receipts.', summary: 'Every price has the currency of the buyer.', next: '',
    limits: { parallel: null, assignments: null, integrate: true, builder: null, investigator: null, verifier: null },
    moments: [moment(6, 'passed', 'All checks passed', 410), moment(11, 'joined', 'Keep the rate of the day', 409), moment(23.2, 'failed', 'Failed · Receipts keep the rat…', 407),
      moment(31.1, 'blocked', 'Blocked · Print the price on ev…', 406), moment(41, 'returned', 'Compare two sources for exchang…', 402), moment(60, 'plan', 'Planned 3 checks')],
    proof: { task: 410, session: 4100, checker: 'claude', candidate, candidates: [{ repo: api.repo, candidate: api.candidate }], stale: false, accepted: false, checkedAt: ago(6), headline: 'Every price has the currency of the buyer.',
      checks: criteria.map(criterion => ({ criterion, verdict: 'passed', observation: 'Opened the site, the app and 12 receipts in four currencies.' })), attempts: [1, 2, 1], gaps: '', risk: '', undo: '' },
  };
}

function record(id: string, kind: SessionChatItem['kind'], text: string, at: number, extra: Partial<SessionChatItem> = {}): SessionChatItem {
  return { id, kind, text, timestamp: new Date(ago(at)).toISOString(), toolId: null, toolName: null, toolKind: null, input: '', error: false, truncated: false, ...extra };
}
/** What an agent reported. Its conversation is named after what it was told, which is not the name of its task. */
export function update(task: number, title: string, reply: string, extra: Partial<SessionAgentUpdate> = {}): SessionAgentUpdate {
  return { session: { sessionId: task * 10, title }, outcome: 'completed', assignmentId: task, reply, ...extra };
}
/** `steered` joined a turn that was running. */
export function returned(id: string, at: number, updates: readonly SessionAgentUpdate[], steered = false): SessionChatItem {
  return record(id, 'user', updates.map(row => row.session.title + ' finished.').join('\n'), at,
    { sender: { session: updates[0]!.session, purpose: 'message', updates, ...(steered ? {} : { startsTurn: true }) } });
}
function call(id: string, name: string, at: number, output: string, error = false): SessionChatItem[] {
  return [record(id, 'tool_use', '', at, { toolId: id, toolName: name, toolKind: 'mcp', input: '{"revision":4}' }),
    record(id + '-result', 'tool_result', output, at - 0.05, { toolId: id, error })];
}

const places = '31 places show a price. All of them go through `formatPrice()` in `src/money.ts`, except these:\n\n' +
  '- The cart total in `src/cart/total.ts` adds the sign itself.\n- Two e-mails have the amount in their template.\n\n' +
  'The app uses the same function, so one change reaches all but those three.';

/**
 * A talk with ten returns. Two failed and one was blocked. Two more come back
 * while somebody reads: `more` is 1 once the first is there, 2 with the second,
 * 3 when the lead has answered.
 */
export function seedPrices(chat: SessionChatFixture, more = 0): void {
  const first = { id: 'first-answer', kind: 'assistant' as const, text: 'I need to know where prices are shown, and where the rates come from. Three agents start with that and with the service.', at: 59 };
  const sealed = 'turn-' + PRICES;
  const timeline: readonly SessionChatTurnTimelineRow[] = [
    { kind: 'call', id: 'plan', toolKind: 'mcp', toolName: 'lead_plan', label: 'Update the plan' },
    { kind: 'call', id: 'assign-refused', toolKind: 'mcp', toolName: 'lead_assign', label: 'Assign a task', error: true },
    { kind: 'call', id: 'assign', toolKind: 'mcp', toolName: 'lead_assign', label: 'Assign a task' },
  ];
  const items = [
    record('first', 'user', 'People should see every price in their own currency, on the site, in the app and on receipts.', 61, {
      completedTurn: { revision: sealed, endId: first.id, reply: [record(first.id, first.kind, first.text, first.at)], beforeReply: timeline.length, total: timeline.length + 1,
        counts: { tool: 3 }, failures: 1, duration: 74 } }),
    returned('together', 41, [update(401, 'A first look', places), update(402, 'Exchange rates', 'Both have every currency we sell in. The central bank is free and changes once a day.'),
      update(403, 'Begin.', 'The service returns the amount and its currency. ' + 'Each route has a test, and old clients still get the plain number. '.repeat(3), { truncated: true })]),
    ...call('join', 'lead_integrate', 40.6, 'Combined'),
    record('second-answer', 'assistant', 'Almost every price goes through one function, so the site and the app are a small change. The rates come from the central bank, once a day.', 40),
    record('rounding', 'user', 'Please round to whole numbers in Japan.', 37),
    record('rounding-answer', 'assistant', 'I will. The yen has no smaller unit, and neither has the won, so both get whole numbers.', 36.6),
    returned('site', 32, [update(404, 'Open the page with the API.', 'Done.')]),
    returned('app', 31.5, [update(405, 'The same in the app', 'The agent stopped before it answered.', { outcome: 'failed' })]),
    returned('receipts', 31, [update(406, 'Receipts', 'A receipt that is printed again needs the rate of the day it was paid, and nothing keeps that yet.\n\nI can go on once a table for the rates of each day is there.')]),
    ...call('assign-again-refused', 'lead_assign', 30.6, 'The plan moved on. Read it again.', true),
    ...call('assign-again', 'lead_assign', 30.4, 'Assigned'),
    record('third-answer', 'assistant', 'The site is done. The app goes to another agent, and receipts wait until we keep the rate of each day, which I add now.', 30),
    returned('checked', 23, [update(407, 'Look at everything', 'Two of three hold. A receipt from Monday shows the rate of today.')]),
    ...call('fix', 'lead_assign', 22.6, 'Assigned'),
    record('fourth-answer', 'assistant', 'One check failed: old receipts show the rate of today. The fix is on its way.', 22),
    record('fast', 'user', 'Is the page still fast?', 14),
    ...call('measure', 'lead_brief', 13.6, 'Read'),
    returned('rounded', 13.2, [update(408, 'Whole numbers', 'Yen and won have no decimals now.')], true),
    ...call('join-rounding', 'lead_integrate', 13, 'Combined'),
    record('fast-answer', 'assistant', 'Yes. It opens in 410 ms, and it was 405 ms before. Rounding for Japan just came in as well.', 12.6),
    returned('day', 11.4, [update(409, 'Rates table', 'Every receipt keeps its own rate.')]),
    returned('again', 6, [update(410, 'Second look', 'All three hold, also for a receipt from Monday.')]),
    ...call('ready', 'lead_integrate', 5.8, 'Saved'),
    record('last-answer', 'assistant', 'Every price now has the currency of the buyer, and receipts keep the rate of the day. It is ready for you.', 5.5),
    ...(more > 0 ? [returned('later', 1, [update(405, 'The app again', 'The app shows it too.')])] : []),
    ...(more > 1 ? [returned('latest', 0.5, [update(406, 'Receipts', 'They print the same.')])] : []),
    ...(more > 2 ? [record('later-answer', 'assistant', 'The app and the receipts are checked once more. Nothing changed.', 0.2)] : []),
  ];
  chat.seedTurnTimeline(LEAD, 'first', timeline);
  chat.seed(LEAD, { items, state: { ...previewChatState(), provider: 'claude', providerLocked: true, model: 'opus',
    models: [{ id: 'opus', label: 'Claude Opus', reasoningEfforts: ['low', 'medium', 'high'], supportsFastMode: false }],
    ...(more === 1 || more === 2 ? { phase: 'running' as const, canInterrupt: true, activePromptId: more === 1 ? 'later' : 'latest' } : {}) } });
}
