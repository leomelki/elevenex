import { describe, expect, it } from 'vitest';
import type { SessionAgentUpdate } from '@elevenex/shared';
import type { ChatExchange, WorkStep } from '../conversation.models';
import { ChatRows } from './agent-returns';
import { problemText, returnLine, type AgentMember, type AgentReturn, type ChatGoal } from './agent-returns.models';

const minute = (at: number) => Date.UTC(2027, 0, 2, 10, at);
const exchange = (id: string, at: number, more: Partial<ChatExchange> = {}): ChatExchange =>
  ({ id, prompt: id, status: 'done', steps: [], answer: 'Fine.', startedAt: minute(at), time: '10:' + at, ...more });
const update = (session: number, more: Partial<SessionAgentUpdate> = {}): SessionAgentUpdate =>
  ({ session: { sessionId: session, title: 'Begin.' }, outcome: 'completed', reply: 'Done.', ...more });
const back = (id: string, at: number, updates: readonly SessionAgentUpdate[], more: Partial<ChatExchange> = {}) =>
  exchange(id, at, { sender: { session: updates[0]!.session, purpose: 'message', startsTurn: true, updates }, answer: '', ...more });
const member = (name: string, more: Partial<AgentMember> = {}): AgentMember => ({ task: 70, name, harness: 'codex', reports: [], ...more });
const goal = (members: Record<number, AgentMember>): ChatGoal => ({ members });
const joined = (id: string, session: number, at: number, more: Partial<NonNullable<WorkStep['agentReply']>> = {}): WorkStep => ({ id, kind: 'tool', marker: 'event', status: 'done',
  agentReply: { sender: { kind: 'session', session: { sessionId: session, title: 'Begin.' } }, delivery: 'completed', text: 'Done.', truncated: false, at: minute(at), ...more } });
const work = (id: string): WorkStep => ({ id, kind: 'tool', status: 'done' });
const outcomes = (rows: readonly { returns?: readonly AgentReturn[] }[]) => rows.map(row => row.returns?.map(item => item.outcome));

describe('agents that come back to a conversation', () => {
  it('go by their task, its repository and the logo of their agent, whatever their conversation is called', () => {
    const [row] = new ChatRows().project([back('one', 1, [update(7), update(8)])], goal({ 7: member('Show the price', { repo: 'shop' }) }));
    expect(row!.returns).toMatchObject([{ id: 'one', name: 'Show the price', repo: 'shop', harness: 'codex', outcome: 'returned', text: 'Done.', task: true,
        target: { kind: 'session', session: { sessionId: 7, taskId: 70 } } },
      // One the plan does not know keeps its own title.
      { id: 'one:1', name: 'Begin.', outcome: 'returned' }]);
    const [alone] = new ChatRows().project([back('one', 1, [update(7)])], undefined);
    expect(alone!.returns).toMatchObject([{ name: 'Begin.', harness: undefined, task: false }]);
  });

  it('share a line while neither the person nor the lead says or does anything', () => {
    const list = [exchange('ask', 0), back('a', 1, [update(7)]), back('b', 2, [update(8)]), back('c', 3, [update(9)], { answer: 'All are in.' }),
      back('d', 4, [update(7)], { steps: [work('merge')] }), back('e', 5, [update(8)])];
    const rows = new ChatRows().project(list, goal({}));
    expect(rows.map(row => [row.exchange.id, row.returns?.map(item => item.id), row.turn])).toEqual([
      ['ask', undefined, true], ['a', ['a', 'b', 'c'], false], ['b', undefined, false], ['c', undefined, true],
      ['d', ['d'], true], ['e', ['e'], false]]);
  });

  it('keep the turn of a lead that is at work or was stopped', () => {
    for (const more of [{ status: 'live' }, { status: 'stopped' }, { status: 'failed', error: 'No quota.' }] as const)
      expect(new ChatRows().project([back('a', 1, [update(7)], more), back('b', 2, [update(8)])], goal({})).map(row => [row.returns?.length, row.turn])).toEqual([[1, true], [1, false]]);
    // One that was watched leaves when something follows, not in front of the reader.
    const watched = back('a', 1, [update(7)], { isNew: true });
    expect(new ChatRows().project([watched], undefined)[0]!.turn).toBe(true);
    expect(new ChatRows().project([watched, exchange('ask', 2)], undefined)[0]!.turn).toBe(false);
  });

  it('say what the plan knows of a return, each report once', () => {
    const checker = member('Check', { reports: [{ at: minute(20), outcome: 'passed' }, { at: minute(4), outcome: 'checks-failed' }], latest: 'passed' });
    const builder = member('Build', { reports: [{ at: minute(5), outcome: 'blocked' }] });
    const rows = new ChatRows().project([back('a', 4, [update(7)], { answer: 'A fix is on its way.' }), back('b', 6, [update(8)], { answer: 'I answered it.' }),
      back('c', 12, [update(8)], { answer: 'It is in.' }), back('d', 21, [update(7)], { answer: 'Ready.' })], goal({ 7: checker, 8: builder }));
    expect(outcomes(rows)).toEqual([['checks-failed'], ['blocked'], ['returned'], ['passed']]);
  });

  it('do not guess where the conversation or the plan is not complete', () => {
    const early = member('Build', { reports: [{ at: minute(1), outcome: 'blocked' }] });
    const list = [back('a', 30, [update(7)], { answer: 'It is in.' })];
    expect(outcomes(new ChatRows().project(list, goal({ 7: early }), true))).toEqual([['returned']]);
    expect(outcomes(new ChatRows().project(list, goal({ 7: early })))).toEqual([['blocked']]);
    // The plan forgot when, and still knows how the last one ended.
    const checked = goal({ 7: member('Check', { latest: 'passed' }) });
    expect(outcomes(new ChatRows().project([back('x', 10, [update(7)], { answer: 'Once more.' }), ...list], checked))).toEqual([['returned'], ['passed']]);
    expect(outcomes(new ChatRows().project(list, checked, false, true))).toEqual([['returned']]);
    // It reported again, and that return is still on its way.
    expect(outcomes(new ChatRows().project(list, goal({ 7: member('Check', { latest: 'checks-failed', reports: [{ at: minute(40), outcome: 'checks-failed' }] }) })))).toEqual([['returned']]);
    // Somebody took the task over, which ends the turn of its agent.
    expect(outcomes(new ChatRows().project([back('h', 1, [update(7, { outcome: 'failed' })])], goal({ 7: member('Build', { latest: 'stopped' }) })))).toEqual([['stopped']]);
  });

  it('are lines of the work when they come back during a turn, and a failure is told outside of it', () => {
    const steps = [work('read'), joined('one', 7, 2), joined('two', 8, 3, { delivery: 'failed' }), work('merge'), joined('three', 9, 5)];
    const list = [exchange('ask', 0, { steps, duration: 600 })];
    const [row] = new ChatRows().project(list, goal({ 7: member('Site'), 8: member('App') }));
    expect(row!.steps.map(step => [step.id, step.agentReturns?.map(item => item.name)])).toEqual([['read', undefined], ['one', ['Site', 'App']], ['merge', undefined], ['three', ['Begin.']]]);
    expect(row!.problems.map(problemText)).toEqual(['App failed']);
    // Outside of a lead the quoted reply stays as it is.
    expect(new ChatRows().project(list, undefined)[0]!.steps).toBe(steps);
    // A line never goes across the answer that stands between two steps.
    const split = new ChatRows().project([{ ...list[0]!, answerBeforeStepId: 'two' }], goal({}))[0]!;
    expect(split.steps.map(step => step.id)).toEqual(['read', 'one', 'two', 'merge', 'three']);
  });

  it('keep a failure in sight in a saved turn, which does not say who joined it', () => {
    const saved = (events: number) => exchange('ask', 0, { duration: 600, deferredWork: { counts: { tool: 2 }, failures: 0, events, busy: false, ready: false } });
    const plan = goal({ 7: member('Check', { reports: [{ at: minute(3), outcome: 'checks-failed' }] }) });
    const later = back('later', 30, [update(7)], { answer: 'Checked once more.' });
    const [turn, next] = new ChatRows().project([saved(1), later], plan);
    expect([turn!.problems.map(problemText), next!.returns![0]!.outcome]).toEqual([['Check checks failed'], 'returned']);
    // Nobody joined it, so the return waited for its end.
    const [quiet, after] = new ChatRows().project([saved(0), later], plan);
    expect([quiet!.problems, after!.returns![0]!.outcome]).toEqual([[], 'checks-failed']);
  });

  it('leave every row alone that did not change', () => {
    const view = new ChatRows(), plan = goal({ 7: member('Site') });
    const list = [exchange('ask', 0, { steps: [joined('one', 7, 0)] }), back('a', 1, [update(7)]), back('b', 2, [update(8)], { status: 'live' })];
    const before = view.project(list, plan), streamed = { ...list[2]!, answer: 'So' };
    const after = view.project([list[0]!, list[1]!, streamed], goal({ 7: member('Site') }));
    expect(after[0]).toBe(before[0]);
    expect(after[1]).toBe(before[1]);
    expect(after[2]!.exchange).toBe(streamed);
  });
});

