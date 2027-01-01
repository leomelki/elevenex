import type { SessionChatItem } from '@elevenex/shared';
import { previewChatState, type SessionChatFixture } from './session-chat-fixture';
import type { BackendResult, LeadCard, LeadCommand, LeadDetail, LeadGoal, LeadTalk, ClosedGoal, LeadOption, LeadPage, LeadQuestion, LeadRequest, LeadTrouble, LeadWorker } from '@elevenex/shared';
import { previewSession, previewStamp, previewTask, type WorkspaceRowsFixture } from './workspace-rows-fixture';

const success = <T>(value: T): BackendResult<T> => ({ ok: true, value });
const candidate = '2e89f11962dd8576cb70f4321bded359f1430f18';
const minutes = (count: number) => Date.now() - count * 60_000;
const limits = { parallel: 4, assignments: 36, integrate: true, builder: null, investigator: null, verifier: null };

function worker(task: number, name: string, group: string, state: LeadWorker['state'], more: Partial<LeadWorker> = {}): LeadWorker {
  return { task, session: 1000 + task, name, group, state, branch: 'retry-' + (task % 100), role: 'builder', agent: task % 2 ? 'opus' : 'gpt-6.3-astra',
    brief: 'Check the retry boundary with a delayed response. Keep the existing API stable.', scope: ['src/payments', 'tests/payments'], after: [], note: '', changed: 1, tip: null, ...more };
}

function payments(size: number): LeadGoal {
  const workers = [
    worker(101, 'Retry envelope', 'Payment safety', 'assigned', { note: 'Testing timeout recovery' }),
    worker(102, 'Reconcile late webhooks', 'Payment safety', 'blocked', { note: 'Needs the retry window', scope: ['src/webhooks'] }),
    worker(103, 'Balance checks', 'Payment safety', 'planned', { brief: 'Compare receipt totals with the ledger.', after: [102] }),
    worker(104, 'Duplicate charge replay', 'Payment safety', 'blocked', { note: 'Needs the retry window', scope: ['tests/replay'] }),
    worker(105, 'Client backoff', 'Client experience', 'assigned', { note: 'Checking older clients', scope: ['src/client'] }),
    worker(106, 'Explain pending payments', 'Client experience', 'planned', { after: [105], brief: 'Say what happens while a payment is being retried.' }),
    worker(107, 'Try the whole path', 'Client experience', 'assigned', { role: 'verifier', branch: '', note: 'Replaying 500 attempts' }),
    ...['Idempotency keys', 'Store receipts', 'Read receipts back', 'Expire old keys', ...Array.from({ length: Math.max(0, size - 11) }, (_, index) => 'Contract checks, region ' + (index + 1))]
      .map((name, index) => worker(108 + index, name, 'Payment safety', 'integrated')),
  ];
  const criteria = ['One charge per purchase', 'A retry completes within 250 ms', 'Existing clients keep working'];
  return {
    task: 100, session: 1000, project: 1, title: 'Make payments safe to retry', branch: 'feat/payment-retries', revision: 4, paused: false, used: 21, workers, canUndo: false, criteria, limits, candidate,
    summary: 'Two tasks can’t start until you answer. Three agents carry on meanwhile.', next: 'Replay a day-old webhook',
    brief: 'Keep a slow connection from charging someone twice. A purchase that is sent again must return the first receipt, also after the app was closed.',
    changes: ['Store receipts joined feat/payment-retries', 'Added Duplicate charge replay', 'Idempotency keys joined feat/payment-retries', 'You · Keep the first version to card payments'],
    dated: [minutes(6), minutes(24), minutes(41), minutes(130)],
    question: { id: 'de246737-e711-4295-b936-16a0e76361f0', deferred: false, choice: {
      title: 'How long should a retry stay safe?', reason: 'An offline checkout can reconnect the next day. A longer window prevents more duplicate charges and keeps more receipts in storage.',
      evidence: 'Replayed the last 500 anonymized checkout attempts in the local test database. Two arrived after the first hour, none after 20 hours. Response time is the 95th percentile of the same run.',
      measures: ['Safe retries', 'Storage', 'Response time'], better: [0, 1, 1], recommend: 0, delegable: true,
      waiting: 'Late webhooks and the replay', continues: 'Client backoff and its checks',
      options: [
        { title: 'Keep receipts for a day', values: ['500 of 500', '84 MB', '184 ms'], risk: 'One more table to clean up', impacts: [{ task: 102, brief: 'Match webhooks for 24 hours' }, { task: 104, brief: 'Replay a next-day charge' }] },
        { title: 'Keep them for an hour', values: ['498 of 500', '4 MB', '161 ms'], risk: 'Two late retries would charge twice', impacts: [{ task: 102, brief: 'Expire receipts after an hour' }] },
      ],
    } },
    proof: { task: 107, session: 1107, candidate, checker: 'Try the whole path', stale: false, accepted: false,
      checks: criteria.map((criterion, index) => ({ criterion, verdict: index === 2 ? 'untested' : 'passed', observation: ['500 attempts returned 500 unique receipts.', '184 ms at the 95th percentile.', 'The Android devices are still offline.'][index]! })),
      gaps: 'Older Android clients', risk: 'Late charges after a receipt expired', undo: 'Revert the retry middleware and keep the receipt table' },
  };
}

