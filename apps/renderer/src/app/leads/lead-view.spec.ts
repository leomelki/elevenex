import type { LeadCard, LeadGoal, LeadLive, LeadWorker } from '@elevenex/shared';
import { cardView, clock, goalView } from './goal-view';
import { describe, expect, it } from 'vitest';
import { aboutQuestion, aboutResult, ago, goalMembers, listed, markOf, repositories, whyNow, withoutContext, workerRow } from './lead-view';

function worker(task: number, state: LeadWorker['state'], more: Partial<LeadWorker> = {}): LeadWorker {
  return { task, session: 100 + task, name: 'Task ' + task, group: 'Work', role: 'builder', agent: 'opus', state, branch: 'b' + task, brief: 'Do it', scope: ['.'], after: [], note: '', changed: 1, tip: null, ...more };
}
function goal(workers: readonly LeadWorker[], more: Partial<LeadGoal> = {}): LeadGoal {
  return { task: 1, session: 1, project: 1, title: 'Goal', next: '', candidate: 'abc', branch: 'main-work', brief: '', summary: '', criteria: [], changes: [], used: 0, revision: 1, paused: false, canUndo: false, workers, proof: null,
    question: null, limits: { parallel: 3, assignments: 24, integrate: true, builder: null, investigator: null, verifier: null }, ...more };
}
const live = (status: string, doing?: string): LeadLive => ({ session: 1, status, agent: 'opus', doing });
const option = (title: string, task: number, brief: string) => ({ title, values: [], risk: '', impacts: [{ task, brief }] });
const question = (deferred = false): LeadGoal['question'] => ({ id: 'q', deferred, choice: { title: 'Which one?', reason: '', evidence: '', waiting: '', continues: '', delegable: true, measures: [], recommend: 0,
  options: [option('This', 2, 'Do this'), option('That', 3, 'Do that')] } });
const card = (more: Partial<LeadCard> = {}): LeadCard => ({ task: 1, session: 1, project: 1, title: 'Goal', next: 'Then', revision: 1, paused: false, done: 0, children: [], question: null, ...more });

