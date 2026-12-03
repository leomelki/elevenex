import type { SessionAgentSelection, SessionChatWorkStatus } from '@elevenex/shared';

export const MAX_NATIVE_AGENTS_PER_CONVERSATION = 32;

/** The owner selection supplies the scope, task and provider conversation. */
export interface NativeAgentNavigation {
  readonly agentId: string;
  readonly title: string;
  readonly status: SessionChatWorkStatus;
  readonly detail?: string;
  readonly selection?: SessionAgentSelection;
}