function checkout(): LeadGoal {
  const criteria = ['First paint under 800 ms', 'The keyboard path stays intact'];
  return { ...payments(11), task: 200, session: 2000, project: 2, title: 'Faster checkout', branch: 'feat/faster-checkout', question: null, criteria, used: 7, revision: 9,
    summary: 'First paint is down from 1.9 s to 0.7 s.', next: 'Compare it with last week’s build', brief: 'Make checkout paint faster without breaking keyboard use.',
    changes: ['Load the card form later joined feat/faster-checkout', 'Added Preload the total'], dated: [minutes(12), minutes(55)],
    workers: [worker(201, 'Preload the total', 'Loading', 'assigned', { note: 'Measuring' }), worker(202, 'Load the card form later', 'Loading', 'integrated'), worker(203, 'Smaller fonts', 'Loading', 'integrated'), worker(204, 'Keyboard path', 'Checks', 'checked', { role: 'verifier' })],
    proof: { task: 204, session: 1204, candidate, checker: 'Keyboard path', stale: false, accepted: false, gaps: 'Screen readers on Windows', risk: 'The card form appears a moment later on slow phones', undo: 'Revert one commit',
      result: { id: 'checkout-compare', version: 2, title: 'Before and after' },
      checks: [{ criterion: criteria[0]!, verdict: 'passed', observation: '702 ms at the 75th percentile, over 40 loads.' }, { criterion: criteria[1]!, verdict: 'passed', observation: 'Tab order and focus match the previous build.' }] } };
}
function cards(): LeadGoal {
  const base = payments(11), question: LeadQuestion = { id: '0b6f1f3c-2c0e-4a43-9f7e-6a2b1a9f3c11', deferred: false, choice: { ...base.question!.choice,
    title: 'Can a gift card pay for part of an order?', reason: 'Splitting a payment touches refunds. Without it, a card has to cover the whole order.', measures: ['Orders it covers', 'Refund paths'], better: [0, 1], recommend: 0,
    evidence: 'Counted 12 months of orders under and over the most common card values.', waiting: 'The refund flow', continues: 'Issuing and redeeming cards',
    options: [{ title: 'Allow split payments', values: ['94%', '3'], risk: 'A refund can return to two places', impacts: [{ task: 302, brief: 'Refund to both sources' }] }, { title: 'Whole orders only', values: ['61%', '1'], risk: 'People keep small balances', impacts: [] }] } };
  return { ...base, task: 300, session: 3000, project: 2, title: 'Gift cards at checkout', branch: 'feat/gift-cards', proof: null, question, revision: 3, used: 3, criteria: ['A card pays at checkout', 'Refunds return to the card'],
    summary: 'Issuing works. Refunds wait for a decision.', next: 'Redeem a card in the preview', changes: ['Added Refund flow'], dated: [minutes(9)],
    workers: [worker(301, 'Issue and redeem', 'Cards', 'assigned', { note: 'Writing the redeem endpoint' }), worker(302, 'Refund flow', 'Cards', 'blocked', { note: 'Needs a decision' })] };
}
function ledger(): LeadGoal {
  return { ...payments(11), task: 400, session: 4000, project: 1, title: 'Move receipts to the new ledger', branch: 'feat/new-ledger', question: null, proof: null, workers: [], criteria: [], revision: 1, used: 0,
    summary: 'Brief received', next: 'Inspect the project and propose checks', brief: 'Receipts live in two places. Move them to the ledger service without a gap.', changes: [], dated: [] };
}

