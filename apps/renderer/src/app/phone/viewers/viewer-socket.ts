import type { PhoneViewer } from '../host/phone-engine';
import type { ViewerSession } from './viewer-session';

type Screen = Exclude<PhoneViewer, { kind: 'terminal' }>;
export type Interruption = 'taken' | 'paused' | 'lost' | 'busy' | 'invalid' | 'timeout';

/** A short-lived interactive channel. There is deliberately no reconnect or send queue. */
export class ViewerSocket {
  private readonly life = new AbortController();
  private readonly socket: WebSocket;
  private readonly deadline: ReturnType<typeof setTimeout>;
  private readonly stop: (reason: Interruption) => void;

  constructor(private session: ViewerSession, private readonly view: Screen, receive: (data: string | ArrayBuffer) => void,
    ended: (reason: Interruption) => void) {
    const { signal } = this.life;
    this.stop = reason => {
      if (signal.aborted) return;
      this.close();
      ended(reason);
    };
    this.socket = session.open(view, signal);
    this.deadline = setTimeout(() => this.stop('timeout'), 15_000);
    this.socket.addEventListener('close', event => this.stop(event.code === 4001 ? 'taken' : 'lost'), { signal });
    this.socket.addEventListener('message', event => {
      if (!this.live()) return;
      clearTimeout(this.deadline);
      try {
        const data: unknown = event.data;
        if (!(typeof data === 'string' || data instanceof ArrayBuffer)) throw new Error();
        receive(data);
      } catch { this.stop('invalid'); }
    }, { signal });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) this.stop('paused');
    }, { signal });
    window.addEventListener('pagehide', () => this.stop('paused'), { signal });
  }

  live(): boolean {
    return !this.life.signal.aborted && this.session.current() && this.session.visible();
  }

  /** Moving between tabs in the same browser must not displace a second host viewer. */
  transfer(session: ViewerSession): boolean {
    if (this.view.kind !== 'browser' || session.hub.nav.route().screen !== 'browser' || this.life.signal.aborted ||
        this.socket.readyState !== WebSocket.OPEN || !session.current() || !session.visible() ||
        session.hub !== this.session.hub || session.target.taskId !== this.session.target.taskId ||
        session.target.scopeId !== this.session.target.scopeId) return false;
    this.session = session;
    return true;
  }

  send(message: object): boolean {
    if (!this.live()) return false;
    if (this.socket.bufferedAmount > 128 * 1024) { this.stop('busy'); return false; }
    try {
      if (this.socket.readyState !== WebSocket.OPEN) throw new Error();
      this.socket.send(JSON.stringify(message));
      return true;
    } catch { this.stop('lost'); return false; }
  }

  close(): void {
    clearTimeout(this.deadline);
    this.life.abort();
  }
}
