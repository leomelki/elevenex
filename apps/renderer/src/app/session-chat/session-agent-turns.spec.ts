import type { SessionAgentReference, SessionAgentTurnEntry, SessionChatState } from '@elevenex/shared';
import { describe, expect, it } from 'vitest';
import type { ChatExchange, WorkStep } from '../conversation';
import { SessionAgentTurnProjection } from './session-agent-turns';

const at = '2026-11-24T02:00:00.000Z';
const later = '2026-11-24T02:02:00.000Z';
const child: SessionAgentReference = { sessionId: 7, taskId: 4, title: 'Review retries', selection: { provider: 'codex', model: 'worker' } };
const launch: SessionAgentTurnEntry = { id: 'launch', at, operation: { type: 'launch', title: child.title, requestId: 'review' } };
const step = (entry: SessionAgentTurnEntry, id = entry.id): WorkStep => ({ id, kind: 'tool', agentEntry: entry });
const exchange = (steps: readonly WorkStep[], status: ChatExchange['status'] = 'live'): ChatExchange =>
  ({ id: 'turn', prompt: 'Review', status, steps, answer: '' });

describe('session agent turn projection', () => {
  it('keeps the native handback when cold discovery observes the same completion without its text', () => {
    const spawn: SessionAgentTurnEntry = { id: 'launch', at, operation: { type: 'native', title: 'Check the sum' },
      result: { status: 'running', agentId: 'w' } };
    const done: SessionAgentTurnEntry = { id: 'handback', at, endedAt: at, operation: { type: 'native-wait', agents: ['w'] },
      result: { agents: [{ agentId: 'w', status: 'completed', detail: '43 — ORCHID' }] } };
    const [turn] = new SessionAgentTurnProjection().project([exchange([step(spawn), step(done)], 'done')], {
      provider: 'opencode', work: { running: [], recent: [{ id: 'finished-w', kind: 'finished', agentId: 'w',
        agentStatus: 'completed', at: later, title: 'Worker finished', detail: '', tone: 'success' }] },
    });
    expect(turn?.agentCards?.[0]).toMatchObject({ status: 'completed', detail: '43 — ORCHID', endedAt: Date.parse(at) });
  });
  it('uses the known child title for an automatic handback routed with only a session ID', () => {
    const notice = { ...exchange([], 'done'), sender: { purpose: 'message' as const, session: { sessionId: child.sessionId } } };
    const [turn] = new SessionAgentTurnProjection().project([notice], {
      provider: 'pi', work: { running: [], recent: [], sessions: [
        { session: child, status: 'completed', detail: '', startedAt: at, endedAt: later },
      ] },
    });
    expect(turn?.sender?.session).toEqual(child);
  });
  it('retains the first card through a launch retry, mixes in native work and keeps reply chronology', () => {
    const accepted = { ...launch, id: 'retry', endedAt: at, result: { session: child, status: 'running' as const } };
    const native = { id: 'native', at, endedAt: at, operation: { type: 'native' as const, title: 'Search earlier decisions' },
      result: { agentId: 'agent-a', status: 'completed' as const } };
    const wait = { id: 'wait', at, operation: { type: 'wait' as const, sessions: [7] } };
    const projector = new SessionAgentTurnProjection();
    const pending = projector.project([exchange([step(launch)])], null)[0]!;
    expect(pending.steps[0]?.agentBoard?.agents).toMatchObject([{ id: 'launch', status: 'pending' }]);
    const waiting = projector.project([exchange([step(launch), step(accepted), step(native), step(wait)])], null)[0]!;
    expect(waiting.steps).toHaveLength(1);
    expect(waiting.steps[0]?.agentBoard).toMatchObject({
      agents: [{ id: 'launch', title: 'Review retries' }, { id: 'native', title: 'Search earlier decisions' }],
      wait: 'Waiting for Review retries', waiting: true,
    });
    const returned = { ...wait, endedAt: later, result: { session: child, status: 'completed' as const,
      reply: { id: 'answer', text: '**Checked.**', truncated: false } } };
    const comment = { id: 'narration', kind: 'say' as const, text: 'Continuing independently.' };
    const result = projector.project([exchange([step(launch), step(accepted), step(native), step(wait), comment, step(returned, 'receipt')])], null, 4)[0]!;
    expect(result.steps.map(row => row.id)).toEqual(['launch', 'narration', 'receipt']);
    expect(result.steps[0]?.agentBoard?.agents[0]).toMatchObject({ id: 'launch', status: 'completed' });
    expect(result.steps[2]?.agentReply).toMatchObject({ replyId: 'answer', text: '**Checked.**' });
  });

  it('updates just the affected turn when a child delivers a queued message', () => {
    const reply = { ...launch, endedAt: at, result: { session: child, status: 'running' as const } };
    const message = { id: 'message', at, endedAt: at, operation: { type: 'message' as const, sessions: [7], message: 'Check the timeout.' },
      result: { messageId: 'send-id', delivery: 'queued' as const, session: child } };
    const annotated = exchange([step(reply), step(message)]);
    const ordinary = { ...exchange([]), id: 'ordinary' };
    const streams = (delivered: readonly string[]): Pick<SessionChatState, 'provider' | 'work'> => ({ provider: 'codex', work: {
      sessions: [{ session: child, status: 'running', detail: '', startedAt: at, endedAt: null, delivered }],
      running: [], recent: [],
    } });
    const projector = new SessionAgentTurnProjection();
    const before = projector.project([ordinary, annotated], streams([]), 4);
    const after = projector.project([ordinary, annotated], streams(['send-id']), 4);
    expect(before[0]).toBe(after[0]);
    expect(before[1]?.steps[1]).toMatchObject({
      id: 'message', status: 'done', agentAction: { label: 'Messaged Review retries', detail: 'Check the timeout.', status: 'Queued' },
    });
    expect(after[1]?.steps[1]).toMatchObject({ id: 'message', agentAction: { status: 'Delivered' } });
    expect(projector.project([ordinary, annotated], streams(['send-id']), 4)[1]).toBe(after[1]);
  });

  it('retains a reported Claude native model at completion and leaves an unknown model absent', () => {
    const native: SessionAgentTurnEntry = {
      id: 'claude-agent', at, operation: { type: 'native', title: 'Check callbacks' },
      result: { agentId: 'child', status: 'completed' },
    };
    const project = (model?: string) => new SessionAgentTurnProjection().project([exchange([step(native)])], {
      provider: 'claude',
      work: { running: [], recent: [{ id: 'child-finished', kind: 'finished', tone: 'success', title: 'Check callbacks', detail: '', at: later,
        agentId: 'child', agentStatus: 'completed', model }] },
    })[0]?.agentCards?.[0]?.selection;
    expect(project('Sonnet')).toMatchObject({ provider: 'claude', model: 'Sonnet' });
    expect(project()?.model).toBeUndefined();
  });

  it('keeps OpenCode native tasks inspectable before completion and reconciles a resumed task and its background result', () => {
    const running: SessionAgentTurnEntry = {
      id: 'task', at, operation: { type: 'native', title: 'Review', identity: { provider: 'opencode', model: 'local/worker' } },
      result: { agentId: 'ses_review', status: 'running' },
    };
    const resumed: SessionAgentTurnEntry = { ...running, id: 'resume', operation: { ...running.operation, title: 'Review the follow-up' } };
    const returned: SessionAgentTurnEntry = {
      id: 'output', at: later, endedAt: later, operation: { type: 'native-wait', agents: ['ses_review'] },
      result: { agents: [{ agentId: 'ses_review', status: 'completed', detail: 'Review complete.' }] },
    };
    const projector = new SessionAgentTurnProjection();
    const state = { provider: 'opencode', nativeAgentInspection: true };
    expect(projector.project([exchange([step(running)])], state)[0]?.agentCards).toMatchObject([
      { id: 'task', status: 'running', target: { kind: 'native', agentId: 'ses_review' } },
    ]);
    const [first, next] = projector.project([
      exchange([step(running), step(resumed)], 'done'),
      { ...exchange([{ ...step(returned), kind: 'note' }]), id: 'follow-up' },
    ], state);
    expect(first?.agentCards).toMatchObject([{ id: 'task', status: 'completed', detail: 'Review complete.', selection: { provider: 'opencode', model: 'local/worker' } }]);
    expect(first?.steps.map(row => row.id)).toEqual(['task']);
    expect(next?.steps).toHaveLength(1);
  });

  it('projects Codex native controls onto their card and retains identity in a folded turn', () => {
    const spawn: SessionAgentTurnEntry = {
      id: 'spawn', at, operation: { type: 'native', title: 'Map checkout', identity: { provider: 'codex' } },
      result: { agentId: 'thread-1', status: 'running' },
    };
    const message: SessionAgentTurnEntry = {
      id: 'send', at, endedAt: at, operation: { type: 'message', agents: ['thread-1'], message: 'Also check retries' },
      result: { agentId: 'thread-1', delivery: 'accepted' },
    };
    const stop: SessionAgentTurnEntry = {
      id: 'close', at: later, endedAt: later, operation: { type: 'stop', agents: ['thread-1'] },
      result: { agentId: 'thread-1', status: 'stopped' },
    };
    const state = { provider: 'codex', nativeAgentInspection: true };
    const projector = new SessionAgentTurnProjection();
    const live = projector.project([exchange([step(spawn), step(message), step(stop)])], state)[0]!;
    expect(live.agentCards).toMatchObject([{ id: 'spawn', source: 'native', status: 'stopped', target: { kind: 'native', agentId: 'thread-1' } }]);
    expect(live.steps.map(row => row.id)).toEqual(['spawn', 'send']);
    expect(live.steps[1]?.agentAction).toMatchObject({ label: 'Messaged Map checkout', status: 'Delivered' });
    // A collapsed turn rebuilds the same card from its compact agent index.
    const folded = projector.project([{ ...exchange([], 'done'), agentIndex: [spawn, message, stop] }], state)[0]!;
    expect(folded.agentCards).toMatchObject([{ id: 'spawn', title: 'Map checkout', status: 'stopped', source: 'native' }]);
  });

  it('does not keep a resumed agent stopped', () => {
    const spawn: SessionAgentTurnEntry = { id: 'spawn', at, operation: { type: 'native', title: 'Map' }, result: { agentId: 't', status: 'running' } };
    const stop: SessionAgentTurnEntry = { id: 'stop', at, endedAt: at, operation: { type: 'stop', agents: ['t'] }, result: { status: 'stopped' } };
    const resume: SessionAgentTurnEntry = { id: 'resume', at: later, endedAt: later, operation: { type: 'message', agents: ['t'], message: 'Continue' }, result: { delivery: 'accepted' } };
    const card = new SessionAgentTurnProjection().project([exchange([step(spawn), step(stop), step(resume)])], { provider: 'codex' })[0]!.agentCards![0]!;
    expect(card.status).not.toBe('stopped');
  });

  it('carries confirmed controls across turns without applying a pending or failed stop', () => {
    const spawn: SessionAgentTurnEntry = { id: 'spawn', at, operation: { type: 'native', title: 'Review' },
      result: { agentId: 't', status: 'running' } };
    const stop: SessionAgentTurnEntry = { id: 'stop', at: later, operation: { type: 'stop', agents: ['t'] } };
    const first = { ...exchange([], 'done'), agentIndex: [spawn] };
    const project = (control: SessionAgentTurnEntry) => new SessionAgentTurnProjection().project([
      first, { ...exchange([step(control)]), id: 'next' },
    ], { provider: 'codex', nativeAgentInspection: true })[0]!.agentCards![0]!;
    expect(project(stop).status).toBe('unavailable');
    expect(project({ ...stop, endedAt: later, failed: true, result: { status: 'error' } }).status).toBe('unavailable');
    expect(project({ ...stop, endedAt: later, result: { status: 'stopped' } })).toMatchObject({ status: 'stopped', endedAt: Date.parse(later) });
  });

  it('keeps a completed launch separate from a later turn that resumes the same native worker', () => {
    const first: SessionAgentTurnEntry = { id: 'check', at, operation: { type: 'native', title: 'First check' }, result: { agentId: 'w', status: 'running' } };
    const done: SessionAgentTurnEntry = { id: 'done', at, endedAt: at, operation: { type: 'native-wait', agents: ['w'] },
      result: { agents: [{ agentId: 'w', status: 'completed', detail: 'First check passed' }] } };
    const resume: SessionAgentTurnEntry = { ...first, id: 'resume', at: later, operation: { type: 'native', title: 'Second check' } };
    const [old, active] = new SessionAgentTurnProjection().project([
      exchange([step(first), step(done)], 'done'), { ...exchange([step(resume)]), id: 'follow-up' },
    ], { provider: 'opencode', nativeAgentInspection: true, work: { recent: [], running: [{
      id: 'subagent:w', agentId: 'w', kind: 'agent', label: 'Second check', status: 'running', detail: 'Reading', startedAt: later, stoppable: true, orphaned: false,
    }] } });
    expect(old?.agentCards).toMatchObject([{ title: 'First check', status: 'completed', detail: 'First check passed', stoppable: false }]);
    expect(active?.agentCards).toMatchObject([{ title: 'Second check', status: 'running', stoppable: true }]);
  });

  it('marks delegated sessions by source and flags another task', () => {
    const accepted: SessionAgentTurnEntry = { ...launch, endedAt: at, result: { session: { ...child, taskId: 9 }, status: 'running' } };
    const [turn] = new SessionAgentTurnProjection().project([exchange([step(accepted)])], null, 4);
    expect(turn?.agentCards).toMatchObject([{ source: 'session', elsewhere: true }]);
    const [same] = new SessionAgentTurnProjection().project([exchange([step({ ...accepted, result: { session: child } })])], null, 4);
    expect(same?.agentCards?.[0]?.elsewhere).toBeUndefined();
  });

  it('keeps a typed native notice heading unless its agent card is mounted', () => {
    const outcome: SessionAgentTurnEntry = { id: 'notice', at, endedAt: at, operation: { type: 'native-wait', agents: ['elsewhere'] },
      result: { agents: [{ agentId: 'elsewhere', status: 'completed' }] } };
    const notice: WorkStep = { id: 'notice', kind: 'tool', verb: 'Agent finished', status: 'done', agentEntry: outcome };
    const [turn] = new SessionAgentTurnProjection().project([exchange([notice], 'done')], { provider: 'claude' });
    expect(turn?.steps).toEqual([notice]);
    const spawn: SessionAgentTurnEntry = { id: 'spawn', at, operation: { type: 'native', title: 'Map' }, result: { agentId: 'elsewhere', status: 'running' } };
    const [mounted] = new SessionAgentTurnProjection().project([exchange([step(spawn), notice], 'done')], { provider: 'claude', nativeAgentInspection: true });
    expect(mounted?.steps.map(row => row.id)).toEqual(['spawn']);
    expect(mounted?.agentCards?.[0]?.status).toBe('completed');
    const [active] = new SessionAgentTurnProjection().project([exchange([step(spawn), notice])], { provider: 'claude', nativeAgentInspection: true });
    expect(active?.steps[0]?.agentBoard?.wait).toBeUndefined();
  });

  it('distinguishes an implicit Codex wait tool from a completion notice with a display verb', () => {
    const wait: SessionAgentTurnEntry = { id: 'wait', toolId: 'native-call', at, endedAt: later, operation: { type: 'native-wait', agents: [] } };
    const [turn] = new SessionAgentTurnProjection().project([exchange([{ ...step(wait), verb: 'Coordinate agents' }], 'done')], { provider: 'codex' });
    expect(turn?.steps[0]?.agentAction?.label).toBe('Wait ended for agents');
  });

  it('keeps a native notice that carries the full output beside its mounted card', () => {
    const spawn: SessionAgentTurnEntry = { id: 'spawn', at, operation: { type: 'native', title: 'Map' }, result: { agentId: 'a', status: 'running' } };
    const outcome: SessionAgentTurnEntry = { id: 'done', at, endedAt: at, operation: { type: 'native-wait', agents: ['a'] },
      result: { agents: [{ agentId: 'a', status: 'completed', detail: 'Short excerpt' }] } };
    const notice: WorkStep = { id: 'done', kind: 'tool', verb: 'Agent finished', status: 'done', output: 'The full handback text.', agentEntry: outcome };
    const [turn] = new SessionAgentTurnProjection().project([exchange([step(spawn), notice], 'done')], { provider: 'claude', nativeAgentInspection: true });
    expect(turn?.steps.map(row => row.id)).toEqual(['spawn', 'done']);
    expect(turn?.steps[1]?.output).toBe('The full handback text.');
    expect(turn?.agentCards?.[0]?.status).toBe('completed');
  });
});