const DOING: Readonly<Record<number, readonly string[]>> = {
  1000: ['Reading the replay report'], 1101: ['Editing retry-envelope.ts', 'Running a command', 'Editing timeout.test.ts'], 1105: ['Running a command', 'Reading backoff.ts'],
  1107: ['Running a command', 'Attempt 320 of 500 returned the first receipt'], 1201: ['Editing preload.ts'], 1301: ['Editing redeem.ts'], 4000: ['Reading package.json', 'Searching the workspace'],
};

/** No harness output or credentials. Only the scoped workspace adapter is replaced. */
export class LeadFixture {
  private goals: LeadGoal[] = [];
  private readonly talks = new Map<number, LeadTalk[]>();
  private readonly closed = new Map<number, { receipt: ClosedGoal; goal: LeadGoal }>();
  private readonly since = new Map<number, number>();
  onAsk?: (goal: LeadGoal, talk: LeadTalk) => void;
  /** Repositories that accept a push. Without an entry a repository has none. */
  remotes = new Map<number, string>();
  /** The next push stops after this many repositories. */
  pushesBefore: number | null = null;
  /** What only a person can help, by goal. */
  troubles: ReadonlyMap<number, readonly LeadTrouble[]> = new Map();

  sent(session: number, text: string, id: string): void {
    const goal = this.goals.find(item => item.session === session);
    if (!goal) return;
    const talk: LeadTalk = { id, text, state: 'replying', at: Date.now(), tasks: [], reply: '' };
    this.talks.set(goal.task, [talk, ...this.talks.get(goal.task) ?? []]);
    this.rows.announce({ leads: [goal.task] });
    this.onAsk?.(goal, talk);
  }
  message(goal: number, talk: LeadTalk): void {
    this.talks.set(goal, [talk, ...this.talks.get(goal)?.filter(t => t.id !== talk.id) ?? []]);
    this.rows.announce({ leads: [goal] });
  }
  /** `said` has the conversation of a goal when it is more than its brief and summary. */
  scenario(goals: LeadGoal[], said: ReadonlyMap<number, readonly (readonly [string, string])[]> = new Map()): void {
    // The viewer may have edited the plan or reopened a goal between scenes.
    // A real engine never moves a task's revision backwards.
    const revisions = new Map(this.goals.map(goal => [goal.task, goal.revision]));
    for (const [task, row] of this.closed) revisions.set(task, row.receipt.revision);
    this.goals = goals.map(goal => ({ ...goal, revision: Math.max(goal.revision, (revisions.get(goal.task) ?? 0) + 1) }));
    this.talks.clear(); this.closed.clear(); this.since.clear(); this.undo.clear();
    this.rows.tasks = goals.flatMap(g => [previewTask(g.task, g.project, g.title, g.branch),
      ...(g.repos?.slice(1).map(row => previewTask(row.task, g.project, g.title, row.branch, { repoName: row.name })) ?? []),
      ...g.workers.map(w => previewTask(w.task, g.project, w.name, w.branch))]);
    for (const trouble of [...this.troubles.values()].flat()) {
      const row = this.rows.tasks.find(task => task.id === trouble.task) ?? previewTask(trouble.task, 1, 'Check it again · ' + trouble.repo, '', { repoName: trouble.repo });
      this.rows.tasks = [...this.rows.tasks.filter(task => task !== row), trouble.kind === 'left' ? row : { ...row, state: 'failed', setupStep: 'checkout',
        setupIssue: { code: 'other', message: 'The workspace folder is missing.', canUseSnapshot: false, workspaceRecovery: 'new-workspace' } }];
    }
    this.rows.sessions = goals.flatMap(g => [previewSession(g.session, g.task, g.title, g.workers.length ? 'done' : 'running'),
      ...g.workers.map(w => previewSession(w.session, w.task, w.name, w.state === 'assigned' ? 'running' : 'done'))]);
    for (const goal of goals) {
      this.talk(goal.session, 'codex', said.get(goal.task) ?? [[goal.brief, goal.summary]], !goal.workers.length);
      for (const w of goal.workers) this.talk(w.session, w.harness ?? 'claude', [[w.brief, w.note || 'Ready for review.']]);
    }
    // Replacing the history of an unused conversation makes every window read its own one whole again.
    this.chat.promptEditingScene(false, 0);
    this.remotes = new Map();
    this.rows.announce({ reset: true, leads: goals.map(g => g.task) });
  }
  assign(task: number, worker: LeadWorker): void {
    const goal = this.goals.find(item => item.task === task);
    if (!goal) return;
    this.rows.tasks = [...this.rows.tasks, previewTask(worker.task, goal.project, worker.name, worker.branch)];
    this.rows.sessions = [...this.rows.sessions, previewSession(worker.session, worker.task, worker.name, 'running')];
    this.replace(goal, { workers: [...goal.workers, worker], proof: goal.proof ? { ...goal.proof, stale: true } : null });
  }
  private undo = new Map<number, { readonly question: LeadQuestion; readonly option: LeadOption }>();
  private step = 0;
  /** The next change waits for this, to look at what is shown meanwhile. */
  hold: Promise<void> | null = null;
  constructor(private readonly rows: WorkspaceRowsFixture, private readonly chat: SessionChatFixture) {}

