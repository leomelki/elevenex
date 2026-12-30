import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { TaskAppSaid } from '@elevenex/shared';
import { ELEVENEX_BRIDGE } from '../backend/backend-client.service';
import { H264Decoder } from '../media/h264-decoder';
import { WindowVisibilityService } from '../shell/window-visibility.service';
import { AppStreamComponent } from './app-stream.component';

/** What the engine sends for a picture, with a payload nobody decodes here. */
function picture(number: number, scene = 1, width = 1280, height = 800): Uint8Array {
  const bytes = new Uint8Array(14), view = new DataView(bytes.buffer);
  view.setUint32(0, number); view.setUint32(4, scene); view.setUint16(8, width); view.setUint16(10, height); view.setUint8(12, 1);
  return bytes;
}

class Connection {
  readonly said: TaskAppSaid[] = [];
  closed = false;
  constructor(readonly receive: (shown: Uint8Array | string | null) => void) {}
  readonly send = (message: TaskAppSaid) => { this.said.push(message); };
  readonly close = () => { this.closed = true; };
}

describe('App stream', () => {
  const connections: Connection[] = [], hidden = signal(false), drawImage = vi.fn();
  beforeEach(() => {
    connections.length = 0; hidden.set(false); drawImage.mockClear();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
    HTMLCanvasElement.prototype.setPointerCapture = () => undefined;
    TestBed.configureTestingModule({ providers: [
      { provide: WindowVisibilityService, useValue: { hidden } },
      { provide: ELEVENEX_BRIDGE, useValue: { taskAppView: (_scope: string, _task: number, _run: string, receive: Connection['receive']) => {
        const connection = new Connection(receive);
        connections.push(connection);
        return connection;
      } } },
    ] });
  });
  afterEach(() => { TestBed.resetTestingModule(); vi.useRealTimers(); vi.restoreAllMocks(); });

  /** Decodes to the size it is told. */
  function decodes(size = { displayWidth: 1280, displayHeight: 800 }) {
    return vi.spyOn(H264Decoder.prototype, 'decode').mockImplementation(async () => ({ ...size, close: () => undefined }) as unknown as VideoFrame);
  }
  async function open() {
    const fixture = TestBed.createComponent(AppStreamComponent);
    for (const [key, value] of Object.entries({ scopeId: 'scope', taskId: 2, runId: 'app', name: 'Viewer' })) fixture.componentRef.setInput(key, value);
    const settle = async () => { fixture.detectChanges(); await fixture.whenStable(); fixture.detectChanges(); };
    await settle();
    return { fixture, settle, component: fixture.componentInstance, element: fixture.nativeElement as HTMLElement };
  }

  it('says what it has painted and shows what the engine says about the app', async () => {
    decodes();
    const { component, element, settle } = await open(), [connection] = connections;
    expect(element.querySelector('.message strong')?.textContent).toBe('Connecting to Viewer…');
    connection!.receive('{"sight":"waiting"}'); await settle();
    expect(element.textContent).toContain('No window yet');
    connection!.receive(picture(1)); connection!.receive('{"sight":"live"}'); await settle();
    expect(component.live()).toBe(true);
    expect(connection!.said).toEqual([{ seen: 1 }]);
    const canvas = element.querySelector('canvas')!;
    expect([canvas.width, canvas.height, canvas.hidden]).toEqual([1280, 800, false]);
    connection!.receive('{"sight":"locked"}'); await settle();
    expect(canvas.hidden).toBe(true);
    expect(element.textContent).toContain('The screen is locked');
  });

  it('passes on input for the windows that are shown, and lets go when it leaves', async () => {
    decodes();
    const { component, element, settle } = await open(), [connection] = connections;
    connection!.receive('{"sight":"live"}'); connection!.receive(picture(1, 7)); await settle();
    const canvas = element.querySelector('canvas')!, keyboard = element.querySelector('textarea')!;
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, width: 640, height: 400 } as DOMRect);
    const pointer = (type: string) => canvas.dispatchEvent(new PointerEvent(type, { clientX: 10, clientY: 20, isPrimary: true, bubbles: true }));
    pointer('pointermove');
    expect(connection!.said).toHaveLength(1);
    pointer('pointerdown'); pointer('pointerup');
    expect(connection!.said.slice(1)).toEqual([
      { scene: 7, input: { kind: 'down', x: 20, y: 40, button: 0 } }, { scene: 7, input: { kind: 'up', x: 20, y: 40, button: 0 } },
    ]);
    expect(component.controlling()).toBe(true);
    keyboard.dispatchEvent(new KeyboardEvent('keydown', { key: 'Control', code: 'ControlLeft' }));
    keyboard.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertText', data: 'é', cancelable: true }));
    // A key that went down before it had the keyboard does not come up here.
    keyboard.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter' }));
    expect(connection!.said.slice(3)).toEqual([
      { scene: 7, input: { kind: 'key', code: 'ControlLeft', down: true } }, { scene: 7, input: { kind: 'text', text: 'é' } },
    ]);
    connection!.receive('{"refused":"foreground"}'); await settle();
    expect(element.querySelector('.hint.error')?.textContent).toContain('The app needs focus.');
    expect(component.controlling()).toBe(false);
    expect(connection!.said.at(-1)).toEqual({ release: true });
  });

  it('closes while the window cannot be seen and drops what comes late', async () => {
    const decode = decodes();
    const { settle } = await open(), [connection] = connections;
    hidden.set(true); await settle();
    expect(connection!.closed).toBe(true);
    connection!.receive(picture(1));
    expect(decode).not.toHaveBeenCalled();
    hidden.set(false); await settle();
    expect(connections).toHaveLength(2);
  });

  it('connects again a few times by itself and then only when asked', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { component, element, settle } = await open();
    for (let count = 1; count <= 3; count++) {
      connections.at(-1)!.receive(null);
      expect(component.sight()).toBe('starting');
      await vi.advanceTimersByTimeAsync(3000);
      expect(connections).toHaveLength(count + 1);
    }
    connections.at(-1)!.receive(null); await settle();
    await vi.advanceTimersByTimeAsync(10_000);
    expect([connections.length, component.sight()]).toEqual([4, 'lost']);
    element.querySelector<HTMLButtonElement>('.message button')!.click();
    expect(connections).toHaveLength(5);
  });

  it('does not show a picture of another size than it was announced', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    decodes({ displayWidth: 640, displayHeight: 400 });
    const { settle } = await open(), [connection] = connections;
    connection!.receive('{"sight":"live"}'); connection!.receive(picture(1)); await settle();
    expect(drawImage).not.toHaveBeenCalled();
    expect(connection!.closed).toBe(true);
    connections.at(-1)!.receive('nonsense');
    expect(connections.at(-1)!.closed).toBe(true);
  });
});
