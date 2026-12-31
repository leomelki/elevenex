import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, afterRenderEffect, computed, inject, input } from '@angular/core';
import { PHASE_LABELS, working, type Check, type Phase } from './lead-next.models';

/**
 * A goal at a glance. One segment for each outcome, so it says how much is
 * proven and never how many tasks it took. It closes when everything is.
 * The same ring stands in the sidebar, on the Desk and at the head of the page.
 */
@Component({
  selector: 'ex-goal-ring', changeDetection: ChangeDetectionStrategy.OnPush,
  host: { role: 'img', '[attr.aria-label]': 'label()', '[attr.data-phase]': 'phase()', '[style.width.px]': 'size()', '[style.height.px]': 'size()' },
  template: `
    <svg viewBox="0 0 100 100" aria-hidden="true" fill="none" [attr.stroke-width]="stroke()">
      @for (part of parts(); track part.id) {
        <circle cx="50" cy="50" [attr.r]="radius()" pathLength="100" class="part" [attr.data-state]="part.state"
          [style.stroke-dasharray]="part.length + ' ' + (100 - part.length)" [style.stroke-dashoffset]="part.offset" />
      } @empty { <circle cx="50" cy="50" [attr.r]="radius()" class="blank" pathLength="96" /> }
      @if (live()) { <circle cx="50" cy="50" [attr.r]="radius()" pathLength="100" class="comet" /> }
    </svg>
    @if (closed()) {
      <svg class="tick" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke-linecap="round" stroke-linejoin="round" [attr.stroke-width]="size() < 30 ? 3.4 : 2"><path pathLength="1" [attr.d]="size() < 30 ? 'M7 12.4l3.4 3.4L17 9' : 'M7.8 12.3l2.9 2.9 5.6-6'" /></svg>
    } @else if (size() >= 40) { <span class="inside"><ng-content /></span> }
    <i class="burst"></i>`,
  styles: `
    :host { position: relative; display: inline-grid; flex: none; place-items: center; color: var(--ink-muted); }
    :host > * { grid-area: 1 / 1; }
    svg { display: block; width: 100%; height: 100%; overflow: visible; }
    circle { transform: rotate(-90deg); transform-origin: 50px 50px; }
    .part { stroke: color-mix(in oklab, var(--line-strong) 42%, transparent); transition: stroke var(--dur-slow) var(--ease-out), stroke-dasharray var(--dur-deliberate) var(--ease-glide), stroke-dashoffset var(--dur-deliberate) var(--ease-glide); }
    .part[data-state="passed"] { stroke: var(--accent); }
    .part[data-state="failed"] { stroke: var(--danger); }
    .part[data-state="running"] { stroke: color-mix(in oklab, var(--accent) 45%, transparent); }
    .blank { stroke: color-mix(in oklab, var(--line-strong) 60%, transparent); stroke-dasharray: 5 7; }
    .comet { stroke: var(--accent); stroke-dasharray: 11 89; stroke-linecap: round; }
    .tick { color: var(--accent); stroke: currentColor; }
    .tick path { stroke-dasharray: 1; }
    .inside { display: grid; place-items: center; }
    .burst { width: 100%; height: 100%; border-radius: 50%; box-shadow: 0 0 0 2px var(--accent); opacity: 0; pointer-events: none; }
    :host([data-phase="asking"]) .part[data-state="running"] { stroke: var(--attention); }
    @media (prefers-reduced-motion: no-preference) {
      .comet { animation: orbit 1.5s linear infinite; animation-play-state: var(--ex-live-play-state, running); }
      .part[data-state="running"] { animation: breathe 1.2s ease-in-out infinite alternate; animation-play-state: var(--ex-live-play-state, running); }
    }
    @keyframes orbit { from { stroke-dashoffset: 0; } to { stroke-dashoffset: -100; } }
    @keyframes breathe { to { stroke: color-mix(in oklab, var(--accent) 75%, transparent); } }
  `,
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
    return checks.map((check, index) => ({ id: check.id, state: this.closed() ? 'passed' : check.state, length: share - gap + (gap ? 0 : .4), offset: -(index * share + gap / 2) }));
  });
  protected readonly label = computed(() => {
    const checks = this.checks(), passed = checks.filter(check => check.state === 'passed').length;
    return PHASE_LABELS[this.phase()] + (checks.length && !this.closed() ? ', ' + passed + ' of ' + checks.length + ' outcomes proven' : '');
  });

  constructor() {
    const root = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement, playing = new Set<Animation>();
    let before: boolean | undefined;
    afterRenderEffect(() => {
      const closed = this.closed(), was = before;
      before = closed;
      if (was !== false || !closed || !root.animate || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
      const style = getComputedStyle(root), spring = style.getPropertyValue('--ease-spring').trim() || 'ease-out';
      const play = (css: string, frames: Keyframe[], options: KeyframeAnimationOptions) => {
        const animation = root.querySelector(css)?.animate(frames, options);
        if (animation) { playing.add(animation); animation.onfinish = () => playing.delete(animation); }
      };
      play('.tick path', [{ strokeDashoffset: 1, opacity: 0 }, { opacity: 1, offset: .12 }, { strokeDashoffset: 0, opacity: 1 }], { duration: 360, delay: 220, fill: 'backwards', easing: 'cubic-bezier(.65,0,.35,1)' });
      play('.tick', [{ transform: 'scale(.6)' }, { transform: 'none' }], { duration: 520, delay: 220, fill: 'backwards', easing: spring });
      play('.burst', [{ opacity: .55, transform: 'scale(1)' }, { opacity: 0, transform: 'scale(1.36)' }], { duration: 720, delay: 160, easing: 'cubic-bezier(.16,1,.3,1)' });
    });
    inject(DestroyRef).onDestroy(() => { for (const animation of playing) animation.cancel(); });
  }
}
