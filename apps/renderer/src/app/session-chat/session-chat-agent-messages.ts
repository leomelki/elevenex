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
  const updates = sender.updates;
  if (updates?.length)
    // The first entry keeps the record's identity for anchors and arrival motion.
    return updates.map((update, index) => step(index ? id + ':' + index : id, {
      sender: { kind: 'session', session: known(update.session) }, delivery: update.outcome,
      text: update.reply ?? '', truncated: update.truncated === true,
    }));
  return [step(id, { sender: { kind: 'session', session: sender.session }, delivery: 'message', text: item.text, truncated: item.truncated })];
}

/**
 * A harness subagent's message or outcome reads like an Elevenex agent's. The
 * agent entry stays on the step so its board card still learns the outcome.
 * Returns undefined for notices from engines that do not describe the sender.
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