  /** A few turns, so that a goal and its tasks open on a conversation. */
  private talk(session: number, provider: string, turns: readonly (readonly [string, string])[], running = false): void {
    const record = (id: string, kind: SessionChatItem['kind'], text: string, at: number): SessionChatItem => ({ id: session + '-' + id, kind, text, timestamp: new Date(at).toISOString(),
      toolId: null, toolName: null, toolKind: null, input: '', error: false, truncated: false });
    const items = turns.flatMap(([said, reply], index) => {
      const at = minutes((turns.length - index) * 14);
      return [record('u' + index, 'user', said, at), ...(reply ? [record('a' + index, 'assistant', reply, at + 90_000)] : [])];
    });
    this.chat.seed(session, { items, state: { ...previewChatState(), provider, providerLocked: true, ...(provider === 'claude' ? { model: 'opus', models: [{ id: 'opus', label: 'Claude Opus', reasoningEfforts: ['low', 'medium', 'high'], supportsFastMode: false }] } : {}),
      ...(running ? { phase: 'running' as const, canInterrupt: true } : {}) } });
  }
  /** The lead writes back to the last message, like after a real turn. */
  answer(goal: number, text: string, id?: string): void {
    const talk = this.talks.get(goal)?.find(row => !id || row.id === id);
    const session = this.goals.find(item => item.task === goal)?.session;
    if (!session || !talk) return;
    this.message(goal, { ...talk, reply: text, state: 'answered' });
    this.chat.appendAssistant(text, session);
    this.chat.finishQueuedPrompt(session);
    this.rows.patchSession(session, { status: 'done' });
  }

