import {
  ChangeDetectionStrategy,
  Component,
  computed,
  input,
} from "@angular/core";
@Component({
  selector: "ex-skeleton",
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    "aria-busy": "true",
    "aria-label": "Loading",
    "[class.message]": 'variant() === "message"',
  },
  template: `@for (row of rows(); track $index) {
    <div class="row" aria-hidden="true">
      @if (variant() === "rows") {
        <i class="mark"></i>
      }
      <i class="line" [style.width.%]="52 + (($index * 17) % 38)"></i>
    </div>
  }`,
  styles: `
    :host {
      display: flex;
      flex-direction: column;
      gap: var(--space-1);
      /* Keep the rounded shapes together on one composited opacity animation. */
      opacity: 0;
      animation: shimmer 1.4s var(--ease-in-out) 150ms infinite;
      animation-play-state: var(--ex-window-play-state, running);
    }
    .row {
      display: flex;
      align-items: center;
      gap: var(--space-2);
      height: var(--row-height);
      padding-inline: var(--space-2);
    }
    .mark {
      width: 14px;
      height: 14px;
      border-radius: var(--radius-full);
    }
    .line {
      height: 10px;
      border-radius: var(--radius-xs);
    }
    i {
      display: block;
      background: linear-gradient(
        90deg,
        var(--skeleton-fill, var(--surface-sunken)) 35%,
        var(--skeleton-highlight, var(--line)) 50%,
        var(--skeleton-fill, var(--surface-sunken)) 65%
      );
    }
    :host(.message) .row {
      height: var(--space-4);
    }
    @keyframes reveal {
      from {
        opacity: 0;
      }
      to {
        opacity: 1;
      }
    }
    @keyframes shimmer {
      from, to { opacity: 1; }
      50% { opacity: .68; }
    }
    @media (prefers-reduced-motion: reduce) {
      :host {
        opacity: 1;
        animation: reveal 1ms linear 150ms backwards;
      }
    }
  `,
})
export class SkeletonComponent {
  readonly variant = input<"rows" | "message">("rows");
  readonly count = input(3);
  protected readonly rows = computed(() =>
    Array.from({
      length: Math.max(0, Math.min(100, Math.floor(this.count()))),
    }),
  );
}
