import type { TaskBrowserCommand, TaskBrowserStreamInput } from '@elevenex/shared';
import { invalidResponse } from '../../../backend/http/transport';
import { count, id, object, uuid } from '../../../backend/http/workspace-values';
import type { ScreenSize } from '../screen/screen-input';
import type { ViewerSession } from '../viewer-session';
import type { Interruption } from '../viewer-socket';
import { browserPicture, browserState, downloadReview, type BrowserState, type DownloadReview, type Jpeg, type Video } from './browser-wire';

export interface Layout extends ScreenSize {
  readonly visible: boolean;
  readonly interactive: boolean;
  readonly pixelRatio: number;
  readonly colorScheme: 'dark' | 'light';
}

export interface BrowserEvents {
  state(value: BrowserState): void;
  picture(frame: Video): void;
  ended(subscription: string): void;
  interrupted(reason: Interruption): void;
}

type Method = 'command' | 'layout' | 'input' | 'state' | 'frame' | 'cancel' | 'video' | 'chooser' |
  'inspectDownload' | 'saveDownload' | 'dismissDownload';
export interface ChooserTarget {
  readonly tabId: string;
  readonly generation: number;
  readonly requestId: string;
  readonly origin: string;
}
type UploadPart =
  | { kind: 'verify' }
  | { kind: 'upload-start'; files: readonly { name: string; size: number }[] }
  | { kind: 'upload-chunk'; index: number; offset: number; data: string }
  | { kind: 'upload-finish' };
interface Pending {
  readonly method: Method;
  complete(result: unknown, picture?: Jpeg): void;
  fail(): void;
}

function empty(value: unknown): void { if (value !== null) throw invalidResponse(); }

/** One WSS lease. Numbers increase across all methods, including one-way acknowledgements. */
export class BrowserLink {
  private serial = 0;
  private sequence = 0;
  private presented = false;
  private presenting?: Promise<BrowserState>;
  private readonly socket: WebSocket;
  private readonly life = new AbortController();
  private readonly deadline: ReturnType<typeof setTimeout>;
  private picker?: ReturnType<typeof setTimeout>;
  private releasedWhileHidden = false;
  private readonly pending = new Map<number, Pending>();