  seed(size = 11): void {
    this.goals = [payments(size), cards(), checkout(), ledger()];
    const workers = this.goals.flatMap(goal => goal.workers.map(row => ({ goal, row })));
    this.rows.tasks = [...this.rows.tasks, ...this.goals.map(goal => previewTask(goal.task, goal.project, goal.title, goal.branch)), ...workers.map(({ goal, row }) => previewTask(row.task, goal.project, row.name, row.branch))];
    this.rows.sessions = [...this.rows.sessions, ...this.goals.map(goal => previewSession(goal.session, goal.task, goal.title, goal.workers.length ? 'done' : 'running')),
      ...workers.map(({ row }) => previewSession(row.session, row.task, row.name, row.state === 'assigned' ? 'running' : 'done'))];
    this.talk(1000, 'claude', [
      ['Keep a slow connection from charging someone twice. A purchase that is sent again must return the first receipt, also after the app was closed.', 'I split this into payment safety and client experience, eleven tasks in all. The keys and receipts come first, because everything else reads them.\n\nYou can try a repeated purchase as soon as **Store receipts** joins.'],
      ['Keep the first version to card payments', 'Done. I dropped the two tasks for bank transfers and left a note where they would connect. Nothing else changes.'],
      ['How far are we?', 'Keys and receipts are in. 500 repeated purchases returned 500 receipts, at 184 ms.\n\nTwo tasks need one decision from you: **how long a retry stays safe**.']]);
    this.talk(1101, 'claude', [['Check the retry boundary with a delayed response. Keep the existing API stable.', 'The envelope now carries the key and the time of the first attempt. I am testing a response that arrives after the client gave up.']], true);
    this.rows.announce({ leads: this.goals.map(goal => goal.task) });
  }
  /** No goal was ever started here. */
  clear(): void { this.goals = []; this.talks.clear(); this.closed.clear(); this.rows.announce({ reset: true }); }
  private failing = false;
  failReads(failing: boolean): void { this.failing = failing; }
  /** Nothing waits for a person any more. */
  settle(): void {
    this.goals = this.goals.map(goal => ({ ...goal, question: null, workers: goal.workers.map(row => row.state === 'blocked' ? { ...row, state: 'planned' } : row) }));
    this.rows.sessions = this.rows.sessions.map(row => row.status === 'attention' ? { ...row, status: 'done' } : row);
    this.rows.announce({ leads: this.goals.map(goal => goal.task) });
  }
  /** Every agent moves on to its next action. */
  move(): void { this.step++; this.rows.announce({ doing: this.running().map(session => ({ session, detail: this.doing(session) })).filter(row => row.detail) }); }
  /** One task is done and joins the result, like when a lead integrates it. */
  finish(task: number): void {
    const goal = this.goals.find(item => item.workers.some(row => row.task === task))!;
    this.replace(goal, { workers: goal.workers.map(row => row.task === task ? { ...row, state: 'integrated', changed: goal.revision + 1 } : row),
      changes: [goal.workers.find(row => row.task === task)!.name + ' joined ' + goal.branch + '', ...goal.changes], dated: [Date.now(), ...goal.dated ?? []] });
    this.rows.patchSession(goal.workers.find(row => row.task === task)!.session, { status: 'done' });
  }

  private doing(session: number): string {
    const owner = this.goals.find(g => g.session === session);
    if (owner && this.talks.get(owner.task)?.[0]?.state === 'replying') return 'Reading your message';
    const worker = this.goals.flatMap(g => g.workers).find(w => w.session === session);
    const all = DOING[session] ?? []; return all[this.step % Math.max(1, all.length)] ?? worker?.note ?? owner?.next ?? ''; }
  private running(): number[] { return this.rows.sessions.filter(row => row.status === 'running').map(row => row.id); }
  private replace(goal: LeadGoal, patch: Partial<LeadGoal>): LeadGoal {
    const next = { ...goal, revision: goal.revision + 1, ...patch };
    this.goals = this.goals.map(item => item.task === goal.task ? next : item);
    this.rows.announce({ leads: [goal.task] });
    return next;
  }

