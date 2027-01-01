import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { BackendScope } from '@elevenex/shared';
import { BackendClient, type BackendLease } from '../backend-client/client';
import { DesktopClientSessions } from '../backend-client/client-sessions';
import { TerminalLifetime } from '../backend-client/terminal-lifetime';
import { requestBackendJson } from '../backend-client/transport';
import { busy, invalid, stale, unpaired, unavailable } from './errors';

const invitationMs = 120_000;
const confirmationMs = 95_000;
const deviceMs = 8 * 60 * 60_000;
const documentMs = 2 * 60 * 60_000;
const cookie = '__Host-elevenex-phone';
export const clearCookie = cookie + '=; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=0';
const documentId = 1; // A private BackendClient, never an Electron webContents id.

export interface PhoneOwner {
  readonly client: BackendClient;
  readonly windowId: number;
  readonly scopeId: string;
  readonly name: string;
  confirm(deviceName: string, signal: AbortSignal): Promise<boolean>;
  taskFinished(taskId: number): void;
}

export async function machineIdentity(lease: BackendLease): Promise<string> {
  const { endpoint, signal } = lease;
  const info = await requestBackendJson(endpoint, { path: '/api/info', limit: 64 * 1024 },
    AbortSignal.any([signal, AbortSignal.timeout(10_000)]));
  if (!info || typeof info !== 'object' || !('backendSha' in info) || info.backendSha !== endpoint.version ||
      !('machineId' in info) || typeof info.machineId !== 'string' ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(info.machineId)) throw unavailable();
  // This is the engine database's durable UUID, independent of port, key and restart.
  return createHash('sha256').update('elevenex.phone.machine.v1\0' + info.machineId).digest('hex');
}

function deviceName(value: unknown): string {
  if (typeof value !== 'string' || value.length > 64 || !value.trim() ||
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) invalid();
  return value.trim();
}

/**
 * A single consent grants one device the machine already held by one workspace
 * window. The device owns terminals across reloads. Each document owns a new
 * engine credential, its own budgets and all of its outstanding work.
 */
export class PhoneAccess {
  private readonly client: BackendClient;
  private readonly sessions: DesktopClientSessions;
  private readonly invitation = new AbortController();
  readonly waiting = this.invitation.signal;
  private readonly lifetime = new AbortController();
  readonly ended = this.lifetime.signal;
  private code = String(randomInt(100_000_000)).padStart(8, '0');
  private attempts = 5;
  private credential?: Buffer;
  private deadline = Date.now() + invitationMs;
  private timeout = setTimeout(() => this.revoke(), invitationMs);
  private document?: {
    readonly id: string; readonly deadline: number; readonly timer: NodeJS.Timeout; readonly controller: AbortController;
  };
  private readonly openings: number[] = [];
  readonly terminals = new TerminalLifetime();

  constructor(
    private readonly owner: PhoneOwner, private readonly anchor: BackendLease,
    readonly machineId: string, private readonly certificateExpiry: number,
  ) {
    this.client = new BackendClient(() => this.current() ? anchor.endpoint : null, () => {});
    this.sessions = new DesktopClientSessions(this.client, () => ({ role: 'workspace' }));
  }

  get invitationCode(): string { return this.code; }

  private current(): boolean {
    return !this.ended.aborted && !this.anchor.signal.aborted && Date.now() < this.certificateExpiry &&
      this.owner.client.state(this.owner.windowId).scope?.id === this.owner.scopeId;
  }

