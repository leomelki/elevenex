import type { LeadCard, LeadGoal, LeadLive, LeadWorker } from '@elevenex/shared';
import { describe, expect, it } from 'vitest';
import { aboutQuestion, aboutResult, ago, barMarks, cardMarks, cardStatus, markOf, whyNow, withoutContext, workerRow } from './lead-view';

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
  it('fills the bar from the left', () => {
    const plan = goal([worker(2, 'planned'), worker(3, 'integrated'), worker(4, 'assigned')]);
    expect(barMarks(plan.workers.map(row => workerRow(row, plan, row.task === 4 ? live('running') : undefined)))).toEqual(['done', 'running', 'planned']);
  });
});

describe('a goal in a list', () => {
  const children = [2, 3, 4, 5].map(task => ({ task, session: 100 + task, name: 'Task ' + task }));
  const asked = { id: 'q', title: 'Which?', reason: '', urgent: false, blocked: 9, created: 0, deferred: false };
  it('never shows more marks than it has tasks', () => {
    expect(cardMarks(card({ children, done: 1, question: asked }), 9)).toEqual(['done', 'running', 'running', 'running']);
    expect(cardMarks(card({ children, done: 1, question: asked }), 1)).toEqual(['done', 'running', 'you', 'you']);
    expect(cardMarks(card({ children, done: 1, question: { ...asked, deferred: true } }), 0)).toEqual(['done', 'planned', 'planned', 'planned']);
  });
  it('asks for attention only while an answer helps', () => {
    expect(cardStatus(card({ question: asked }), true)).toBe('attention');
    expect(cardStatus(card({ question: asked, paused: true }), true)).toBe('queued');
    expect(cardStatus(card({ question: { ...asked, deferred: true } }), true)).toBe('running');
    expect(cardStatus(card({ children, done: 4 }), false)).toBe('done');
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
