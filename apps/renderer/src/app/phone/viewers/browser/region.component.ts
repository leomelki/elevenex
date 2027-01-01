import { DOCUMENT } from '@angular/common';
import {
  ChangeDetectionStrategy, Component, DestroyRef, ElementRef, afterNextRender, afterRenderEffect, inject, input, output,
  signal, viewChild,
} from '@angular/core';
import type { ChatSelection } from '../../../session-chat/session-chat.store';
import type { DraftContext } from '../../context/draft-context';
import { ButtonComponent, IconComponent } from '../../../ui';
import { ThreadChoiceComponent } from '../../context/thread-choice.component';
import type { PhoneTarget } from '../../host/phone-engine';
import type { Point } from '../screen/screen-input';

interface Region extends Point { width: number; height: number }
const clamp = (n: number, max: number) => Math.min(max, Math.max(0, n));

@Component({
  selector: 'ex-phone-region',
  imports: [ButtonComponent, IconComponent, ThreadChoiceComponent],
  host: { '(keydown.escape)': 'escape($event)' },
  templateUrl: './region.component.html',
  styleUrl: './region.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class RegionComponent {
  readonly picture = input.required<HTMLCanvasElement>();
  readonly target = input.required<PhoneTarget>();
  readonly cancelled = output<void>();
  readonly chosen = output<{ target: ChatSelection; context: DraftContext }>();
  protected readonly box = signal<Region | null>(null);
  protected readonly image = signal<DraftContext | null>(null);
  private readonly reader = new FileReader();
  protected readonly preparing = signal(false);
  protected readonly error = signal('');
  private readonly paper = viewChild.required<ElementRef<HTMLButtonElement>>('paper');
  private readonly heading = viewChild.required<ElementRef<HTMLElement>>('heading');
  private readonly life = inject(DestroyRef);
  private pointer?: { id: number; start: Point };
  private version = 0;

  constructor() {
    const view: (Window & { CloseWatcher?: new () => EventTarget & { destroy(): void } }) | null = inject(DOCUMENT).defaultView;
    afterNextRender(() => {
      const canvas = this.picture();
      canvas.style.width = '100%';
      canvas.style.display = 'block';
      this.paper().nativeElement.prepend(canvas);
      const watcher = view?.CloseWatcher && new view.CloseWatcher();
      watcher?.addEventListener('close', () => this.cancelled.emit());
      this.life.onDestroy(() => watcher?.destroy());
    });
    afterRenderEffect(() => {
      if (this.image()) this.heading().nativeElement.focus();
      else this.paper().nativeElement.focus();
    });
    this.life.onDestroy(() => this.reset());
  }

  protected escape(event: Event): void {
    event.preventDefault();
    event.stopPropagation();
    if (this.image()) this.reset();
    else this.cancelled.emit();
  }

  protected reset(): void {
    this.version++;
    this.reader.abort();
    this.image.set(null);
    this.preparing.set(false);
    this.error.set('');
    this.pointer = undefined;
  }

  private point(event: PointerEvent): Point {
    const bounds = this.paper().nativeElement.getBoundingClientRect();
    return { x: clamp((event.clientX - bounds.left) / bounds.width, 1),
      y: clamp((event.clientY - bounds.top) / bounds.height, 1) };
  }

  protected start(event: PointerEvent): void {
    if (!event.isPrimary || event.button !== 0 || this.preparing()) return;
    this.paper().nativeElement.setPointerCapture(event.pointerId);
    this.pointer = { id: event.pointerId, start: this.point(event) };
    this.box.set(null);
  }

  protected move(event: PointerEvent, end = false): void {
    if (!this.pointer || this.pointer.id !== event.pointerId) return;
    const { start } = this.pointer, point = this.point(event);
    const width = Math.abs(point.x - start.x), height = Math.abs(point.y - start.y);
    this.box.set(width > .015 && height > .015 ? {
      x: Math.min(start.x, point.x), y: Math.min(start.y, point.y), width, height,
    } : end ? { x: clamp(point.x - .2, .6), y: clamp(point.y - .1, .8), width: .4, height: .2 } : null);
    if (end) this.pointer = undefined;
  }

  protected interrupt(event: PointerEvent): void {
    if (this.pointer?.id === event.pointerId) { this.pointer = undefined; this.box.set(null); }
  }

  protected adjust(event: KeyboardEvent): void {
    if (this.pointer || this.preparing()) return;
    const dx = event.key === 'ArrowLeft' ? -.025 : event.key === 'ArrowRight' ? .025 : 0;
    const dy = event.key === 'ArrowUp' ? -.025 : event.key === 'ArrowDown' ? .025 : 0;
    if (!dx && !dy && event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    const box = this.box() ?? { x: .3, y: .4, width: .4, height: .2 };
    this.box.set(event.shiftKey ? { ...box,
      width: Math.min(1 - box.x, Math.max(.025, box.width + dx)), height: Math.min(1 - box.y, Math.max(.025, box.height + dy)),
    } : { ...box, x: clamp(box.x + dx, 1 - box.width), y: clamp(box.y + dy, 1 - box.height) });
  }

  protected preview(): void {
    const box = this.box(), source = this.picture();
    if (!box || this.pointer || this.preparing() || this.image()) return;
    const version = ++this.version;
    this.preparing.set(true);
    this.error.set('');
    const output = source.ownerDocument.createElement('canvas');
    const x = Math.ceil(box.x * source.width), y = Math.ceil(box.y * source.height);
    output.width = Math.max(0, Math.floor((box.x + box.width) * source.width) - x);
    output.height = Math.max(0, Math.floor((box.y + box.height) * source.height) - y);
    const finish = (blob: Blob | null) => {
      output.width = output.height = 0;
      if (version !== this.version || this.life.destroyed) return;
      if (!blob?.size || blob.type !== 'image/jpeg' || blob.size > 750_000) {
        this.preparing.set(false);
        this.error.set('Couldn’t prepare this image. Select a smaller area and try again.');
        return;
      }
      const file = new File([blob], 'Browser selection.jpg', { type: blob.type });
      this.reader.onloadend = () => {
        if (version !== this.version || this.life.destroyed) return;
        this.preparing.set(false);
        const preview = this.reader.result;
        if (typeof preview === 'string') this.image.set({ kind: 'browser-image', file, preview });
        else this.error.set('Couldn’t read this image. Try again.');
      };
      this.reader.readAsDataURL(file);
    };
    try {
      const context = output.getContext('2d', { alpha: false });
      if (!context || !output.width || !output.height) { finish(null); return; }
      // Integer pixels, without padding. Only this second canvas may leave the viewer.
      context.drawImage(source, -x, -y);
      output.toBlob(finish, 'image/jpeg', .75);
    } catch { finish(null); }
  }

  protected choose(target: ChatSelection): void {
    const image = this.image();
    if (image && !this.life.destroyed) this.chosen.emit({ target, context: image });
  }
}