  private starts() {
    return Object.fromEntries(this.running().map(id => {
      if (!this.since.has(id)) this.since.set(id, minutes(2.5));
      return [id, this.since.get(id)!];
    }));
  }
  page = async (): Promise<BackendResult<LeadPage>> => this.failing ? { ok: false, error: { code: 'unavailable', message: 'The engine did not answer.' } } : success<LeadPage>({ more: false, running: this.running(), started: this.starts(),
    closed: [...this.closed.values()].map(item => item.receipt),
    requests: this.goals.length ? this.rows.sessions.filter(row => row.status === 'attention').map(row => ({ task: row.taskId, session: row.id, name: row.name, project: 1, projectName: 'Payments' })) : [],
    items: this.goals.map((goal): LeadCard => ({ ...goal, children: goal.workers, repoNames: goal.repos?.map(row => row.name), support: [...new Set([...goal.repos?.slice(1) ?? [], ...this.troubles.get(goal.task) ?? []].map(row => row.task))], troubles: this.troubles.get(goal.task), talks: this.talks.get(goal.task)?.slice(0, 1),
      checks: goal.criteria.map((_, i) => goal.proof && !goal.proof.stale ? goal.proof.checks[i]?.verdict ?? 'open' : 'open'),
      stopped: this.talks.get(goal.task)?.[0]?.held, stale: goal.proof?.stale, accepted: goal.proof?.accepted,
      checking: goal.workers.some(w => w.role === 'verifier' && w.state === 'assigned'),
      headline: goal.proof?.headline, done: goal.workers.filter(row => row.state === 'integrated' || row.state === 'checked').length,
      question: goal.question ? { ...goal.question, ...goal.question.choice, created: minutes(goal.task === 100 ? 18 : 50), urgent: false, blocked: goal.workers.filter(row => row.state === 'blocked').length } : null })) });

  detail = async (_scope: string, task: number) => {
    const goal = this.goals.find(item => item.task === task)!, running = this.running();
    return success<LeadDetail>({ goal, remote: goal.proof?.accepted && !goal.published ? 'origin' : null,
      ...(goal.repos ? { remotes: goal.repos.slice(1).map(row => ({ repo: row.repo, remote: goal.proof?.accepted ? this.remotes.get(row.repo) ?? null : null })) } : {}),
      talks: this.talks.get(task) ?? [], started: this.starts(), problem: null, live: [{ session: goal.session, agent: 'opus', task: goal.task, harness: undefined }, ...goal.workers].map(row => ({ session: row.session, agent: row.agent,
      harness: row.harness ?? (row.agent === 'opus' ? 'claude' : 'codex'), status: running.includes(row.session) ? 'running' : 'done', doing: running.includes(row.session) ? this.doing(row.session) : null })) });
  };

  change = async (_scope: string, request: LeadRequest) => {
    await this.hold;
    const { task, command } = request;
    if (command.action === 'start') {
      const row = this.rows.tasks.find(item => item.id === task)!;
      const goal: LeadGoal = { task, session: command.session, project: row.projectId, title: row.name, branch: row.branchName,
        brief: command.brief, limits: command.limits, candidate, revision: 1, paused: false, summary: 'Brief received', next: 'Reading the project',
        used: 0, workers: [], criteria: [], proof: null, question: null, changes: [], canUndo: false };
      this.goals = [goal, ...this.goals];
      this.since.set(command.session, Date.now());
      this.talk(command.session, 'codex', [[command.brief, '']], true);
      this.rows.patchSession(command.session, { status: 'running', canDelete: undefined });
      this.rows.announce({ leads: [task] });
      return success({ task, session: command.session, revision: goal.revision, child: null, prompt: null, delivery: 'queued' });
    }
    if (command.action === 'reopen') {
      const row = this.closed.get(task)!;
      this.closed.delete(task);
      this.goals = [...this.goals, row.goal];
      this.setClosed(row.goal, false);
    }
    const goal = this.goals.find(item => item.task === task)!;
    if (command.action === 'close') {
      const revision = goal.revision + 1;
      const published = command.remote ? { candidate: command.candidate, remote: command.remote } : goal.published;
      if (goal.repos && this.pushesBefore !== null) {
        // Some repositories were pushed, one refused, and the goal stays open with what is known.
        let left = this.pushesBefore;
        this.pushesBefore = null;
        const wanted = new Map([[goal.repos[0]!.repo, command.remote], ...(command.remotes ?? []).map(row => [row.repo, row.remote] as const)]);
        const repos = goal.repos.map(row => { const remote = wanted.get(row.repo); return remote && left-- > 0 ? { ...row, published: { candidate: row.candidate, remote } } : row; });
        this.replace(goal, { repos, ...(repos[0]!.published ? { published: repos[0]!.published } : {}) });
        return { ok: false as const, error: { code: 'BACKEND_FAILED' as const, message: repos.find(row => wanted.get(row.repo) && !row.published)!.name + ' rejected the push. Its branch has newer commits.' } };
      }
      this.closed.set(task, { receipt: { ...goal, revision, published: !!published }, goal: { ...goal, revision, published } });
      this.goals = this.goals.filter(item => item.task !== task);
      this.setClosed(goal, true);
    } else if (command.action === 'read') {
      this.talks.set(task, this.talks.get(task)?.filter(item => item.id !== command.prompt) ?? []);
    }
    const next = this.replace(goal, this.apply(goal, request.command));
    return success({ task: next.task, session: next.session, revision: next.revision, child: null, prompt: null, delivery: request.command.action === 'tell' ? 'queued' : null });
  };