describe('how a task of a goal is doing', () => {
  it('says what a person has to do before what an agent does', () => {
    const asked = goal([worker(2, 'blocked'), worker(4, 'blocked')], { question: question() });
    expect(asked.workers.map(row => markOf(row, asked))).toEqual(['you', 'stopped']);
    expect(markOf(worker(2, 'blocked'), goal([], { question: question(true) }))).toBe('waiting');
    expect(markOf(worker(2, 'assigned'), asked, live('waiting'))).toBe('you');
    expect(markOf(worker(2, 'held'), asked, live('running'))).toBe('yours');
  });
  it('shows a task whose agent stopped as stopped, and says why', () => {
    const plan = goal([worker(3, 'assigned'), worker(2, 'blocked', { note: 'It ended three times without handing in.', after: [3] })]), stopped = plan.workers[1]!;
    expect(workerRow(stopped, plan, live('done'))).toMatchObject({ mark: 'stopped', line: 'It ended three times without handing in.' });
    expect(workerRow({ ...stopped, note: '' }, plan)).toMatchObject({ mark: 'stopped', line: 'The lead decides what happens next' });
    expect(markOf(stopped, plan, live('running'))).toBe('running');
    // Somebody stopped it, so it stays theirs to continue. Its last note says nothing about that.
    const halted = worker(4, 'assigned', { note: 'Half way' });
    expect(workerRow(halted, plan, live('done'))).toMatchObject({ mark: 'stopped', line: 'Write in its conversation to go on' });
    expect([markOf(halted, plan, live('queued')), markOf(halted, plan)]).toEqual(['planned', 'returned']);
  });
  it('calls a task finished only when its result counts', () => {
    const plan = goal([]);
    expect(markOf(worker(2, 'returned'), plan)).toBe('returned');
    expect(markOf(worker(2, 'returned', { role: 'investigator' }), plan)).toBe('done');
    expect(markOf(worker(2, 'integrated'), plan, live('running'))).toBe('done');
  });
  it('names what it waits for, what it does, and what an option would change', () => {
    const first = worker(2, 'assigned'), then = worker(3, 'planned', { after: [2] }), plan = goal([first, then], { question: question() });
    expect(workerRow(then, plan)).toMatchObject({ mark: 'waiting', line: 'After Task 2', preview: false });
    expect(workerRow(first, plan, live('running', 'Editing a.ts'))).toMatchObject({ mark: 'running', line: 'Editing a.ts' });
    expect(workerRow(then, plan, undefined, plan.question!.choice.options[1])).toMatchObject({ line: 'Do that', preview: true });
  });
  it('says who does a task, and no more than an older engine knows', () => {
    const plan = goal([]);
    const opus = worker(2, 'assigned', { harness: 'claude', model: 'anthropic/opus', effort: 'high', why: 'Reads closely' });
    expect(workerRow(opus, plan)).toMatchObject({ harness: 'claude', agent: 'opus · High', who: 'Claude Code · opus · High\nReads closely' });
    expect(workerRow(worker(3, 'planned', { harness: 'codex', model: null, effort: null }), plan)).toMatchObject({ harness: 'codex', agent: 'Codex' });
    expect(workerRow(worker(4, 'assigned'), plan, { ...live('running'), harness: 'claude' })).toMatchObject({ harness: 'claude', agent: '', who: 'opus' });
  });
  it('tells the chat of the lead how the turns of a task ended, by its conversation', () => {
    const moment = (kind: 'passed' | 'failed' | 'blocked' | 'joined', at: number, task: number, text = '') => ({ revision: 1, kind, at, task, text });
    const plan = goal([worker(2, 'integrated', { harness: 'codex' }), worker(3, 'checked', { role: 'verifier' }), worker(4, 'failed', { role: 'verifier' }), worker(5, 'held')],
      { moments: [moment('passed', 9, 3), moment('joined', 8, 2), moment('blocked', 5, 2), moment('failed', 4, 3, 'Untested · Works'), moment('failed', 3, 3, 'Failed · Works')] });
    const members = goalMembers(plan.workers.map(row => workerRow(row, plan)));
    expect(members[102]).toMatchObject({ task: 2, name: 'Task 2', harness: 'codex', reports: [{ at: 5, outcome: 'blocked' }], latest: undefined });
    expect(members[103]).toMatchObject({ reports: [{ at: 9, outcome: 'passed' }, { at: 4, outcome: 'checks-open' }, { at: 3, outcome: 'checks-failed' }], latest: 'passed' });
    expect([members[104]?.latest, members[105]?.latest]).toEqual(['checks-failed', 'stopped']);
    // An older engine keeps no moments.
    expect(workerRow(worker(2, 'blocked'), goal([])).ends).toEqual({ reports: [], latest: undefined });
  });
  it('names repositories only where there are several', () => {
    const repo = (id: number, name: string) => ({ repo: id, name, path: '/' + name, task: id, branch: 'work', candidate: 'abc' });
    const one = goal([worker(2, 'assigned')], { repos: [repo(1, 'app')] }), two = { ...one, repos: [repo(1, 'app'), repo(5, 'kit')] };
    expect(repositories(goal([]))).toEqual([]);
    expect(repositories(one)).toEqual([]);
    expect(workerRow(worker(2, 'assigned', { repo: 1 }), one).repo).toBeUndefined();
    expect(workerRow(worker(2, 'assigned', { repo: 5 }), two).repo).toBe('kit');
    expect(workerRow(worker(2, 'assigned'), two).repo).toBe('app');
    expect(listed(['app', 'kit', 'docs'])).toBe('app, kit and docs');
    expect(listed(['app', 'kit', 'docs', 'web'])).toBe('app, kit and 2 more');
  });
});

describe('where the work of a goal is', () => {
  const checks = [{ criterion: 'Works', verdict: 'passed' as const, observation: 'It does.' }];
  const proof = { task: 3, session: 103, candidate: 'abc', checker: 'A', stale: false, accepted: true, gaps: '', risk: '', undo: '', checks };
  const repo = (id: number, name: string, pushed = false) => ({ repo: id, name, path: '/' + name, task: id, branch: 'work', candidate: 'c' + id,
    ...(pushed ? { published: { candidate: 'c' + id, remote: 'origin' } } : {}) });
  const headline = (repos?: LeadGoal['repos'], more: Partial<LeadGoal> = {}) => goalView(goal([], { criteria: ['Works'], proof, repos, ...more }), false, 0).headline;
  it('says exactly what a push that stopped half way has pushed', () => {
    expect(headline()).toBe('Saved on main-work');
    expect(headline([repo(1, 'app'), repo(5, 'kit')])).toBe('Saved in app and kit');
    expect(headline([repo(1, 'app', true), repo(5, 'kit'), repo(6, 'docs')])).toBe('Pushed app. Not pushed: kit and docs');
    expect(headline([repo(1, 'app', true), repo(5, 'kit', true)])).toBe('Pushed app and kit');
    // Work that was added after a push is not pushed.
    expect(headline([{ ...repo(1, 'app', true), candidate: 'newer' }, repo(5, 'kit')])).toBe('Saved in app and kit');
  });
  it('names the outcomes that did not hold', () => {
    const failed = { ...proof, accepted: false, checks: [{ ...checks[0]!, verdict: 'failed' as const }, { criterion: 'Fast', verdict: 'untested' as const, observation: '' }] };
    expect(goalView(goal([], { criteria: ['Works', 'Fast'], proof: failed }), false, 0)).toMatchObject({ phase: 'failed', headline: 'Failed: Works. Not tested: Fast' });
  });
});

