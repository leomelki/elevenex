import type { AgentTranscriptItem } from '../agent-runtime/agent-runtime.types.js';
import { splitSessionAgentPrompt } from '../sessions/session-agent-message.js';

/** Raw runtime rows and typed transcript items share these fields. */
type PromptRow = { readonly kind?: unknown; readonly content?: unknown };
const agentMessages = new WeakMap<PromptRow, boolean>();

/** A session message or delegation update delivered by another agent. */
export function isAgentMessagePrompt(item: PromptRow): boolean {
  if (item.kind !== 'user' || typeof item.content !== 'string' || !item.content.startsWith('[Elevenex session message ')) return false;
  const cached = agentMessages.get(item);
  if (cached !== undefined) return cached;
  const message = splitSessionAgentPrompt(item.content).sender?.purpose === 'message';
  agentMessages.set(item, message);
  return message;
}

/**
 * Desktop turns follow the work that people and delegating agents request.
 * An agent message continues the current turn, even when the provider starts
 * a new run to read it, so its activity and duration stay with that turn.
 */
export function startsChatTurn(item: PromptRow): boolean {
  return item.kind === 'user' && !isAgentMessagePrompt(item);
}

/**
 * Worked seconds from the turn's prompt through its latest row. A message that
 * arrives after the agent settled on a reply resumes the clock; the wait before
 * it is not work. A message steered into a running provider turn is.
 */
export function chatTurnWorkedSeconds(rows: readonly AgentTranscriptItem[]): number | undefined {
  const started = Date.parse(rows[0]?.timestamp ?? '');
  if (!Number.isFinite(started)) return undefined;
  let worked = 0;
  let latest = started;
  // Runtime notices and change captures can follow a reply without being work.
  let settled = false;
  for (const item of rows.slice(1)) {
    const at = Date.parse(item.timestamp);
    if (Number.isFinite(at) && at > latest) {
      if (!(settled && isAgentMessagePrompt(item))) worked += at - latest;
      latest = at;
    }
    if (item.kind !== 'system') settled = item.kind === 'assistant' && item.assistantPhase !== 'commentary';
  }
  return worked / 1000;
}
