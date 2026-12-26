import { randomBytes } from 'node:crypto';
import {
  Injectable,
  OnModuleDestroy,
  ServiceUnavailableException,
} from '@nestjs/common';
import type {
  DesktopClientSession,
  DesktopClientSessionRequest,
} from '@elevenex/shared';
import { localDesktopAccess } from '../config/desktop-access.js';

const lifetimeMs = 15 * 60 * 1000;
const maxSessions = 256;

export interface ClientPrincipal {
  readonly role: DesktopClientSessionRequest['role'];
  readonly scopeId: string;
  readonly taskId?: number;
  readonly signal: AbortSignal;
  readonly expiresAt: number;
}

interface Session {
  readonly principal: ClientPrincipal;
  readonly cancellation: AbortController;
  readonly timer: NodeJS.Timeout;
}

@Injectable()
export class ClientSessions implements OnModuleDestroy {
  readonly enabled =
    !!process.env.ELEVENEX_DESKTOP_SOCKET ||
    /^[a-f0-9]{64}$/.test(localDesktopAccess() ?? '');
  private readonly sessions = new Map<string, Session>();
  private closed = false;

  issue(request: DesktopClientSessionRequest): DesktopClientSession {
    // Fail closed at capacity without interrupting other windows' streams.
    if (!this.enabled || this.closed || this.sessions.size >= maxSessions) {
      throw new ServiceUnavailableException();
    }

    const token = randomBytes(32).toString('hex');
    const expiresAt = Date.now() + lifetimeMs;
    const cancellation = new AbortController();
    const principal = Object.freeze({
      role: request.role,
      scopeId: request.scopeId,
      ...(request.role === 'review' && { taskId: request.taskId }),
      signal: cancellation.signal,
      expiresAt,
    });
    const timer = setTimeout(() => this.revoke(token), lifetimeMs).unref();
    this.sessions.set(token, { principal, cancellation, timer });
    return { version: 1, token, expiresAt };
  }

  authenticate(token: string): ClientPrincipal | null {
    const session = this.sessions.get(token);
    if (!session) return null;
    // Timers can run late after suspend or under event-loop pressure.
    if (Date.now() >= session.principal.expiresAt) {
      this.revoke(token);
      return null;
    }
    return session.principal;
  }

  revoke(token: string): void {
    const session = this.sessions.get(token);
    if (!session) return;
    this.sessions.delete(token);
    clearTimeout(session.timer);
    session.cancellation.abort();
  }

  onModuleDestroy(): void {
    this.closed = true;
    for (const token of this.sessions.keys()) this.revoke(token);
  }
}
