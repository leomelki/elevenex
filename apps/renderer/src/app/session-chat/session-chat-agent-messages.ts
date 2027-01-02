import type { SessionAgentReference, SessionChatRecord } from '@elevenex/shared';
import type { AgentWorkReply, WorkStep } from '../conversation';
import { noticeDetail, type NoticeRecord } from './session-chat-notice';

const step = (id: string, agentReply: AgentWorkReply, extra: Partial<WorkStep> = {}): WorkStep =>
  ({ id, kind: 'tool', marker: 'event', status: 'done', agentReply, ...extra });

/**
 * Another agent's message is context delivered to the turn it continues. It
 * reads as a quoted event in that turn, like a harness subagent's handback,
 * rather than as a prompt. A delegation update quotes each child it reports.
 */
export function agentMessageSteps(item: SessionChatRecord, id: string): WorkStep[] {
  const sender = item.sender;
  if (!sender) return [];
  const known = (session: SessionAgentReference) =>
    session.sessionId === sender.session.sessionId ? { ...session, ...sender.session } : session;
  const updates = sender.updates, time = Date.parse(item.timestamp), at = Number.isFinite(time) ? { at: time } : {};
  if (updates?.length)
    // The first entry keeps the record's identity for anchors and arrival motion.
    return updates.map((update, index) => step(index ? id + ':' + index : id, {
      sender: { kind: 'session', session: known(update.session) }, delivery: update.outcome,
      ...(update.assignmentId !== undefined ? { assignmentId: update.assignmentId } : {}),
      text: update.reply ?? '', truncated: update.truncated === true, ...at,
    }));
  return [step(id, { sender: { kind: 'session', session: sender.session }, delivery: 'message', text: item.text, truncated: item.truncated, ...at })];
}

function combineAssignmentReplies(first: AgentWorkReply, next: AgentWorkReply): AgentWorkReply | undefined {
  if (first.replyId && next.replyId && first.replyId !== next.replyId) return undefined;
  const firstText = first.text.trim(), nextText = next.text.trim();
  let body = first;
  if (!firstText || (first.truncated && nextText.startsWith(firstText) && (nextText.length > firstText.length || !next.truncated)))
    body = next;
  else if (nextText && nextText !== firstText && !(next.truncated && firstText.startsWith(nextText)))
    return undefined;
  // The wait carries the original reply's link and any change evidence.
  const receipt = next.replyId && (!first.replyId || (!first.files?.length && next.files?.length)) ? next : first;
  return { ...receipt, delivery: first.delivery, text: body.text, truncated: body.truncated };
}

/** A wait and an automatic completion can report the same assignment in either order. */
export function reconcileDelegationReplies(steps: readonly WorkStep[]): readonly WorkStep[] {
  const positions = new Map<string, number>();
  const rows: WorkStep[] = [];
  for (const step of steps) {
    const reply = step.agentReply;
    if (reply?.sender.kind === 'session' && reply.assignmentId !== undefined &&
        (reply.delivery === undefined || reply.delivery === 'completed')) {
      const key = reply.sender.session.sessionId + ':' + reply.assignmentId;
      const position = positions.get(key);
      if (position === undefined) positions.set(key, rows.length);
      else {
        const first = rows[position]!;
        const combined = first.agentReply && combineAssignmentReplies(first.agentReply, reply);
        if (combined) {
          // A collected reply stays readable outside the activity group even if its notice landed first.
          rows[position] = { ...first, kind: combined.replyId ? 'note' : first.kind, agentReply: combined };
          continue;
        }
      }
    }
    rows.push(step);
  }
  return rows;
}

/**
 * A harness subagent's message or outcome reads like an Elevenex agent's. The
 * agent entry stays on the step so its board card still learns the outcome.
 * Returns undefined for notices without a sender.
 */
export function inboundNoticeStep(item: NoticeRecord & Pick<SessionChatRecord, 'agent' | 'truncated'>, id: string): WorkStep | undefined {
  const inbound = item.notice.inbound;
  if (item.notice.kind !== 'agent' || !inbound) return undefined;
  const agentId = inbound.agentId ?? (item.agent?.operation.type === 'native-wait' && item.agent.operation.agents?.length === 1
    ? item.agent.operation.agents[0] : undefined);
  const detail = noticeDetail(item);
  // Claude task notices lead their detail with the task label, which is the heading's name.
  const lines = detail.split(/\r?\n/);
  const text = inbound.name && lines[0]?.trim() === inbound.name ? lines.slice(1).join('\n').trim() : detail;
  return step(id, {
    sender: { kind: 'native', title: inbound.name || 'Agent', ...(agentId ? { agentId } : {}) },
    delivery: inbound.delivery,
    text: inbound.withheld ? '' : text,
    truncated: item.truncated,
    ...(inbound.withheld ? { withheld: true as const } : {}),
  }, { status: inbound.delivery === 'failed' ? 'failed' : 'done', ...(item.agent ? { agentEntry: item.agent } : {}) });
}
