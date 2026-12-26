import { sign } from 'node:crypto';
import type { WebSocket } from 'ws';
import type { Identity } from './identity';

type Role = 'desktop' | 'server' | null;

/** One signed publication per watch and permission change. The incoming lease
 * belongs to that exact acknowledgement and never covers outgoing sessions. */
export class HostRegistration {
  private nonce?: string;
  private sequence = 0;
  private role?: Role;
  private controller?: AbortController;
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;

  constructor(private readonly socket: WebSocket, private readonly identity: Identity, private readonly account: string) {}

  get incoming(): AbortSignal | undefined { return this.controller?.signal; }

  challenge(nonce: string): void {
    if (this.closed || this.nonce || !/^[a-zA-Z0-9_-]{43}$/.test(nonce)) throw new Error('Invalid host challenge');
    this.nonce = nonce;
    if (this.role !== undefined) this.send(this.role);
  }

  set(role: Role): void {
    if (this.closed || this.role === role) return;
    this.controller?.abort();
    this.controller = undefined;
    this.role = role;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.socket.terminate(), 20000);
    if (this.nonce) this.send(role);
  }

  private send(host: Role): void {
    try {
      const sequence = ++this.sequence;
      const payload = JSON.stringify(['elevenex.connect.host.v1', this.account, this.identity.id, this.nonce, sequence, host]);
      const signature = sign('sha256', Buffer.from(payload), this.identity.key).toString('base64url');
      this.socket.send(JSON.stringify({ kind: 'hosting', host, sequence, cert: this.identity.cert, signature }));
    } catch {
      // A broken watch must never prevent persisting a local stop.
      this.dispose();
      this.socket.terminate();
    }
  }

  acknowledge(sequence: number): void {
    // A delayed enable acknowledgement must never undo a later stop.
    if (this.closed || sequence !== this.sequence || sequence < 1) return;
    clearTimeout(this.timer);
    if (this.role) this.controller ??= new AbortController();
  }

  dispose(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.controller?.abort();
    this.controller = undefined;
  }
}