  async pair(raw: Record<string, unknown>, disconnected: AbortSignal): Promise<string> {
    if (this.waiting.aborted || this.deadline <= Date.now() || !this.current()) unpaired();
    const name = deviceName(raw['name']), attempt = raw['code'];
    if (Object.keys(raw).length !== 2 || typeof attempt !== 'string' || !/^\d{8}$/.test(attempt)) invalid();
    if (!timingSafeEqual(Buffer.from(attempt), Buffer.from(this.code))) {
      if (--this.attempts <= 0) { this.revoke(); busy(); }
      unpaired();
    }
    // Consume it synchronously. Two simultaneous submissions cannot both ask.
    this.code = '';
    this.invitation.abort();
    this.deadline = Date.now() + confirmationMs;
    clearTimeout(this.timeout);
    this.timeout = setTimeout(() => this.revoke(), confirmationMs);
    const signal = AbortSignal.any([this.ended, disconnected]);
    try {
      signal.throwIfAborted();
      const cancelled = new Promise<false>(resolve => signal.addEventListener('abort', () => resolve(false), { once: true }));
      const allowed = await Promise.race([this.owner.confirm(name, signal), cancelled]);
      if (!allowed || signal.aborted || !this.current() || this.deadline <= Date.now()) unpaired();
      const key = randomBytes(32).toString('base64url');
      this.credential = Buffer.from(key);
      this.deadline = Math.min(this.certificateExpiry, Date.now() + deviceMs);
      clearTimeout(this.timeout);
      this.timeout = setTimeout(() => this.revoke(), this.deadline - Date.now());
      return cookie + '=' + key + '; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=' +
        Math.floor((this.deadline - Date.now()) / 1000);
    } finally {
      if (!this.credential) this.revoke();
    }
  }

  authenticate(header: string | undefined): void {
    const values = header?.split(';').map(part => part.trim()).filter(part => part.startsWith(cookie + '='));
    const key = values?.[0]?.slice(cookie.length + 1);
    if (!this.credential || !key || values?.length !== 1 || !/^[\w-]{43}$/.test(key) ||
        !timingSafeEqual(Buffer.from(key), this.credential)) unpaired();
    if (!this.current() || this.deadline <= Date.now()) { this.revoke(); unpaired(); }
  }

  async open(disconnected: AbortSignal) {
    if (!this.credential || !this.current()) unpaired();
    const now = Date.now();
    while (this.openings.length && this.openings[0]! <= now - 10_000) this.openings.shift();
    if (this.openings.length >= 8) busy();
    this.openings.push(now);
    this.closeDocument();
    this.client.attach(documentId);
    const scope = this.client.state(documentId).scope;
    if (!scope) throw unavailable();
    const { id } = scope;
    const stop = () => this.closeDocument(id);
    this.document = { id, deadline: now + documentMs, timer: setTimeout(stop, documentMs), controller: new AbortController() };
    disconnected.addEventListener('abort', stop, { once: true });
    try {
      disconnected.throwIfAborted();
      await this.sessions.resolve(documentId, id);
      this.check(id);
      // The private selection and any SSH or Connect identifiers stay in main.
      const environment = scope.environment.kind === 'local' ? scope.environment :
        { kind: 'remote' as const, hostId: this.machineId };
      const visible: BackendScope = { id, backendSha: scope.backendSha, environment };
      return { scope: visible, name: this.owner.name, machineId: this.machineId };
    } catch (error) {
      if (this.document?.id !== id) stale();
      stop();
      throw error;
    } finally { disconnected.removeEventListener('abort', stop); }
  }

  check(scope: string): AbortSignal {
    if (!this.document || this.document.id !== scope) stale();
    if (this.deadline <= Date.now() || !this.current()) { void this.revoke(); stale(); }
    if (this.document.deadline <= Date.now()) {
      this.closeDocument(scope);
      stale();
    }
    return this.document.controller.signal;
  }

  lease(scope: string, streaming: boolean): BackendLease {
    this.check(scope);
    const lease = this.client.lease(documentId, scope, streaming ? 'stream' : 'http');
    if (!lease.ok) busy();
    return lease.value;
  }

  session(scope: string) {
    this.check(scope);
    return this.sessions.resolve(documentId, scope);
  }

  taskFinished(scope: string, task: number): void {
    this.check(scope);
    this.owner.taskFinished(task);
  }

  closeDocument(scope?: string): void {
    if (!this.document || scope && this.document.id !== scope) return;
    clearTimeout(this.document.timer);
    const retired = this.document.controller;
    this.document = undefined;
    retired.abort();
    this.client.detach(documentId);
  }

  revoke(): Promise<void> {
    if (!this.ended.aborted) {
      clearTimeout(this.timeout);
      this.credential = undefined;
      this.code = '';
      this.invitation.abort();
      this.closeDocument();
      this.sessions.dispose();
      this.client.dispose();
      this.lifetime.abort();
    }
    return this.terminals.close();
  }
}
