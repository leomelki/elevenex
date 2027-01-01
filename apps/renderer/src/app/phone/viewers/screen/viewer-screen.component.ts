import {
  ChangeDetectionStrategy, Component, DestroyRef, ElementRef, afterNextRender, computed, effect, inject, input, output,
  model, signal, untracked, viewChild,
} from '@angular/core';
import { IconComponent } from '../../../ui';
import {
  modifiers, mouse, pixel, softKeys,
  type DisplayedScene, type Point, type ScreenEvent, type ScreenInput, type ScreenSize,
} from './screen-input';

interface Gesture {
  readonly scene: DisplayedScene;
  readonly id: number;
  readonly button: number;
  readonly modifiers: number;
  readonly down: Point;
  readonly drag: boolean;
  last: Point;
  scrolling: boolean;
}

@Component({
  selector: 'ex-phone-viewer-screen',
  imports: [IconComponent],
  templateUrl: './viewer-screen.component.html',
  styleUrl: './viewer-screen.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ViewerScreenComponent {
  readonly label = input.required<string>();
  readonly scene = input.required<DisplayedScene | null>();
  readonly interactive = input(false);
  readonly controls = input(false);
  readonly zoom = input(1);
  readonly draft = model('');
  readonly range = model<readonly [number, number]>();
  readonly typing = input(false);
  readonly resized = output<ScreenSize>();
  readonly sent = output<ScreenInput>();
  private readonly viewport = viewChild.required<ElementRef<HTMLElement>>('viewport');
  private readonly canvas = viewChild.required<ElementRef<HTMLCanvasElement>>('canvas');
  private readonly field = viewChild.required<ElementRef<HTMLTextAreaElement>>('field');
  private readonly keyboardButton = viewChild.required<ElementRef<HTMLButtonElement>>('keyboardButton');
  private readonly size = signal<ScreenSize>({ width: 0, height: 0 });
  protected readonly shown = computed(() => {
    const scene = this.scene(), box = this.size();
    if (!scene) return box;
    const scale = Math.min(box.width / scene.width, box.height / scene.height) * this.zoom();
    return { width: scene.width * scale, height: scene.height * scale };
  });
  protected readonly dragging = signal(false);
  protected readonly keyboard = signal(false);
  protected readonly softKeys = softKeys;
  protected readonly warning = signal('');
  private gesture?: Gesture;
  private movement = 0;
  private pending?: { scene: DisplayedScene; event: ScreenEvent };
  private readonly held = new Set<string>();

  constructor() {
    const owner = inject(DestroyRef);
    afterNextRender(() => {
      const area = this.viewport().nativeElement;
      const resize = () => {
        const width = area.clientWidth, height = area.clientHeight;
        if (!width || !height || width === this.size().width && height === this.size().height) return;
        this.release();
        this.size.set({ width, height });
        this.resized.emit({ width, height });
      };
      const observer = new ResizeObserver(resize);
      observer.observe(area);
      resize();
      owner.onDestroy(() => observer.disconnect());
    });
    effect(() => {
      const active = this.interactive(), scene = this.scene(), controls = this.controls();
      untracked(() => {
        if (!active || this.gesture && this.gesture.scene.key !== scene?.key) this.release();
        if (!controls) { this.keyboard.set(false); this.dragging.set(false); }
      });
    });
    effect(() => {
      this.zoom();
      untracked(() => this.release());
    });
    const blur = () => this.release();
    window.addEventListener('blur', blur);
    owner.onDestroy(() => {
      window.removeEventListener('blur', blur);
      this.clear();
    });
  }

  paint(frame: ImageBitmap | VideoFrame): void {
    const canvas = this.canvas().nativeElement;
    const width = 'displayWidth' in frame ? frame.displayWidth : frame.width;
    const height = 'displayHeight' in frame ? frame.displayHeight : frame.height;
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) throw new Error('Can’t display this picture.');
    context.drawImage(frame, 0, 0);
  }

  clear(): void {
    this.cancelMotion();
    this.held.clear();
    const canvas = this.canvas().nativeElement;
    canvas.width = canvas.height = 0;
  }

  /** Freeze only the pixels the person chose to work with. Never capture the surrounding UI. */
  freeze(scene: DisplayedScene): HTMLCanvasElement | null {
    const source = this.canvas().nativeElement;
    if (scene !== this.scene() || !this.interactive() || !source.width || !source.height || this.gesture) return null;
    const copy = source.ownerDocument.createElement('canvas');
    const scale = Math.min(1, 1600 / Math.max(source.width, source.height));
    copy.width = Math.round(source.width * scale);
    copy.height = Math.round(source.height * scale);
    const context = copy.getContext('2d', { alpha: false });
    if (!context) return null;
    context.drawImage(source, 0, 0, copy.width, copy.height);
    return copy;
  }

  private send(scene: DisplayedScene, ...events: ScreenEvent[]): void {
    if (this.interactive() && this.scene()?.key === scene.key) this.sent.emit({ scene, events });
  }

  private cancelMotion(): void {
    this.gesture = undefined;
    cancelAnimationFrame(this.movement);
    this.movement = 0;
    this.pending = undefined;
  }

  protected release(): void {
    const scene = this.scene(), pressed = this.gesture?.drag || this.held.size;
    this.cancelMotion();
    this.held.clear();
    if (scene && pressed) this.send(scene, { kind: 'release' });
  }

  protected cancelPointer(event: PointerEvent): void {
    if (this.gesture?.id === event.pointerId) this.release();
  }

  protected start(event: PointerEvent): void {
    const scene = this.scene();
    if (!event.isPrimary) { this.release(); return; }
    if (!scene || !this.interactive() || event.button < 0 || event.button > 2) return;
    const canvas = this.canvas().nativeElement;
    const down = { x: event.clientX, y: event.clientY };
    const drag = this.dragging() || event.pointerType !== 'touch';
    if (drag || this.zoom() === 1) event.preventDefault();
    canvas.focus({ preventScroll: true });
    canvas.setPointerCapture(event.pointerId);
    this.gesture = { scene, down, last: down, id: event.pointerId, button: event.button, modifiers: modifiers(event), drag, scrolling: false };
    if (drag) this.send(scene, mouse(pixel(down, canvas.getBoundingClientRect(), scene), 'down', event.button, modifiers(event)));
  }

  protected move(event: PointerEvent): void {
    const gesture = this.gesture;
    if (!gesture || event.pointerId !== gesture.id) return;
    const { scene, down, last, button } = gesture;
    const bounds = this.canvas().nativeElement.getBoundingClientRect();
    const here = { x: event.clientX, y: event.clientY };
    if (gesture.drag) this.queue(scene, mouse(pixel(here, bounds, scene), 'move', button, gesture.modifiers));
    else {
      if (!gesture.scrolling && Math.hypot(down.x - here.x, down.y - here.y) < 6) return;
      gesture.scrolling = true;
      if (this.zoom() > 1) return; // Local pan. Scroll buttons still address the remote window.
      this.scroll(scene, pixel(down, bounds, scene), (last.x - here.x) * scene.width / bounds.width,
        (last.y - here.y) * scene.height / bounds.height);
    }
    gesture.last = here;
  }

  protected end(event: PointerEvent): void {
    const gesture = this.gesture;
    if (!gesture || event.pointerId !== gesture.id) return;
    const { scene, down, drag, button } = gesture;
    const point = pixel({ x: event.clientX, y: event.clientY }, this.canvas().nativeElement.getBoundingClientRect(), scene);
    this.flush();
    this.gesture = undefined;
    const up = mouse(point, 'up', button, gesture.modifiers);
    if (drag) this.send(scene, up);
    else if (!gesture.scrolling && Math.hypot(down.x - event.clientX, down.y - event.clientY) < 6) {
      this.send(scene, mouse(point, 'down', button, gesture.modifiers), up);
    }
  }

  protected wheel(event: WheelEvent): void {
    const scene = this.scene();
    if (!scene || !this.interactive() || event.ctrlKey || this.zoom() > 1) return;
    event.preventDefault();
    const point = pixel({ x: event.clientX, y: event.clientY }, this.canvas().nativeElement.getBoundingClientRect(), scene);
    const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? scene.height : 1;
    this.scroll(scene, point, event.deltaX * scale, event.deltaY * scale);
  }

  protected page(direction: number): void {
    const scene = this.scene();
    if (scene) this.scroll(scene, { x: Math.floor(scene.width / 2), y: Math.floor(scene.height / 2) }, 0, direction * scene.height * .8);
  }

  private scroll(scene: DisplayedScene, point: Point, x: number, y: number): void {
    const prior = this.pending?.scene.key === scene.key && this.pending.event.kind === 'wheel' ? this.pending.event : null;
    const delta = (n: number) => Math.min(4096, Math.max(-4096, Math.round(n)));
    this.queue(scene, { kind: 'wheel', ...point, modifiers: 0, deltaX: delta(x + (prior?.deltaX ?? 0)), deltaY: delta(y + (prior?.deltaY ?? 0)) });
  }

  private queue(scene: DisplayedScene, event: ScreenEvent): void {
    this.pending = { scene, event };
    this.movement ||= requestAnimationFrame(() => this.flush());
  }

  private flush(): void {
    cancelAnimationFrame(this.movement);
    this.movement = 0;
    const pending = this.pending;
    this.pending = undefined;
    if (pending) this.send(pending.scene, pending.event);
  }

  protected key(event: KeyboardEvent, down: boolean): void {
    const scene = this.scene();
    // Keep Tab and Escape for navigating the phone. The key strip sends both explicitly.
    if (!scene || !this.interactive() || event.isComposing || event.key === 'Tab' || event.key === 'Escape' ||
        event.key === 'Dead' || event.key.length > 80 || !/^[a-zA-Z0-9]{1,32}$/.test(event.code)) return;
    event.preventDefault();
    this.flush();
    if (down && event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      this.send(scene, { kind: 'text', text: event.key });
      return;
    }
    if (down) this.held.add(event.code);
    else if (!this.held.delete(event.code)) return;
    this.send(scene, { kind: 'key', code: event.code, key: event.key, keyCode: Math.min(255, event.keyCode),
      type: down ? 'down' : 'up', modifiers: modifiers(event) });
  }

  protected press(key: string, keyCode: number): void {
    const scene = this.scene();
    if (!scene) return;
    const stroke = { kind: 'key' as const, key, keyCode, code: key, modifiers: 0 };
    this.send(scene, { ...stroke, type: 'down' }, { ...stroke, type: 'up' });
  }

  protected toggleKeyboard(): void {
    const open = !this.keyboard();
    this.keyboard.set(open);
    const field = this.field().nativeElement;
    // Focus synchronously inside the tap, as required by mobile software keyboards.
    field.parentElement!.hidden = !open;
    if (open) {
      const saved = this.range();
      field.focus();
      field.setSelectionRange(saved?.[0] ?? this.draft().length, saved?.[1] ?? this.draft().length);
    }
    else this.keyboardButton().nativeElement.focus();
  }

  protected rememberCursor(field: HTMLTextAreaElement): void {
    if (!this.keyboard() || !this.draft() || this.draft() !== field.value) return;
    const before = this.range();
    if (before?.[0] !== field.selectionStart || before?.[1] !== field.selectionEnd) {
      this.range.set([field.selectionStart, field.selectionEnd]);
    }
  }

  protected type(event?: Event): void {
    if (event instanceof KeyboardEvent && event.isComposing) return;
    const scene = this.scene(), text = this.draft();
    if (!scene || !this.interactive() || this.typing() || !text) return;
    if (text.length > 4096 || text.includes('\0') || text.split('\n').length > 32) {
      this.warning.set('Send up to 32 lines and 4096 characters at once, without null characters.');
      return;
    }
    const draft = { kind: 'text' as const, text };
    this.sent.emit({ scene, events: [draft], draft });
    this.field().nativeElement.focus();
  }

  accepted(text: string): void {
    if (text !== this.draft()) return;
    this.draft.set('');
    this.range.set(undefined);
    this.warning.set('');
  }
}
