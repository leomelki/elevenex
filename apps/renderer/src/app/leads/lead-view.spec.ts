import type { LeadCard, LeadGoal, LeadLive, LeadWorker } from '@elevenex/shared';
import { cardView, clock, goalView } from './goal-view';
import { describe, expect, it } from 'vitest';
import { aboutQuestion, aboutResult, ago, markOf, whyNow, withoutContext, workerRow } from './lead-view';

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
    expect(asked.workers.map(row => markOf(row, asked))).toEqual(['you', 'waiting']);
    expect(markOf(worker(2, 'blocked'), goal([], { question: question(true) }))).toBe('waiting');
    expect(markOf(worker(2, 'assigned'), asked, live('waiting'))).toBe('you');
    expect(markOf(worker(2, 'held'), asked, live('running'))).toBe('yours');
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
