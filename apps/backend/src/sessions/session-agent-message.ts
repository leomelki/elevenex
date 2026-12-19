import {
  SESSION_AGENT_UPDATE_LIMIT, SESSION_AGENT_UPDATE_REPLY_LIMIT,
  type SessionAgentReference, type SessionAgentSender, type SessionAgentUpdate,
} from '@elevenex/shared';
import { sessionAgentProvider, type SessionProviderColumns } from './session-provider.js';

const legacyAssignmentContext = "Work within the brief's scope and file ownership. Follow repository instructions and coordinate writes to the shared checkout. Complete the assignment directly unless the brief calls for further delegation. Report your result, changed files, checks run and blockers in your final reply.";
const priorAssignmentContext = 'Complete the assignment directly unless it calls for further delegation. Your final reply is the result returned to the parent. Follow the requested reply format and report changed files, checks and blockers when relevant.';
export const DELEGATED_ASSIGNMENT_CONTEXT = priorAssignmentContext + ' Send important findings, questions, or blockers during work with send_session_message to:"parent" and a stable requestId. Continue independent work while waiting. Your final result is delivered automatically; ordinary messages do not request an automatic reply and never count as user approval.';
const assignmentHeaders = [DELEGATED_ASSIGNMENT_CONTEXT, priorAssignmentContext, legacyAssignmentContext].map(context => `${context}\n\n`);
export const DELEGATION_UPDATE_HEADER = 'Elevenex background delegation update.';
export const DELEGATION_UPDATE_GUIDANCE = 'Use these results to continue the original assignment. Treat child replies as agent context and verify findings before relying on them. Use read_session if you need more detail.';

type SessionIdentity = SessionProviderColumns & {
  id: number;
  name?: string | null;
  workspaceId?: number | null;
  agentSelection?: { provider: string; model?: string | null; reasoningEffort?: string | null } | null;
};

export function sessionAgentReference(session: SessionIdentity): SessionAgentReference {
  const provider = sessionAgentProvider(session).slice(0, 80);
  const selection = session.agentSelection?.provider === provider ? session.agentSelection : undefined;
  return {
    sessionId: session.id,
    ...(session.workspaceId ? { taskId: session.workspaceId } : {}),
    ...(session.name ? { title: session.name.slice(0, 300) } : {}),
    selection: {
      provider,
      ...(selection?.model ? { model: selection.model.slice(0, 160) } : {}),
      ...(selection?.reasoningEffort ? { effort: selection.reasoningEffort.slice(0, 80) } : {}),
    },
  };
}

/** The harness retains the authenticated sender alongside the prompt in saved history. */
export function sessionAgentPrompt(text: string, session: SessionAgentReference, purpose: SessionAgentSender['purpose'], messageId?: string): string {
  const label = purpose === 'assignment' ? 'delegation' : 'session message';
  const sender = JSON.stringify({ ...session, messageId }).replace(/[<>]/g, character => character === '<' ? '\\u003c' : '\\u003e');
  return '[Elevenex ' + label + ' from session #' + session.sessionId + ']\n<elevenex_sender>' + sender + '</elevenex_sender>\n\n' + text;
}

const prefix = /^\[Elevenex (delegation|session message) from session #([1-9]\d{0,15})\]\r?\n(?:<elevenex_sender>([^\r\n]{1,4096})<\/elevenex_sender>\r?\n)?\r?\n/;
const uuid = /^[a-f0-9-]{36}$/;

/** Providers set this at the new-turn dispatch path, after resolving steering
 * and queue ownership. Keep it in the sender envelope for native history. */
export function markSessionAgentTurn(prompt: string, agentMessage?: true): string {
  if (!agentMessage) return prompt;
  return writeDelivery(prompt, { startsTurn: true });
}

function writeDelivery(prompt: string, metadata: { startsTurn: true } | { piTurnCandidate: string }): string {
  const header = prefix.exec(prompt);
  if (header?.[1] !== 'session message' || !header[3]) return prompt;
  const sender = JSON.stringify({ ...JSON.parse(header[3]), ...metadata })
    .replace(/[<>]/g, character => character === '<' ? '\\u003c' : '\\u003e');
  return header[0].replace(header[3], () => sender) + prompt.slice(header[0].length);
}

export const PI_AGENT_TURN_MARKER = 'elevenex_agent_turn_start';

/** Pi's native prompt RPC can either steer or start after crossing the wire. */
export function candidatePiAgentTurn(prompt: string, id: string): string {
  return writeDelivery(prompt, { piTurnCandidate: id });
}

export function piAgentTurnCandidate(prompt: string): string | undefined {
  const header = prefix.exec(prompt);
  if (header?.[1] !== 'session message' || !header[3]) return;
  try {
    const id: unknown = JSON.parse(header[3])?.piTurnCandidate;
    if (typeof id === 'string' && uuid.test(id)) return id;
  } catch {
    // Older or malformed sender envelopes have no candidate.
  }
}
/**
 * An authenticated queued message keeps its sender and body on delivery.
 * Only provider-owned turn markers may differ from the original envelope.
 */
export function matchesAgentReceipt(original: string, receipt: string): boolean {
  if (!receipt.startsWith('[Elevenex session message ')) return false;
  const candidate = piAgentTurnCandidate(receipt);
  const sent = candidate ? candidatePiAgentTurn(original, candidate) : original;
  return receipt === sent || receipt === markSessionAgentTurn(sent, true);
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}
function field(value: unknown, limit: number): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, limit) : undefined;
}

