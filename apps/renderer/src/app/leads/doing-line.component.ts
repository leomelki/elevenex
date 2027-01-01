import { ChangeDetectionStrategy, Component, input } from '@angular/core';

/** What an agent does right now. Light runs through the words while it is true, and new words replace them softly. */
@Component({
  selector: 'ex-doing-line', changeDetection: ChangeDetectionStrategy.OnPush,
  template: `@for (change of [{ line: text() }]; track change.line) { <span class="line" animate.enter="fresh">{{ change.line }}</span> }`,
  styles: `
    :host { display: block; min-width: 0; overflow: hidden; }
    .line { display: block; overflow: hidden; color: var(--ink-muted); text-overflow: ellipsis; white-space: nowrap; }
    @media (prefers-reduced-motion: no-preference) {
      .line {
        background: linear-gradient(100deg, var(--ink-muted) 40%, var(--ink) 50%, var(--ink-muted) 60%) 100% 0 / 260% 100%;
        background-clip: text; -webkit-text-fill-color: transparent;
        animation: light 2.6s linear infinite; animation-play-state: var(--ex-live-play-state, running);
      }
      .line.fresh { animation: light 2.6s linear infinite, words var(--dur-slow) var(--ease-out); }
    }
    @media (forced-colors: active) { .line { -webkit-text-fill-color: currentColor; } }
    @keyframes light { from { background-position: 100% 0; } to { background-position: -30% 0; } }
    @keyframes words { from { opacity: 0; filter: blur(4px); } }
  `,
})
export class DoingLineComponent { readonly text = input.required<string>(); }
