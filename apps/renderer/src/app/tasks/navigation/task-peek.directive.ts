import { _IdGenerator } from '@angular/cdk/a11y';
import { Overlay, type ConnectedPosition, type OverlayRef } from '@angular/cdk/overlay';
import { ComponentPortal } from '@angular/cdk/portal';
import { DestroyRef, Directive, ElementRef, Injectable, ViewContainerRef, inject, input, output, signal, type ComponentRef, type OnChanges } from '@angular/core';
import { TaskPeekComponent } from './task-peek.component';
import type { TaskPeekProvider, TaskPeekSubject, TaskToolRequest } from './task-tools';

@Injectable({ providedIn: 'root' })
class OpenTaskPeek {
  close: (() => void) | null = null;
}

const adjacent: ConnectedPosition[] = [
  { originX: 'end', originY: 'top', overlayX: 'start', overlayY: 'top', offsetX: 6 },
  { originX: 'start', originY: 'top', overlayX: 'end', overlayY: 'top', offsetX: -6 },
  { originX: 'end', originY: 'bottom', overlayX: 'start', overlayY: 'bottom', offsetX: 6 },
  { originX: 'start', originY: 'bottom', overlayX: 'end', overlayY: 'bottom', offsetX: -6 },
];
const below: ConnectedPosition[] = [
  { originX: 'center', originY: 'bottom', overlayX: 'center', overlayY: 'top', offsetY: 4 },
  { originX: 'center', originY: 'top', overlayX: 'center', overlayY: 'bottom', offsetY: -4 },
];

/** One nonmodal, inspect-on-demand preview. A hover never takes keyboard focus. */
@Directive({
  selector: '[exTaskPeek]',
  exportAs: 'exTaskPeek',
  host: {
    '(mouseenter)': 'schedule()', '(mouseleave)': 'leave()', '(focus)': 'schedule()', '(blur)': 'leave()',
    '(keydown)': 'keydown($event)', '(click)': 'click()',
    '[attr.aria-haspopup]': 'peekOnClick() && exTaskPeek()?.taskId && peekProvider() ? "dialog" : null',
    '[attr.aria-keyshortcuts]': 'peekProvider() && exTaskPeek()?.taskId ? "Alt+ArrowDown" : null',
  },
})
export class TaskPeekDirective implements OnChanges {
  readonly exTaskPeek = input<TaskPeekSubject | null>(null);
  readonly peekProvider = input<TaskPeekProvider | null>(null);
  readonly peekBelow = input(false);
  readonly peekOnClick = input(false);
  readonly peekToolRequested = output<TaskToolRequest>();
  readonly opened = signal(false);
  readonly popupId = inject(_IdGenerator).getId('ex-task-peek-');
  private readonly anchor = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly container = inject(ViewContainerRef);
  private readonly overlay = inject(Overlay);
  private readonly active = inject(OpenTaskPeek);
  private pane?: OverlayRef;
  private content?: ComponentRef<TaskPeekComponent>;
  private read?: AbortController;
  private timer?: ReturnType<typeof setTimeout>;
  private refocusing = false;
  private taskId?: string;
  private provider?: TaskPeekProvider;
  private readonly dismiss = () => this.close(false);

  constructor() { inject(DestroyRef).onDestroy(this.dismiss); }

  ngOnChanges(): void {
    if (!this.content) return;
    if (this.exTaskPeek()?.taskId !== this.taskId || this.peekProvider() !== this.provider) this.dismiss();
    else this.content.setInput('subject', this.exTaskPeek());
  }
  protected schedule(): void {
    clearTimeout(this.timer);
    if (!this.refocusing && !this.opened() && this.peekProvider() && this.exTaskPeek()?.taskId) this.timer = setTimeout(() => this.show(false), 480);
  }
  protected leave(): void {
    clearTimeout(this.timer);
    if (this.opened()) this.timer = setTimeout(() => {
      if (!this.pane?.overlayElement.contains(this.anchor.ownerDocument.activeElement)) this.dismiss();
    }, 140);
  }
  protected click(): void {
    if (this.peekOnClick()) this.show(true);
    else this.dismiss();
  }
  protected keydown(event: KeyboardEvent): void {
    if (event.key === 'Escape' && this.opened()) {
      event.preventDefault();
      event.stopPropagation();
      this.dismiss();
    } else if (this.peekProvider() && this.exTaskPeek()?.taskId &&
      ((event.altKey && event.key === 'ArrowDown') || (this.opened() && event.key === 'Tab' && !event.shiftKey))) {
      event.preventDefault();
      event.stopPropagation();
      this.show(true);
    }
  }
  private show(focus: boolean): void {
    clearTimeout(this.timer);
    const provider = this.peekProvider(), subject = this.exTaskPeek();
    if (!provider || !subject?.taskId || !this.anchor.isConnected || this.anchor.closest('[inert], [hidden]')) return;
    if (this.content) { if (focus) this.content.instance.focus(); return; }
    this.active.close?.();
    this.active.close = this.dismiss;
    const pane = this.overlay.create({
      positionStrategy: this.overlay.position().flexibleConnectedTo(this.anchor)
        .withViewportMargin(8).withFlexibleDimensions(false).withPush(true).withPositions(this.peekBelow() ? below : [...adjacent, ...below]),
      scrollStrategy: this.overlay.scrollStrategies.close(),
    });
    const content = pane.attach(new ComponentPortal(TaskPeekComponent, this.container));
    this.pane = pane;
    this.content = content;
    this.taskId = subject.taskId;
    this.provider = provider;
    content.setInput('subject', subject);
    content.location.nativeElement.id = this.popupId;
    content.changeDetectorRef.detectChanges();
    this.opened.set(true);
    content.instance.entered.subscribe(() => clearTimeout(this.timer));
    content.instance.left.subscribe(() => this.leave());
    content.instance.dismissed.subscribe(restore => this.close(restore));
    content.instance.toolRequested.subscribe(request => {
      const restore = pane.overlayElement.contains(this.anchor.ownerDocument.activeElement);
      this.close(restore);
      this.peekToolRequested.emit(request);
    });
    pane.detachments().subscribe(this.dismiss);
    pane.outsidePointerEvents().subscribe(event => { if (!(event.target instanceof Node && this.anchor.contains(event.target))) this.dismiss(); });
    const read = new AbortController();
    this.read = read;
    void provider(subject.taskId, read.signal).catch(() => ({})).then(result => {
      if (!read.signal.aborted && this.content === content) {
        content.setInput('snapshot', result);
        content.changeDetectorRef.detectChanges();
        pane.updatePosition();
      }
    });
    if (focus) content.instance.focus();
  }
  private close(restore: boolean): void {
    clearTimeout(this.timer);
    this.read?.abort();
    this.read = undefined;
    const pane = this.pane;
    const hadFocus = pane?.overlayElement.contains(this.anchor.ownerDocument.activeElement);
    this.content = undefined;
    this.pane = undefined;
    if (this.active.close === this.dismiss) this.active.close = null;
    this.opened.set(false);
    pane?.dispose();
    if ((restore || hadFocus) && this.anchor.isConnected && !this.anchor.closest('[inert], [hidden]')) {
      this.refocusing = true;
      this.anchor.focus({ preventScroll: true });
      this.refocusing = false;
    }
  }
}