  private setClosed(goal: LeadGoal, closed: boolean): void {
    const tasks = new Set([goal.task, ...goal.workers.map(w => w.task)]);
    this.rows.tasks = this.rows.tasks.map(row => tasks.has(row.id)
      ? { ...row, state: closed ? 'finished' : 'ready', archivedAt: closed ? previewStamp : null } : row);
  }

  private apply(goal: LeadGoal, command: LeadCommand): Partial<LeadGoal> {
    const revision = goal.revision + 1, log = (text: string) => ({ changes: [text, ...goal.changes].slice(0, 12), dated: [Date.now(), ...goal.dated ?? []].slice(0, 12) });
    switch (command.action) {
      case 'decide': {
        const question = goal.question!, option = command.answer.kind === 'option' ? question.choice.options[command.answer.index]! : null;
        if (option) this.undo.set(goal.task, { question, option });
        const said = option ? option.title + (command.answer.kind === 'option' && command.answer.note ? '. ' + command.answer.note : '') : command.answer.kind === 'custom' ? command.answer.text : 'what the lead thinks best';
        return { question: null, canUndo: !!option, chosen: option?.title, summary: 'Going on with your answer.', ...log('Chose ' + said),
          workers: goal.workers.map(row => { const impact = option?.impacts.find(change => change.task === row.task); return impact ? { ...row, brief: impact.brief, note: 'Brief changed. Starts next', state: 'planned', changed: revision } : row; }) };
      }
      case 'undo': return { summary: 'The choice is open again. Its tasks wait for you.', question: this.undo.get(goal.task)!.question, canUndo: false, ...log('Reopened the choice'), workers: goal.workers.map(row => row.changed === goal.revision ? { ...row, state: 'blocked', note: 'Needs a decision', changed: revision } : row) };
      case 'defer': return { question: { ...goal.question!, deferred: !goal.question!.deferred } };
      case 'pause':
        for (const row of [{ session: goal.session, state: 'assigned' }, ...goal.workers]) if (row.state === 'assigned') this.rows.patchSession(row.session, { status: command.paused ? 'done' : 'running' });
        return { paused: command.paused };
      case 'accept': return { proof: { ...goal.proof!, accepted: true } };
      case 'limits': return { limits: command.limits };
      case 'take':
      case 'handback': {
        const worker = goal.workers.find(row => row.task === command.child)!;
        if (command.action === 'take') this.chat.finishQueuedPrompt(worker.session);
        this.rows.patchSession(worker.session, { status: command.action === 'take' ? 'done' : 'running' });
        return { workers: goal.workers.map(row => row !== worker ? row : { ...row, changed: revision,
          state: command.action === 'take' ? 'held' : 'assigned', note: command.action === 'take' ? row.note : command.note }) };
      }
      case 'tell':
        if (command.replyTo) this.talks.set(goal.task, this.talks.get(goal.task)?.filter(item => item.id !== command.replyTo) ?? []);
        void this.chat.command({ taskId: goal.task, sessionId: goal.session, action: { type: 'send', text: command.text, queue: false }, deliveryId: crypto.randomUUID() });
        this.rows.patchSession(goal.session, { status: 'running' });
        this.sent(goal.session, command.text, crypto.randomUUID());
        return {};
      default: return {};
    }
  }
}