  constructor(private session: ViewerSession, private events: BrowserEvents) {
    const { signal } = this.life;
    this.socket = session.open({ kind: 'browser' }, signal);
    this.deadline = setTimeout(() => this.interrupt('timeout'), 15_000);
    this.socket.addEventListener('close', event => this.interrupt(event.code === 4001 ? 'taken' : 'lost'), { signal });
    this.socket.addEventListener('message', event => {
      if (!this.session.current() || !this.live() && !this.picker) return;
      clearTimeout(this.deadline);
      try {
        const data: unknown = event.data;
        if (!(typeof data === 'string' || data instanceof ArrayBuffer)) throw invalidResponse();
        this.receive(data);
      } catch { this.interrupt('invalid'); }
    }, { signal });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && !this.picker) this.interrupt('paused');
      if (!document.hidden && this.releasedWhileHidden) this.choosing(false);
    }, { signal });
    window.addEventListener('pagehide', () => this.interrupt('paused'), { signal });
  }

  // Review and the picker can each hide the WebView. The owning operation
  // releases this viewer exception, with one fixed deadline and no hidden writes.
  choosing(open: boolean, saving = false): void {
    // A replacement panel can retire the picker before the WebView returns.
    // Keep receiving invalidations within the original deadline, without sending.
    this.releasedWhileHidden = !open && !!this.picker && document.hidden && !this.life.signal.aborted;
    if (this.releasedWhileHidden) return;
    clearTimeout(this.picker);
    this.picker = undefined;
    if (open && this.live()) this.picker = setTimeout(() => this.interrupt('paused'), saving ? 180_000 : 60_000);
  }

  private live(): boolean {
    return !this.life.signal.aborted && this.session.current() && this.session.visible() && !document.hidden;
  }

  private send(message: object): boolean {
    if (!this.live()) return false;
    if (this.socket.bufferedAmount > 128 * 1024) { this.interrupt('busy'); return false; }
    try {
      if (this.socket.readyState !== WebSocket.OPEN) throw new Error();
      this.socket.send(JSON.stringify(message));
      return true;
    } catch { this.interrupt('lost'); return false; }
  }

  private interrupt(reason: Interruption): void {
    if (this.life.signal.aborted) return;
    this.close();
    this.events.interrupted(reason);
  }

  close(): void {
    clearTimeout(this.deadline);
    this.life.abort();
    this.choosing(false);
    this.retireRequests();
  }

  retireRequests(): void {
    for (const request of this.pending.values()) request.fail();
    this.pending.clear();
  }

  transfer(session: ViewerSession, events: BrowserEvents): boolean {
    if (this.life.signal.aborted || this.socket.readyState !== WebSocket.OPEN || !session.current() || !session.visible() ||
        session.hub.nav.route().screen !== 'browser' || session.hub !== this.session.hub ||
        session.target.taskId !== this.session.target.taskId || session.target.scopeId !== this.session.target.scopeId) return false;
    this.session = session;
    this.events = events;
    return true;
  }

  private receive(data: string | ArrayBuffer): void {
    if (typeof data !== 'string') {
      const frame = browserPicture(data);
      if ('video' in frame) { this.events.picture(frame); return; }
      const pending = this.pending.get(frame.id);
      if (pending?.method === 'frame') pending.complete(null, frame);
      return;
    }
    if (data.length > 512 * 1024) throw invalidResponse();
    const message = object(JSON.parse(data));
    if (message['event'] === 'state') {
      this.events.state(browserState(message['state'], this.session.target));
      return;
    }
    if (message['event'] === 'video-ended') {
      this.events.ended(uuid(message['subscription']));
      return;
    }
    const pending = this.pending.get(id(message['id']));
    if (!pending) return; // A cancelled read can already be on the wire.
    if (message['failed'] === true) pending.fail();
    else pending.complete(message['result']);
  }

  private call<T>(method: Method, body: unknown, decode: (result: unknown, frame?: Jpeg) => T,
    signal?: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (!this.live() || signal?.aborted || this.pending.size >= 24) {
        reject(new Error('Browser unavailable or busy.'));
        return;
      }
      const request = ++this.serial;
      // Rust uses this ID and up to 682 successors on the same socket for
      // serial 48 KiB reads. Only the admission receipt returns to this link.
      if (method === 'saveDownload') this.serial += Math.ceil(32 * 1024 / 48) - 1;
      const timer = setTimeout(() => this.interrupt('timeout'), method === 'frame' ? 40_000 : method === 'input' ? 6000 : 30_000);
      const cancel = () => {
        if (!this.pending.has(request)) return;
        this.pending.get(request)!.fail();
        // Only a pending frame is cancellable on this wire.
        void this.call('cancel', request, empty).catch(() => undefined);
      };
      const dispose = () => {
        clearTimeout(timer);
        this.pending.delete(request);
        signal?.removeEventListener('abort', cancel);
      };
      const fail = () => { dispose(); reject(new Error('The browser did not confirm the request.')); };
      this.pending.set(request, {
        method, fail,
        complete: (result, frame) => {
          dispose();
          try { resolve(decode(result, frame)); }
          catch (error) { reject(error); this.interrupt('invalid'); }
        },
      });
      signal?.addEventListener('abort', cancel, { once: true });
      if (!this.send({ id: request, method, body })) fail();
    });
  }

  private readonly update = (value: unknown) => {
    const state = browserState(value, this.session.target);
    this.events.state(state);
    return state;
  };

  read(): Promise<BrowserState> { return this.call('state', undefined, this.update); }

  inspectDownload(target: Omit<ChooserTarget, 'origin'>, name: string): Promise<DownloadReview> {
    return this.call('inspectDownload', target, value => downloadReview(value, name));
  }

  saveDownload(reviewId: string, operation: string): Promise<'preparing' | 'failed' | 'expired'> {
    return this.call('saveDownload', { reviewId, operation }, value => {
      const raw = object(value), status = raw['status'];
      if (Object.keys(raw).length !== 2 || raw['requestId'] !== operation ||
          status !== 'preparing' && status !== 'failed' && status !== 'expired') throw invalidResponse();
      return status;
    });
  }

  dismissDownload(reviewId: string): void {
    void this.call('dismissDownload', { reviewId }, empty).catch(() => undefined);
  }

  chooser(target: ChooserTarget, step: { part: { kind: 'check' } } | { token: string; part: UploadPart }): Promise<string> {
    return this.call('chooser', { ...target, ...step }, value => {
      const receipt = object(value), token = uuid(receipt['token']);
      if (Object.keys(receipt).length !== 2 || receipt['kind'] !== step.part.kind ||
          'token' in step && token !== step.token) throw invalidResponse();
      return token;
    });
  }

  command(command: TaskBrowserCommand): Promise<BrowserState> { return this.call('command', command, this.update); }

  async presentPanel(colorScheme: Layout['colorScheme']): Promise<void> {
    if (this.presented) return;
    this.presenting ??= this.layout({
      width: Math.min(2560, Math.max(100, window.innerWidth)), height: Math.min(1600, Math.max(100, window.innerHeight)),
      visible: true, interactive: true, pixelRatio: Math.max(1, Math.min(2, window.devicePixelRatio || 1)), colorScheme,
    }).finally(() => this.presenting = undefined);
    await this.presenting;
    if (!this.presented) throw new Error('The browser layout was superseded.');
  }

  async layout(box: Layout): Promise<BrowserState> {
    // A tabId here would create a detached presentation, which takes control on the host.
    this.presented = false;
    const sequence = ++this.sequence;
    const state = await this.call('layout', { ...box, sequence }, this.update);
    if (sequence === this.sequence) this.presented = box.visible && box.interactive;
    return state;
  }

  input(tabId: string, generation: number, input: TaskBrowserStreamInput): Promise<number> {
    return this.call('input', { tabId, generation, input }, result => {
      const receipt = object(result);
      count(receipt['revision']);
      return id(receipt['generation']);
    });
  }

  frame(tabId: string, after: number, signal: AbortSignal): Promise<Jpeg | null> {
    return this.call('frame', { tabId, after }, (result, frame) => {
      empty(result);
      if (frame && frame.sequence <= after) throw invalidResponse();
      return frame ?? null;
    }, signal);
  }

  startVideo(tabId: string, subscription: string): Promise<void> {
    return this.call('video', { tabId, subscription, action: 'start', sequence: 0, maxInFlight: 4 }, empty);
  }

  video(tabId: string, subscription: string, action: 'stop' | 'ack', sequence: number): void {
    this.send({ id: ++this.serial, method: 'video', body: { tabId, subscription, action, sequence, oneWay: true } });
  }
}
