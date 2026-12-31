import { TestBed } from '@angular/core/testing';
import { vi, expect } from 'vitest';
import { PhoneComponent } from '../../../src/app/phone/phone.component';
import { PhoneEngine, type PhoneTarget, type PhoneViewer } from '../../../src/app/phone/host/phone-engine';
import { PHONE_FETCH } from '../../../src/app/phone/host/phone-gateway';
import { PhoneFixture } from '../phone-fixture';

export const tabId = 'cddb6cf4-8e44-4d3e-80db-0bcc468ca47d';
export const runId = '78033618-cdaa-4a56-b028-4bebd21a9393';
export const run = { taskId: 11, id: runId, name: 'Checkout', command: ['demo', 'a b'], sessionId: 101, folder: null,
  createdAt: '2026-12-29T02:03:04.000Z', state: 'running', problem: null };
export const tab = {
  id: tabId, driver: 'you', url: 'http://localhost:3000/', title: 'Preview',
  generation: 1, displayEpoch: 1, loading: false, ready: true, canGoBack: true, canGoForward: false,
  agentSessionId: 101, waiting: false, error: null,
};
export const state = { taskId: 11, scopeId: 'preview-1', revision: 1, active: tabId, tabs: [tab], picking: false,
  privacy: 'content-withheld', ports: [3000] };

export function appPacket(sequence: number, scene: number): ArrayBuffer {
  const block = new ArrayBuffer(16), view = new DataView(block);
  view.setUint32(0, sequence);
  view.setUint32(4, scene);
  view.setUint16(8, 600);
  view.setUint16(10, 400);
  view.setUint8(12, 1);
  return block;
}

export function jpeg(sequence: number, request: number, epoch = 1): ArrayBuffer {
  const metadata = new TextEncoder().encode(JSON.stringify({ id: request, displayEpoch: epoch, width: 300, height: 200, sequence }));
  const block = new Uint8Array(4 + metadata.length + 12);
  new DataView(block.buffer).setUint32(0, metadata.length);
  block.set(metadata, 4);
  block.set([255, 216, 255, 192, 0, 8, 8, 0, 200, 1, 44, 1], 4 + metadata.length);
  return block.buffer;
}

export class TrialSocket extends EventTarget {
  readonly sent: Record<string, unknown>[] = [];
  readyState = WebSocket.OPEN as number;
  bufferedAmount = 0;
  constructor(readonly target: PhoneTarget, readonly view: PhoneViewer, signal: AbortSignal) {
    super();
    signal.addEventListener('abort', () => this.readyState = WebSocket.CLOSED, { once: true });
  }
  send(value: string): void {
    if (this.readyState !== WebSocket.OPEN) throw new Error('Socket closed.');
    this.sent.push(JSON.parse(value));
  }
  show(value: object): void {
    const data = value instanceof ArrayBuffer ? value : JSON.stringify(value);
    this.dispatchEvent(new MessageEvent('message', { data }));
  }
  close(code = 4001): void { this.dispatchEvent(new CloseEvent('close', { code })); }
}

type Supply = (url: URL, init: RequestInit) => Response | Promise<Response>;

/** Real document, navigation, scoped PhoneEngine and HTTP validation. Only the network and pixels are disposable. */
export function launch(path: string, supply: Supply) {
  history.replaceState(null, '', '/tools/11/' + path);
  const sockets: TrialSocket[] = [];
  const host = new PhoneFixture();
  const network = vi.fn<typeof fetch>((url, init) => {
    const request = new URL(String(url), location.origin);
    if (/\/(?:apps|artefacts|desktop-browser)(?:[/?]|$)/.test(request.pathname)) {
      return Promise.resolve(supply(request, init ?? {}));
    }
    return host.fetch(url, init);
  });
  vi.stubGlobal('matchMedia', (media: string) => Object.assign(new EventTarget(), {
    media, matches: media.includes('reduced-motion'), addListener: vi.fn(), removeListener: vi.fn(),
  }));
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(300);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(200);
  const viewer = vi.spyOn(PhoneEngine.prototype, 'viewer').mockImplementation((target, view, signal) => {
    const socket = new TrialSocket(target, view, signal);
    sockets.push(socket);
    // jsdom cannot provide an in-process WebSocket peer. The trial implements its event and send surface.
    return socket as unknown as WebSocket;
  });
  const drawImage = vi.fn();
  // No native canvas or GPU in jsdom. The Electron capture uses the real decoders.
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
  TestBed.configureTestingModule({ providers: [{ provide: PHONE_FETCH, useValue: network }] });
  const app = TestBed.createComponent(PhoneComponent);
  const root: HTMLElement = app.nativeElement;
  app.detectChanges();
  const settle = async () => { app.detectChanges(); await app.whenStable(); app.detectChanges(); };
  const wait = async (selector: string) => {
    await vi.waitFor(() => {
      app.detectChanges();
      expect(root.querySelector(selector)).toBeTruthy();
    }, { timeout: 5000 });
    return root.querySelector<HTMLElement>(selector)!;
  };
  return { app, host, network, viewer, sockets, drawImage, wait, settle, root };
}

export function cleanup(): void {
  TestBed.resetTestingModule();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  history.replaceState(null, '', '/');
}

export function touch(canvas: HTMLElement, type: string, x: number, y: number): void {
  canvas.setPointerCapture = vi.fn();
  vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 20, 300, 200));
  canvas.dispatchEvent(new PointerEvent(type, { pointerType: 'touch', clientX: x, clientY: y, isPrimary: true, bubbles: true }));
}
