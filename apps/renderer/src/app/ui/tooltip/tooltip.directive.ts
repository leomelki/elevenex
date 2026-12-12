import { AriaDescriber } from "@angular/cdk/a11y";
import { DOCUMENT } from "@angular/common";
import { Overlay, OverlayRef } from "@angular/cdk/overlay";
import { ComponentPortal } from "@angular/cdk/portal";
import {
  DestroyRef,
  Directive,
  ElementRef,
  Injectable,
  inject,
  input,
  type ComponentRef,
  type OnChanges,
} from "@angular/core";
import type { Subscription } from "rxjs";
import { TooltipComponent } from "./tooltip.component";

/** Shared hover grace belongs to this renderer, rather than module mutable state. */
@Injectable({ providedIn: "root" })
export class TooltipTiming {
  lastClosed = 0;
  dragging = false;
  private active?: () => void;

  constructor() {
    const document = inject(DOCUMENT);
    const end = () => { this.dragging = false; };
    const start = (event: Event) => {
      this.dragging = true;
      this.active?.();
      // A cancelled dragstart has no matching native dragend.
      if (event.type === "dragstart") queueMicrotask(() => { if (event.defaultPrevented) end(); });
    };
    const starts = ["dragstart", "dragover"] as const;
    const ends = ["dragend", "drop", "pointerdown"] as const;
    const dismissOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") this.active?.();
    };
    // One set of listeners per renderer, including drops after the source row unmounts.
    for (const type of starts) document.addEventListener(type, start, true);
    for (const type of ends) document.addEventListener(type, end, true);
    // Hover never moves focus to the trigger. Escape must work from the current focus.
    document.addEventListener("keydown", dismissOnEscape, true);
    document.defaultView?.addEventListener("blur", end);
    inject(DestroyRef).onDestroy(() => {
      for (const type of starts) document.removeEventListener(type, start, true);
      for (const type of ends) document.removeEventListener(type, end, true);
      document.removeEventListener("keydown", dismissOnEscape, true);
      document.defaultView?.removeEventListener("blur", end);
      this.active?.();
    });
  }

  activate(close: () => void): void {
    this.active?.();
    this.active = close;
  }

  release(close: () => void): void {
    if (this.active === close) this.active = undefined;
  }
}

@Directive({
  selector: "[exTooltip]",
  host: {
    "(mouseenter)": "schedule(false)",
    "(mouseleave)": "hide()",
    "(focusin)": "schedule(true)",
    "(focusout)": "hide()",
    "(click)": "hide()",
    "(contextmenu)": "hide()",
  },
})
export class TooltipDirective implements OnChanges {
  readonly exTooltip = input.required<string>();
  readonly tooltipShortcut = input("");
  /** Disable when the tooltip repeats the trigger's accessible name. */
  readonly tooltipDescribe = input(true);
  /** `end` suits vertical stacks such as a rail, where above would cover a neighbour. */
  readonly tooltipSide = input<"top" | "bottom" | "end">("top");
  readonly tooltipGap = input(8);
  private readonly element = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly overlay = inject(Overlay);
  private readonly describer = inject(AriaDescriber);
  private readonly timing = inject(TooltipTiming);
  private popup?: OverlayRef;
  private content?: ComponentRef<TooltipComponent>;
  private detachment?: Subscription;
  private timer?: ReturnType<typeof setTimeout>;
  private stopFollowing?: () => void;
  private described = "";
  private readonly closeActive = () => this.hide();

  constructor() {
    inject(DestroyRef).onDestroy(() => this.hide());
  }

  ngOnChanges(): void {
    if (!this.content) return;
    if (this.exTooltip()) this.updateContent();
    else this.hide();
  }

  protected schedule(focused: boolean): void {
    this.hide();
    if (!this.exTooltip() || this.timing.dragging) return;
    this.timing.activate(this.closeActive);
    const delay =
      focused || Date.now() - this.timing.lastClosed < 600 ? 0 : 400;
    this.timer = setTimeout(() => this.show(), delay);
  }

