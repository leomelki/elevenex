import type { TaskBrowserLayout } from '@elevenex/shared';

const heartbeatMs = 250;
const motionEvents = ['transitionrun', 'transitionend', 'transitioncancel', 'animationstart', 'animationend', 'animationcancel'] as const;

/** DOM-composited surfaces keep painting under overlays; only input is gated.
 * A bounded heartbeat also makes main fail closed if this document freezes or goes away. */
export class NativePageLayout {
  private frame = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private sequence = 0;
  private previous = '';
  private lastSent = 0;
  private stopped = false;
  private pending = false;
  private measureAfterSend = false;
  private watchedSurface?: HTMLElement;
  private readonly resize = new ResizeObserver(() => this.invalidate());
  private readonly geometry = new MutationObserver(() => this.invalidate());
  private readonly overlayChanges = new MutationObserver(() => this.invalidate());
  private readonly motionPreference = matchMedia('(prefers-reduced-motion: reduce)');

  private readonly visibilityChanged = () => {
    if (document.hidden) this.measure();
    else this.invalidate();
  };
  private readonly geometryEvent = (event: Event) => {
    const surface = this.surface(), target = event.target;
    if (target === document || target === window || (target instanceof Element && (
      target.contains(surface ?? null) ||
      target.matches('ex-fold') && target.closest('ex-task-browser') === surface?.closest('ex-task-browser') ||
      this.overlays.contains(target)
    ))) this.invalidate();
  };

  constructor(private readonly surface: () => HTMLElement | undefined,
    private readonly visible: () => boolean, private readonly send: (layout: Omit<TaskBrowserLayout, 'surfaceEpoch' | 'ownerGeneration'>) => Promise<void>,
    private readonly hide: () => Promise<void>, private readonly epoch: () => number = () => 0, private readonly overlays: HTMLElement = document.body, private readonly ownerGeneration: () => number = () => 0) {
    document.addEventListener('visibilitychange', this.visibilityChanged);
    document.addEventListener('scroll', this.geometryEvent, true);
    window.addEventListener('resize', this.invalidate);
    this.motionPreference.addEventListener('change', this.invalidate);
    for (const event of motionEvents) document.addEventListener(event, this.geometryEvent, true);
    this.overlayChanges.observe(overlays, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class', 'role', 'aria-modal'] });
    this.invalidate();
  }

  readonly invalidate = (): void => {
    if (this.stopped || document.hidden || this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.measure();
    });
  };

  private watchSurface(surface: HTMLElement | undefined): void {
    if (this.watchedSurface === surface) return;
    this.resize.disconnect();
    this.geometry.disconnect();
    this.watchedSurface = surface;
    if (!surface) return;
    this.resize.observe(surface);
    // Watch only the ancestry of the page. Streamed messages elsewhere in the
    // workspace should never initiate geometry reads for a stationary page.
    for (let node: HTMLElement | null = surface; node; node = node.parentElement) {
      this.geometry.observe(node, { childList: true, attributes: true, attributeFilter: ['style', 'class', 'hidden', 'inert'] });
    }
  }

  private measure(): void {
    if (this.stopped) return;
    clearTimeout(this.timer);
    const surface = this.surface();
    this.watchSurface(surface);
    const blocked = !surface || !this.visible() || document.hidden || !!surface.closest('[hidden]');
    const rect = surface?.getBoundingClientRect();
    const visible = !blocked && !!rect && rect.width >= 2 && rect.height >= 2;
    let moving = false;
    if (!blocked) {
      // Only animations affecting this page's geometry; unrelated streaming text stays cheap.
      for (let node: HTMLElement | null = surface; node; node = node.parentElement) {
        if (node.getAnimations().some(animation => animation.playState === 'running' && !(animation.effect?.getTiming().iterations === Infinity))) { moving = true; break; }
      }
    }
    const box = rect ? { x: Math.max(0, rect.x), y: Math.max(0, rect.y), width: Math.max(0, Math.min(rect.right, innerWidth) - Math.max(0, rect.x)), height: Math.max(0, Math.min(rect.bottom, innerHeight) - Math.max(0, rect.y)) } : { x: 0, y: 0, width: 0, height: 0 };
    const folds = blocked || moving ? [] : surface.closest('ex-task-browser')?.querySelectorAll('ex-fold') ?? [];
    moving ||= Array.from(folds).some(fold => fold.getAnimations().some(animation => animation.playState === 'running'));
    const inputReady = visible && !moving && !surface?.closest('[inert]') && !this.checkOverlays(rect);
    // A hidden document sends one final layout with the same logical viewport,
    // so hiding a remote presentation does not resize the underlying page.
    const viewport = { width: surface?.clientWidth ?? 0, height: surface?.clientHeight ?? 0 };
    const reducedMotion = this.motionPreference.matches;
    const identity = JSON.stringify([visible, inputReady, box, viewport, reducedMotion, this.epoch(), this.ownerGeneration()]);
    const now = performance.now();
    if (this.pending) this.measureAfterSend ||= identity !== this.previous;
    else if (identity !== this.previous || visible && now - this.lastSent >= heartbeatMs) {
      this.previous = identity; this.lastSent = now; this.pending = true;
      void this.send({ sequence: this.sequence = Math.max(this.sequence + 1, Math.floor(now * 1000)), visible, inputReady, bounds: box, viewport, reducedMotion })
        .catch(() => { this.previous = ''; })
        .finally(() => {
          this.pending = false;
          if (!this.measureAfterSend || this.stopped) return;
          this.measureAfterSend = false;
          this.visibilityChanged();
        });
    }
    if (moving) this.invalidate();
    else if (!blocked) this.timer = setTimeout(() => this.measure(), heartbeatMs);
  }
  private checkOverlays(rect?: DOMRect): boolean {
    let blocked = !!this.overlays.querySelector('[role="dialog"], [role="menu"], [aria-modal="true"]');
    if (!blocked && rect) for (const pane of Array.from(this.overlays.querySelectorAll('.cdk-overlay-pane')).slice(0, 32)) {
      // Informational tooltips can overlap a page edge while their trigger
      // retains focus. They must not disable scrolling across the whole page.
      if (pane.childElementCount === 1 && pane.firstElementChild?.getAttribute('role') === 'tooltip') continue;
      const box = pane.getBoundingClientRect();
      if (box.width && box.height && box.left < rect.right && box.right > rect.left && box.top < rect.bottom && box.bottom > rect.top) { blocked = true; break; }
    }
    return blocked;
  }

  destroy(): void {
    if (this.stopped) return;
    this.stopped = true;
    document.removeEventListener('visibilitychange', this.visibilityChanged);
    document.removeEventListener('scroll', this.geometryEvent, true);
    window.removeEventListener('resize', this.invalidate);
    this.motionPreference.removeEventListener('change', this.invalidate);
    for (const event of motionEvents) document.removeEventListener(event, this.geometryEvent, true);
    this.resize.disconnect();
    this.geometry.disconnect();
    this.overlayChanges.disconnect();
    clearTimeout(this.timer);
    cancelAnimationFrame(this.frame);
    void this.hide().catch(() => undefined);
  }
}
