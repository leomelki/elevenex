import type { TaskBrowserCommand, TaskBrowserStreamInput } from '@elevenex/shared';
import { invalidResponse } from '../../../backend/http/transport';
import { count, id, object, uuid } from '../../../backend/http/workspace-values';
import type { ScreenSize } from '../screen/screen-input';
import type { ViewerSession } from '../viewer-session';
import { ViewerSocket, type Interruption } from '../viewer-socket';
import { browserPicture, browserState, type BrowserState, type Jpeg, type Video } from './browser-wire';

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

type Method = 'command' | 'layout' | 'input' | 'state' | 'frame' | 'cancel' | 'video';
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
  private readonly socket: ViewerSocket;
  private readonly pending = new Map<number, Pending>();

  constructor(private session: ViewerSession, private events: BrowserEvents) {
    this.socket = new ViewerSocket(session, { kind: 'browser' }, data => this.receive(data), reason => this.interrupt(reason));
  }

  private interrupt(reason: Interruption): void {
    this.close();
    this.events.interrupted(reason);
  }

  close(): void {
    this.socket.close();
    this.retireRequests();
  }

  retireRequests(): void {
    for (const request of this.pending.values()) request.fail();
    this.pending.clear();
  }

  transfer(session: ViewerSession, events: BrowserEvents): boolean {
    if (!this.socket.transfer(session)) return false;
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
      if (!this.socket.live() || signal?.aborted || this.pending.size >= 24) {
        reject(new Error('Browser unavailable or busy.'));
        return;
      }
      const request = ++this.serial;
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
      if (!this.socket.send({ id: request, method, body })) fail();
    });
  }

  private readonly update = (value: unknown) => {
    const state = browserState(value, this.session.target);
    this.events.state(state);
    return state;
  };

  read(): Promise<BrowserState> { return this.call('state', undefined, this.update); }

  command(command: TaskBrowserCommand): Promise<BrowserState> { return this.call('command', command, this.update); }

  layout(box: Layout): Promise<BrowserState> {
    // A tabId here would create a detached presentation, which takes control on the host.
    return this.call('layout', { ...box, sequence: ++this.sequence }, this.update);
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
    this.socket.send({ id: ++this.serial, method: 'video', body: { tabId, subscription, action, sequence, oneWay: true } });
  }
}
