import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, afterRenderEffect, computed, inject, input, signal, untracked, viewChild } from '@angular/core';
import { TASK_APP_PICTURE_LIMITS, taskAppShown, type TaskAppInput, type TaskAppPicture, type TaskAppRefusal, type TaskAppSight, type TaskAppView } from '@elevenex/shared';
import { ELEVENEX_BRIDGE } from '../backend/backend-client.service';
import { H264Decoder } from '../media/h264-decoder';
import { WindowVisibilityService } from '../shell/window-visibility.service';
import { ButtonComponent, KbdComponent, KeysPipe } from '../ui';
import { AppInputs, appKey, appPoint, appText } from './app-input';
import { refusalNotice, sightMessage, type AppPlace } from './app-recovery';

/** Of a connection that broke while the app may still run. */
const RETRIES = [250, 1000, 3000] as const;
const LONGEST_PASTE = 16_384;

/** Shows one app and passes on what is done in it, for as long as it is mounted and can be seen. */
@Component({
  selector: 'ex-app-stream', imports: [ButtonComponent, KbdComponent, KeysPipe],
  templateUrl: './app-stream.component.html', styleUrl: './app-stream.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AppStreamComponent {
  readonly scopeId = input.required<string>();
  readonly taskId = input.required<number>();
  readonly runId = input.required<string>();
  readonly name = input.required<string>();
  /** Names the machine in guidance. */
  readonly machine = input('');
  readonly remote = input(false);
  readonly actual = input(false);
  private readonly bridge = inject(ELEVENEX_BRIDGE);
  private readonly visibility = inject(WindowVisibilityService);
  private readonly canvas = viewChild.required<ElementRef<HTMLCanvasElement>>('canvas');
  private readonly keyboard = viewChild.required<ElementRef<HTMLTextAreaElement>>('keyboard');
  private readonly viewport = viewChild.required<ElementRef<HTMLElement>>('viewport');

  /** What the engine sees of the app, or that we do not hear from it (`lost`) or cannot show it (`broken`). */
  readonly sight = signal<TaskAppSight | 'lost' | 'broken'>('starting');
  private readonly detail = signal<string | null>(null);
  private readonly painted = signal(false);
  readonly live = computed(() => this.sight() === 'live' && this.painted());
  private readonly place = computed<AppPlace>(() => ({ machine: this.machine(), remote: this.remote() }));
  readonly message = computed(() => {
    const sight = this.sight();
    return this.live() ? null : sightMessage(sight === 'live' ? 'starting' : sight, this.detail(), this.name(), this.place());
  });
  private readonly refused = signal<TaskAppRefusal | 'too-long' | null>(null);
  readonly notice = computed(() => {
    const why = this.refused();
    return this.live() && why ? refusalNotice(why, this.place()) : null;
  });
  readonly controlling = signal(false);

  private view?: TaskAppView;
  /** The picture that is shown: its size and which windows it is of. */
  private shown = { width: 0, height: 0, scene: 0 };
  private newest = 0;
  private retry?: ReturnType<typeof setTimeout>;
  private retries = 0;
  private composing = false;
  private composed?: string;
  private pointerDown = false;
  private readonly pressed = new Set<string>();
  private readonly inputs = new AppInputs(input => this.view?.send({ scene: this.shown.scene, input }));
  // Hardware decoders may keep back the last picture until another one comes,
  // and an app that stands still sends no other one.
  private readonly decoder = new H264Decoder(TASK_APP_PICTURE_LIMITS, 'prefer-software');

  constructor() {
    afterRenderEffect(() => {
      const hidden = this.visibility.hidden();
      untracked(() => { if (hidden) this.close(); else if (!this.view) this.start(); });
    });
    const blur = () => this.release();
    window.addEventListener('blur', blur);
    inject(DestroyRef).onDestroy(() => {
      window.removeEventListener('blur', blur);
      this.close();
      this.decoder.destroy();
    });
  }

  start(): void {
    this.retries = 0;
    this.connect();
  }

  private connect(): void {
    this.close();
    this.sight.set('starting');
    this.detail.set(null);
    this.refused.set(null);
    this.newest = 0;
    const view: TaskAppView = this.bridge.taskAppView(this.scopeId(), this.taskId(), this.runId(), shown => {
      if (this.view === view) this.receive(view, shown);
    });
    this.view = view;
  }

  private close(): void {
    clearTimeout(this.retry);
    this.release();
    const view = this.view;
    this.view = undefined;
    view?.close();
    this.decoder.reset();
    this.painted.set(false);
  }

  private receive(view: TaskAppView, value: Uint8Array | string | null): void {
    if (value === null) return this.lose('lost');
    try {
      const shown = taskAppShown(value);
      if (shown.type === 'picture') void this.paint(view, shown.picture);
      else if (shown.type === 'refused') {
        this.refused.set(shown.why);
        // Nothing stays pressed in a window that did not take the start of it.
        if (shown.why !== 'unavailable') this.release(true);
      } else {
        this.sight.set(shown.sight);
        this.detail.set(shown.detail);
        if (shown.sight !== 'live') { this.painted.set(false); this.release(true); }
      }
    } catch { this.lose('broken'); }
  }

  private async paint(view: TaskAppView, picture: TaskAppPicture): Promise<void> {
    let frame: VideoFrame | undefined;
    try {
      frame = await this.decoder.decode({ codec: 'avc1.42E02A', data: picture.data, key: picture.key, timestamp: picture.number, epoch: this.runId() });
      if (this.view !== view || picture.number < this.newest) return;
      this.newest = picture.number;
      const canvas = this.canvas().nativeElement, context = canvas.getContext('2d', { alpha: false });
      if (!context || frame.displayWidth !== picture.width || frame.displayHeight !== picture.height) throw new Error('Unexpected picture');
      const { width, height, scene } = picture;
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
        // One pixel of the app is one of the screen, however sharp it is.
        canvas.style.setProperty('--app-display-width', `${width / devicePixelRatio}px`);
        canvas.style.setProperty('--app-display-ratio', String(width / height));
      }
      context.drawImage(frame, 0, 0);
      this.shown = { width, height, scene };
      this.painted.set(true);
      this.retries = 0;
      view.send({ seen: picture.number });
    } catch { if (this.view === view) this.lose('broken'); }
    finally { frame?.close(); }
  }

  /** The app may still run. Whether it does is for the list of apps to say, which unmounts this when it has ended. */
  private lose(why: 'lost' | 'broken'): void {
    const ended = this.sight() === 'ended' || this.sight() === 'failed';
    this.close();
    if (ended) return;
    const delay = RETRIES[this.retries++];
    if (delay === undefined) { this.sight.set(why); return; }
    this.sight.set('starting');
    this.retry = setTimeout(() => this.connect(), delay);
  }

  focus(): void {
    if (!this.live()) return;
    this.refused.set(null);
    this.keyboard().nativeElement.focus({ preventScroll: true });
    this.controlling.set(true);
  }

  release(restore = false): void {
    this.inputs.cancel();
    this.composing = this.pointerDown = false;
    this.composed = undefined;
    this.pressed.clear();
    if (!untracked(this.controlling)) return;
    this.controlling.set(false);
    this.view?.send({ release: true });
    if (restore && document.activeElement === this.keyboard().nativeElement) this.viewport().nativeElement.focus({ preventScroll: true });
  }

  /** The surface can be reached with the keyboard, but takes it only when asked to. */
  viewportKey(event: KeyboardEvent): void {
    if (event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ')) return;
    event.preventDefault();
    this.focus();
  }

  pointer(event: PointerEvent, kind: 'move' | 'down' | 'up'): void {
    if (!this.live() || !event.isPrimary || event.button > 2) return;
    const canvas = this.canvas().nativeElement, point = appPoint(event, canvas, this.shown.width, this.shown.height);
    if (!point) return;
    if (kind === 'down') {
      this.focus();
      this.pointerDown = true;
      canvas.setPointerCapture(event.pointerId);
    }
    if (!this.controlling()) return;
    event.preventDefault();
    if (kind === 'up' && !event.buttons) this.pointerDown = false;
    this.inputs.push(kind === 'move' ? { kind, ...point } : { kind, ...point, button: event.button as 0 | 1 | 2 });
  }
  pointerLost(): void { if (this.pointerDown) this.release(true); }

  wheel(event: WheelEvent): void {
    if (!this.controlling()) return;
    const point = appPoint(event, this.canvas().nativeElement, this.shown.width, this.shown.height);
    if (!point) return;
    event.preventDefault();
    const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? this.shown.height : 1;
    const delta = (value: number) => Math.max(-4096, Math.min(4096, Math.round(value * scale)));
    this.inputs.push({ kind: 'wheel', ...point, deltaX: delta(event.deltaX), deltaY: delta(event.deltaY) });
  }

  key(event: KeyboardEvent, down: boolean): void {
    if (!this.controlling()) return;
    event.stopPropagation();
    if (event.shiftKey && event.key === 'Escape') {
      event.preventDefault();
      if (down) this.release(true);
      return;
    }
    if (event.isComposing || this.composing || event.key === 'Process' || event.key === 'Dead') return;
    // A key that was pressed as one is let go as one, whatever was held meanwhile.
    if (!down && !this.pressed.delete(event.code)) return;
    const input = appKey(event, down);
    if (!input) return;
    event.preventDefault();
    if (down) this.pressed.add(event.code);
    this.inputs.push(input);
  }

  compositionStart(): void { this.composing = true; }
  compositionEnd(event: CompositionEvent): void {
    this.composing = false;
    this.keyboard().nativeElement.value = '';
    if (!event.data) return;
    this.type(event.data);
    // Some input methods report the same text once more as ordinary input.
    this.composed = event.data;
    setTimeout(() => { this.composed = undefined; });
  }
  beforeInput(event: Event): void {
    const input = event as InputEvent;
    if (!this.controlling() || this.composing || input.isComposing) return;
    input.preventDefault();
    if (input.inputType === 'insertFromPaste') this.type(input.dataTransfer?.getData('text/plain') ?? input.data ?? '');
    else if (input.inputType === 'insertText' && input.data !== this.composed) this.type(input.data ?? '');
  }
  private type(text: string): void {
    if (!this.controlling()) return;
    if (text.length > LONGEST_PASTE) { this.refused.set('too-long'); return; }
    appText(text).forEach((input: TaskAppInput) => this.inputs.push(input));
  }
}
