import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, afterRenderEffect, computed, inject, input } from '@angular/core';
import { PHASE_LABELS, working, type Check, type Phase } from './goal-view';

/**
 * A goal at a glance. One segment for each outcome, so it says how much is
 * proven and never how many tasks it took. It closes when everything is.
 * The same ring stands in the sidebar, on the Desk and at the head of the page.
 */
@Component({
  selector: 'ex-goal-ring', changeDetection: ChangeDetectionStrategy.OnPush,
  host: { role: 'img', '[attr.aria-label]': 'label()', '[attr.data-phase]': 'phase()', '[style.width.px]': 'size()', '[style.height.px]': 'size()' },
  templateUrl: './goal-ring.component.html',
  styleUrl: './goal-ring.component.css',
})
export class GoalRingComponent {
  readonly checks = input.required<readonly Check[]>();
  readonly phase = input.required<Phase>();
  readonly size = input(16);
  protected readonly live = computed(() => working(this.phase()));
  protected readonly closed = computed(() => this.phase() === 'ready' || this.phase() === 'done');
  protected readonly stroke = computed(() => this.size() < 24 ? 13 : this.size() < 48 ? 9 : 6.5);
  protected readonly radius = computed(() => 50 - this.stroke() / 2);
  protected readonly parts = computed(() => {
    const checks = this.checks(), share = 100 / Math.max(1, checks.length), gap = this.closed() || checks.length < 2 ? 0 : this.size() < 24 ? 5 : 2.4;
    // A closed ring overlaps by a hair, or the seams show between the segments.
    return checks.map((check, index) => ({ id: check.id, state: this.closed() ? 'passed' : check.state, length: Math.min(100, share - gap + (gap ? 0 : .4)), offset: -(index * share + gap / 2) }));
  });
  protected readonly label = computed(() => {
    const checks = this.checks(), passed = checks.filter(check => check.state === 'passed').length;
    return PHASE_LABELS[this.phase()] + (checks.length ? ', ' + passed + ' of ' + checks.length + ' outcomes proven' : '');
  });

  constructor() {
    const root = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement, playing = new Set<Animation>();
    let before: boolean | undefined;
    afterRenderEffect(() => {
      const closed = this.closed(), was = before;
      before = closed;
      for (const animation of playing) animation.cancel();
      playing.clear();
      if (was !== false || !closed || !root.animate || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
      const style = getComputedStyle(root);
      const token = (name: string) => style.getPropertyValue('--' + name).trim();
      const duration = (name: string) => Number.parseFloat(token(name));
      const spring = token('ease-spring') || 'ease-out';
      const play = (css: string, frames: Keyframe[], options: KeyframeAnimationOptions) => {
        const animation = root.querySelector(css)?.animate(frames, options);
        if (animation) { playing.add(animation); animation.onfinish = () => playing.delete(animation); }
      };
      play('.tick path', [{ strokeDashoffset: 1, opacity: 0 }, { opacity: 1, offset: .12 }, { strokeDashoffset: 0, opacity: 1 }], { duration: duration('dur-glide'), delay: duration('dur-fast'), fill: 'backwards', easing: token('ease-in-out') });
      play('.tick', [{ transform: 'scale(.6)' }, { transform: 'none' }], { duration: duration('dur-deliberate'), delay: duration('dur-fast'), fill: 'backwards', easing: spring });
      play('.burst', [{ opacity: .55, transform: 'scale(1)' }, { opacity: 0, transform: 'scale(1.36)' }], { duration: duration('dur-deliberate'), delay: duration('dur-instant'), easing: token('ease-out') });
    });
    inject(DestroyRef).onDestroy(() => { for (const animation of playing) animation.cancel(); });
  }
}
