import type { SessionAgentReference, SessionAgentSelection, SessionChatChangedFile, SessionChatWorkStatus } from '@elevenex/shared';
import type { Status } from '../../ui';

export type AgentWorkTarget =
  | { readonly kind: 'session'; readonly session: SessionAgentReference }
  | { readonly kind: 'native'; readonly agentId: string };

export interface AgentWorkIntent {
  readonly target: AgentWorkTarget;
  /** `inspect` reads an agent in place; the others navigate or change it. */
  readonly action: 'open' | 'inspect' | 'answer' | 'message' | 'stop' | 'return';
  readonly itemId?: string;
  readonly turnId?: string;
  readonly origin?: HTMLElement;
}

export function agentControl(event: Event): HTMLElement | undefined {
  return event.currentTarget instanceof HTMLElement ? event.currentTarget : undefined;
}

export interface AgentWorkMessage {
  readonly id: string;
  readonly text: string;
  readonly status: 'Sending…' | 'Queued' | 'Delivered' | 'Unconfirmed' | 'Failed';
}

export interface AgentWorkCard {
  readonly id: string;
  readonly title: string;
  readonly selection?: SessionAgentSelection;
  readonly role?: string;
  readonly status: SessionChatWorkStatus;
  readonly detail: string;
  readonly startedAt?: number;
  readonly endedAt?: number;
  readonly usage?: string;
  readonly target?: AgentWorkTarget;
  /** Where the agent lives: a harness subagent inside this turn, or a separate Elevenex session. */
  readonly source?: 'native' | 'session';
  /** A delegated session that belongs to another task than the parent conversation. */
  readonly elsewhere?: true;
  readonly ownSession?: true;
  readonly stoppable?: boolean;
  readonly messages?: readonly AgentWorkMessage[];
}

export interface AgentWorkBoard {
  readonly agents: readonly AgentWorkCard[];
  readonly wait?: string;
  readonly waiting?: boolean;
}

/**
 * Who delivered a message to the turn: an Elevenex session, or a harness
 * subagent of this conversation. Both read the same way in the thread.
 */
export type AgentWorkSender =
  | { readonly kind: 'session'; readonly session: SessionAgentReference }
  | {
    readonly kind: 'native';
    readonly title: string;
    readonly agentId?: string;
    readonly selection?: SessionAgentSelection;
    /** Present when this view can inspect the agent. */
    readonly target?: AgentWorkTarget;
  };

export interface AgentWorkReply {
  readonly sender: AgentWorkSender;
  /**
   * How the text reached this conversation. Omitted for a reply the agent read
   * or waited for; the others were delivered to the turn.
   */
  readonly delivery?: 'message' | 'assignment' | 'completed' | 'failed' | 'stopped' | 'unavailable' | 'decision';
  /** Correlates a completed delegation with its wait receipt in the same turn. */
  readonly assignmentId?: number;
  /** Epoch ms, when it was delivered to the turn. */
  readonly at?: number;
  /** The source item in the agent's transcript, when known. */
  readonly replyId?: string;
  readonly text: string;
  readonly truncated: boolean;
  /** The harness kept the text private, for example as encrypted content. */
  readonly withheld?: true;
  readonly files?: readonly SessionChatChangedFile[];
  readonly totalFiles?: number;
  readonly sharedChanges?: boolean;
}

export function agentSenderTitle(sender: AgentWorkSender): string {
  return sender.kind === 'session' ? sessionAgentTitle(sender.session) : sender.title;
}
export function agentSenderSelection(sender: AgentWorkSender): SessionAgentSelection | undefined {
  return sender.kind === 'session' ? sender.session.selection : sender.selection;
}

export interface AgentWorkAction {
  readonly label: string;
  readonly detail?: string;
  readonly status?: string;
  readonly target?: AgentWorkTarget;
}

export function sessionAgentTitle(session: SessionAgentReference): string {
  return session.title || 'Session ' + session.sessionId;
}

const harnessLabels: Readonly<Record<string, string>> = {
  claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode', pi: 'Pi', antigravity: 'Antigravity',
};
export function agentIdentity(selection?: SessionAgentSelection, includeHarness = false): string {
  if (!selection) return '';
  const harness = harnessLabels[selection.provider] ?? selection.provider;
  const effort = selection.effort;
  return [includeHarness || !selection.model ? harness : '', selection.model,
    effort ? effort.charAt(0).toUpperCase() + effort.slice(1) : ''].filter(Boolean).join(' · ');
}

export function agentWorkState(status: SessionChatWorkStatus): { glyph: Status; label: string } {
  switch (status) {
    case 'pending': return { glyph: 'queued', label: 'Starting' };
    case 'running': return { glyph: 'running', label: 'Running' };
    case 'waiting': return { glyph: 'attention', label: 'Needs you' };
    case 'paused': return { glyph: 'queued', label: 'Paused' };
    case 'completed': return { glyph: 'done', label: 'Done' };
    case 'error': return { glyph: 'failed', label: 'Failed' };
    case 'stopped':
    case 'interrupted': return { glyph: 'queued', label: 'Stopped' };
    case 'closed': return { glyph: 'done', label: 'Closed' };
    default: return { glyph: 'queued', label: 'Status unavailable' };
  }
}

export function agentWorkLive(status: SessionChatWorkStatus): boolean {
  return status === 'pending' || status === 'running' || status === 'waiting' || status === 'paused';
}
