import { randomUUID } from 'node:crypto';
import { QueuedPromptDispatches } from './queued-prompt-dispatches.js';
import { candidatePiAgentTurn, markSessionAgentTurn, sessionAgentPrompt } from '../sessions/session-agent-message.js';
import type { AgentTranscriptItem } from './agent-runtime.types.js';

describe('authenticated queue receipts', () => {
  const agent = () => sessionAgentPrompt('Same text', { sessionId: 7 }, 'message', randomUUID());
  const receipt = (id: string, content: string): AgentTranscriptItem => ({
    id, kind: 'user', content, timestamp: new Date().toISOString(),
  });

  it.each(['start', 'steer', 'confirmed steer'])('recognizes a %s exactly once', kind => {
    const tracked = new QueuedPromptDispatches();
    const prompt = agent();
    const sent = kind === 'start' ? prompt : candidatePiAgentTurn(prompt, randomUUID());
    const delivered = kind === 'steer' ? sent : markSessionAgentTurn(sent, true);
    const state = { liveItems: [receipt('preexisting', delivered)] };
    tracked.begin(state, { id: 'one', prompt, agentMessage: true });
    tracked.begin(state, { id: 'two', prompt, agentMessage: true });
    state.liveItems.push(receipt('different', markSessionAgentTurn(agent(), true)));
    expect(tracked.current(state)).toHaveLength(2);
    state.liveItems.push(receipt('actual', delivered));
    expect(tracked.current(state).map(row => row.id)).toEqual(['two']);
    expect(tracked.current(state).map(row => row.id)).toEqual(['two']);
    state.liveItems.push(receipt('second', delivered));
    expect(tracked.current(state)).toEqual([]);
  });

  it('keeps strict text matching for ordinary prompts', () => {
    const tracked = new QueuedPromptDispatches();
    const prompt = agent();
    const state = { liveItems: [] as AgentTranscriptItem[] };
    tracked.begin(state, { id: 'original', prompt });
    state.liveItems.push(receipt('other', markSessionAgentTurn(prompt, true)));
    expect(tracked.current(state)).toHaveLength(1);
  });
});
