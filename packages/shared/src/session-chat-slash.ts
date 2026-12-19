export const SESSION_CHAT_SLASH_LIMIT = 256;
export const SESSION_CHAT_SLASH_DESCRIPTION_LIMIT = 400;

export function isSessionChatSlashToken(value: unknown): value is string {
  return typeof value === 'string' && /^[/$][\w][\w.:-]{0,159}$/.test(value);
}

/** A text-only steer cannot carry a native command or skill invocation. */
export function requiresQueuedCommand(provider: string | undefined, text: string): boolean {
  return provider === 'opencode' && /^\s*\/[\w][\w.:-]{0,159}(?=\s|$)/.test(text);
}

export interface SessionChatSlashRead {
  readonly taskId: number;
  readonly sessionId: number;
  readonly provider: string;
  readonly requestId: string;
}

export interface SessionChatSlashItem {
  readonly label: string;
  readonly token: string;
  readonly kind: 'skill' | 'command';
  readonly description: string;
}

export interface SessionChatSlashReply extends Omit<SessionChatSlashRead, 'requestId'> {
  readonly items: readonly SessionChatSlashItem[];
}