  private show(): void {
    if (!this.exTooltip() || this.timing.dragging) return;
    // Hovering another control replaces a tooltip retained by keyboard focus.
    this.timing.activate(this.closeActive);
    const top = this.tooltipSide() === "top";
    const side = this.tooltipSide() === "end";
    const gap = this.tooltipGap();
    const position = this.overlay
      .position()
      .flexibleConnectedTo(this.element)
      .withViewportMargin(side ? 8 : 0)
      .withPositions(
        side
          ? [
              {
                originX: "end",
                originY: "center",
                overlayX: "start",
                overlayY: "center",
                offsetX: gap,
              },
              {
                originX: "start",
                originY: "center",
                overlayX: "end",
                overlayY: "center",
                offsetX: -gap,
              },
            ]
          : [
              {
                originX: "center",
                originY: top ? "top" : "bottom",
                overlayX: "center",
                overlayY: top ? "bottom" : "top",
                offsetY: top ? -gap : gap,
              },
              {
                originX: "center",
                originY: top ? "bottom" : "top",
                overlayX: "center",
                overlayY: top ? "top" : "bottom",
                offsetY: top ? gap : -gap,
              },
            ],
      );
    this.popup = this.overlay.create({
      positionStrategy: position,
      minWidth: side ? 24 : undefined,
      scrollStrategy: this.overlay.scrollStrategies.close(),
    });
    this.detachment = this.popup.detachments().subscribe(() => this.hide());
    this.content = this.popup.attach(new ComponentPortal(TooltipComponent));
    this.content.setInput("sideways", side);
    // Attach resets the pane's pointer events; the entire overlay must pass input through.
    this.popup.overlayElement.style.pointerEvents = "none";
    this.updateContent();
    this.follow();
  }

  private updateContent(): void {
    const label = this.exTooltip();
    this.content?.setInput('label', label);
    this.content?.setInput('kbd', this.tooltipShortcut());
    const description = this.tooltipDescribe() ? label : "";
    if (description === this.described) return;
    if (this.described) this.describer.removeDescription(this.element.nativeElement, this.described);
    this.described = description;
    if (description) this.describer.describe(this.element.nativeElement, description);
  }

  /**
   * A menu can grow or move without scrolling or resizing the viewport. Follow
   * its anchor through that motion, and release the frame loop when it settles.
   */
  private follow(): void {
    const anchor = this.element.nativeElement;
    const ancestors: HTMLElement[] = [];
    for (let node: HTMLElement | null = anchor; node; node = node.parentElement) ancestors.push(node);
    let frame = 0;
    let last = anchor.getBoundingClientRect();
    const tick = () => {
      frame = 0;
      if (!this.popup?.hasAttached()) return;
      const rect = anchor.getBoundingClientRect();
      if (rect.top !== last.top || rect.left !== last.left || rect.width !== last.width || rect.height !== last.height) {
        this.popup?.updatePosition();
      }
      last = rect;
      if (ancestors.some(node => node.getAnimations?.().some(animation =>
        animation.playState === 'running' && animation.effect?.getTiming().iterations !== Infinity))) schedule();
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(tick); };
    const motionStarted = (event: Event) => {
      if (event.target instanceof Element && event.target.contains(anchor)) schedule();
    };
    const resize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(schedule);
    const mutations = new MutationObserver(schedule);
    for (const node of ancestors) {
      resize?.observe(node);
      mutations.observe(node, { childList: true, attributes: true, attributeFilter: ['style', 'class'] });
    }
    anchor.ownerDocument.addEventListener('transitionrun', motionStarted, true);
    anchor.ownerDocument.addEventListener('animationstart', motionStarted, true);
    schedule();
    this.stopFollowing = () => {
      resize?.disconnect();
      mutations.disconnect();
      anchor.ownerDocument.removeEventListener('transitionrun', motionStarted, true);
      anchor.ownerDocument.removeEventListener('animationstart', motionStarted, true);
      cancelAnimationFrame(frame);
    };
  }

  protected hide(): void {
    clearTimeout(this.timer);
    this.stopFollowing?.();
    this.stopFollowing = undefined;
    this.detachment?.unsubscribe();
    this.detachment = undefined;
    this.timing.release(this.closeActive);
    const popup = this.popup;
    this.popup = undefined;
    this.content = undefined;
    if (popup) {
      popup.dispose();
      this.timing.lastClosed = Date.now();
    }
    if (this.described) {
      this.describer.removeDescription(
        this.element.nativeElement,
        this.described,
      );
      this.described = "";
    }
  }
}