describe('the line of a return', () => {
  const item = (more: Partial<AgentReturn> = {}): AgentReturn => ({ id: 'a', message: 'a', name: 'Site', harness: 'codex', outcome: 'returned', text: 'Done.', truncated: false, task: true,
    target: { kind: 'session', session: { sessionId: 7 } }, ...more });
  const other = (session: number, more: Partial<AgentReturn> = {}) => item({ id: 'b' + session, name: 'Task ' + session, target: { kind: 'session', session: { sessionId: session } }, ...more });

  it('names who came back and what happened', () => {
    expect(returnLine([item({ repo: 'shop' })])).toMatchObject({ title: 'Site', repo: 'shop', words: 'returned', preview: '', label: 'Site, shop, Codex: returned' });
    expect(returnLine([item({ outcome: 'checks-failed', harness: undefined })])).toMatchObject({ marks: [''], words: 'checks failed', status: 'failed', tone: 'danger', label: 'Site: checks failed' });
    // A message is there to be read, a report for whoever opens it.
    expect(returnLine([item({ outcome: 'message', text: 'Use **one** table.\n\n- Not two' })]).preview).toBe('Use one table. Not two');
  });
  it('counts agents, and names a failure when it is the only one', () => {
    expect(returnLine([item(), other(8, { harness: 'claude' }), other(9)])).toMatchObject({ marks: ['codex', 'claude'], title: '3 agents', words: 'returned', problems: [], label: '3 agents returned' });
    expect(returnLine([item(), other(8, { outcome: 'blocked' })]).label).toBe('2 agents returned, Task 8 blocked');
    expect(returnLine([item(), other(8, { outcome: 'failed' }), other(9, { outcome: 'checks-failed' }), other(10, { outcome: 'blocked' })]).label).toBe('4 agents returned, 2 failed, 1 blocked');
    expect(returnLine([item(), item({ id: 'b' })])).toMatchObject({ title: 'Site', words: 'returned 2 times' });
    expect(returnLine([item(), other(8, { outcome: 'decision' })]).label).toBe('2 agents reported, Task 8 needs you');
  });
  it('still reads well when a newer engine says something else', () => {
    expect(returnLine([item({ outcome: 'vanished' as AgentReturn['outcome'] })]).words).toBe('reported');
  });
});