describe('a goal in a list', () => {
  const children = [2, 3, 4, 5].map(task => ({ task, session: 100 + task, name: 'Task ' + task }));
  const asked = { id: 'q', title: 'Which?', reason: '', urgent: false, blocked: 9, created: 0, deferred: false };
  it('bases a goal on checked outcomes, regardless of earlier attempts', () => {
    expect(cardView(card({ children, done: 3, checks: ['passed'] }), false, 0).phase).toBe('ready');
    expect(cardView(card({ children, done: 4, checks: ['untested'] }), false, 0).phase).toBe('failed');
    expect(cardView(card({ children, done: 4 }), false, 0).phase).toBe('waiting');
    expect(cardView(card({ question: asked }), true, 1).phase).toBe('asking');
    expect(cardView(card({ question: asked, paused: true }), true, 0).phase).toBe('paused');
    expect(cardView(card({ question: { ...asked, deferred: true } }), true, 1).phase).toBe('planning');
  });
  it('preserves long legacy evidence, flags stale passes and hides an obsolete verifier', () => {
    const earlier = worker(2, 'failed', { role:'verifier' }), check = worker(3,'checked',{role:'verifier',replaces:2});
    const proof = { task:3, session:103, candidate:'abc', checker:'A', stale:false, accepted:false,
      checks:[{ criterion:'Works', verdict:'passed' as const, observation:'All good. Long observation.' }],
      gaps:'Old clients. Full explanation.', risk:'None.', undo:'Revert' };
    const plan=goal([earlier, check],{criteria:['Works'],proof,changes:['A short sentence. Further details.']});
    const view=goalView(plan,false,0);
    expect(view.replaced).toContain(2);
    expect(view.phase).toBe('ready');
    expect(view.checks).toMatchObject([{state:'passed',how:'All good. Long observation.'}]);
    expect(view.ends).toMatchObject([{text:'Old clients.',detail:proof.gaps}]);
    expect(view.moments).toMatchObject([{text:'A short sentence.',detail:plan.changes[0]}]);
    const stale=goalView({...plan,proof:{...proof,stale:true,accepted:true}},false,0);
    expect(stale.phase).toBe('stale');
    expect(stale.checks[0]).toMatchObject({state:'open',stale:true});
    expect(stale.ends).toEqual([]);
  });
  it('shows elapsed time without negative seconds or a 60-minute rollover', () => {
    expect(clock(100,50)).toBe('0:00');
    expect(clock(1,61001)).toBe('1:01');
    expect(clock(1,3660001)).toBe('1 h 01');
  });
  it('gives one reason for its place', () => {
    const now = 3_600_000 * 5;
    expect(whyNow(card({ question: { ...asked, urgent: true } }))).toBe('Time sensitive');
    expect(whyNow(card({ question: { ...asked, blocked: 1 } }))).toBe('1 task waits for this');
    expect(whyNow(card({ question: { ...asked, blocked: 0, created: now - 3_600_000 * 2 } }), now)).toBe('Asked 2 h ago');
    expect(ago(now + 9000, now)).toBe('just now');
  });
});

it('shows a message without the line that says what it is about', () => {
  expect(withoutContext(aboutQuestion('Keep “both”?') + '\n\nWhy?')).toBe('Why?');
  expect(withoutContext(aboutResult('0123456789abcdef') + '\n\nMeasure it\n\nagain')).toBe('Measure it\n\nagain');
  expect(withoutContext('About time\n\nGo on')).toBe('About time\n\nGo on');
});
