/** Moves what a person looks at from where it was to where it now is. Reduced motion puts it there at once. */
export class StartHandover {
  private readonly running = new Set<Animation>();

  /** Starts `from` pixels below its place, or above it, and settles there. */
  glide(element: HTMLElement | null | undefined, from: number): void {
    if (!element?.animate || !(Math.abs(from) >= 1) || this.still(element)) return;
    const style = getComputedStyle(element);
    this.play(element, [{ transform: `translateY(${from}px)` }, { transform: 'none' }], duration(style, '--dur-slow', 280), style.getPropertyValue('--ease-in-out').trim());
  }
  appear(element: HTMLElement | null | undefined): void {
    if (!element?.animate || this.still(element)) return;
    const style = getComputedStyle(element);
    this.play(element, [{ opacity: 0 }, { opacity: 1 }], duration(style, '--dur-slow', 280), style.getPropertyValue('--ease-out').trim());
  }
  /** Fades where it stood, out of the layout that has already moved on. */
  leave(element: HTMLElement, host: HTMLElement, at: DOMRect | undefined, done: () => void): void {
    if (!element.animate || !at || this.still(element)) { done(); return; }
    const origin = host.getBoundingClientRect(), style = getComputedStyle(element);
    Object.assign(element.style, { position: 'absolute', margin: '0', pointerEvents: 'none', left: `${at.left - origin.left}px`, top: `${at.top - origin.top}px`, width: `${at.width}px`, height: `${at.height}px` });
    this.play(element, [{ opacity: 1 }, { opacity: 0 }], duration(style, '--dur-fast', 140), style.getPropertyValue('--ease-in').trim(), done);
  }
  dispose(): void { for (const animation of this.running) animation.cancel(); this.running.clear(); }

  private still(element: HTMLElement): boolean { return element.ownerDocument.defaultView?.matchMedia('(prefers-reduced-motion: reduce)').matches ?? true; }
  private play(element: HTMLElement, frames: Keyframe[], time: number, easing: string, done?: () => void): void {
    const animation = element.animate(frames, { duration: time, easing: easing || 'ease-out', fill: done ? 'forwards' : 'none' });
    this.running.add(animation);
    animation.onfinish = animation.oncancel = () => { this.running.delete(animation); done?.(); };
  }
}
function duration(style: CSSStyleDeclaration, token: string, fallback: number): number { return parseFloat(style.getPropertyValue(token)) || fallback; }