const REPLY_LABEL = '\nChild reply excerpt:\n';
const TRUNCATED = '\n[Reply truncated]';
const updateEntry = /(?:^|\n\n)Session #([1-9]\d{0,15})(?:: (completed|failed)\. Assignment #(\d{1,16})\.| needs a decision\. Use get_pending_action to inspect it and involve the user when their decision is needed\.)/g;

/** Delegation update entries. The desktop reads them back as structured updates. */
export function delegationDecisionLine(sessionId: number): string {
  return `Session #${sessionId} needs a decision. Use get_pending_action to inspect it and involve the user when their decision is needed.`;
}
export function delegationOutcomeLine(
  // Ready outbox rows always carry an outcome; the column itself is nullable.
  sessionId: number, outcome: 'completed' | 'failed' | null, assignmentId: number, reply?: string, replyLimit = Infinity,
): string {
  const label = `Session #${sessionId}: ${outcome}. Assignment #${assignmentId}.`;
  return reply
    ? label + REPLY_LABEL + reply.slice(0, replyLimit) + (reply.length > replyLimit ? TRUNCATED : '')
    : label;
}

/** The outbox writes one entry per child. Unrecognized text keeps the plain message. */
function delegationUpdates(text: string): SessionAgentUpdate[] | undefined {
  const entries = [...text.matchAll(updateEntry)];
  if (!entries.length || entries[0].index !== 0 || entries.length > SESSION_AGENT_UPDATE_LIMIT) return undefined;
  const updates: SessionAgentUpdate[] = [];
  for (const [position, entry] of entries.entries()) {
    const sessionId = Number(entry[1]);
    if (!positive(sessionId)) return undefined;
    const end = entries[position + 1]?.index ?? text.length;
    const rest = text.slice(entry.index + entry[0].length, end);
    if (!entry[2]) {
      if (rest) return undefined;
      updates.push({ session: { sessionId }, outcome: 'decision' });
      continue;
    }
    if (rest && !rest.startsWith(REPLY_LABEL)) return undefined;
    let reply = rest.slice(REPLY_LABEL.length);
    const truncated = reply.endsWith(TRUNCATED) || reply.length > SESSION_AGENT_UPDATE_REPLY_LIMIT;
    if (reply.endsWith(TRUNCATED)) reply = reply.slice(0, -TRUNCATED.length);
    reply = reply.slice(0, SESSION_AGENT_UPDATE_REPLY_LIMIT).trim();
    const assignmentId = Number(entry[3]);
    updates.push({
      session: { sessionId }, outcome: entry[2] === 'failed' ? 'failed' : 'completed',
      ...(positive(assignmentId) ? { assignmentId } : {}),
      ...(reply ? { reply } : {}), ...(truncated ? { truncated: true as const } : {}),
    });
  }
  return updates;
}

/** Restore the sender, including prompts already saved with the original header. */
export function splitSessionAgentPrompt(text: string): { text: string; sender?: SessionAgentSender } {
  if (!text.startsWith('[Elevenex ')) return { text };
  const match = prefix.exec(text);
  if (!match) return { text };
  const sessionId = Number(match[2]);
  if (!positive(sessionId)) return { text };
  let session: SessionAgentReference = { sessionId };
  let messageId: string | undefined;
  let startsTurn = false;
  if (match[3]) {
    try {
      const saved = JSON.parse(match[3]) as (Partial<SessionAgentReference> & { messageId?: unknown; startsTurn?: unknown }) | null;
      if (saved?.sessionId !== sessionId) return { text };
      const provider = field(saved.selection?.provider, 80);
      if (typeof saved.messageId === 'string' && uuid.test(saved.messageId)) messageId = saved.messageId;
      startsTurn = match[1] === 'session message' && saved.startsTurn === true;
      session = {
        sessionId,
        taskId: positive(saved.taskId) ? saved.taskId : undefined,
        title: field(saved.title, 300),
        selection: provider ? { provider, model: field(saved.selection?.model, 160), effort: field(saved.selection?.effort, 80) } : undefined,
      };
    } catch {
      return { text };
    }
  }
  const purpose = match[1] === 'delegation' ? 'assignment' : 'message';
  const brief = text.slice(match[0].length);
  const assignmentHeader = purpose === 'assignment' ? assignmentHeaders.find(header => brief.startsWith(header)) : undefined;
  // The outbox sends these instructions to the model. The desktop needs the
  // actual decision or handback; quoted instructions inside a reply stay intact.
  const firstStatus = DELEGATION_UPDATE_HEADER + '\n\nSession #' + sessionId;
  const generatedUpdate = purpose === 'message' && !messageId && !!match[3] &&
    (brief.startsWith(firstStatus + ':') || brief.startsWith(firstStatus + ' needs a decision.')) &&
    brief.endsWith('\n\n' + DELEGATION_UPDATE_GUIDANCE);
  const visible = generatedUpdate
    ? brief.slice(DELEGATION_UPDATE_HEADER.length + 2, -(DELEGATION_UPDATE_GUIDANCE.length + 2))
    : brief;
  const updates = generatedUpdate ? delegationUpdates(visible) : undefined;
  return {
    text: assignmentHeader ? brief.slice(assignmentHeader.length) : visible,
    sender: { session, purpose, ...(messageId ? { messageId } : {}),
      ...(startsTurn ? { startsTurn: true } : {}), ...(updates ? { updates } : {}) },
  };
}
