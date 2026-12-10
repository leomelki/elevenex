import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { StatusGlyphComponent, TickerComponent } from '../ui';
import type { LeadSignal } from './lead-signal';

/**
 * One row signal, from the fixed lead vocabulary: ◆ needs you, ✕ failed,
 * ⟳ running, a still ring while quiet, ◇ asked its lead, • new reply, a PR
 * label, ✓ done and a dashed ring while planned. Decorative: the owning row
 * carries the words in its accessible name.
 */
@Component({
  selector: 'ex-lead-signal',
  imports: [StatusGlyphComponent, TickerComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { 'aria-hidden': 'true', '[attr.data-kind]': 'signal().kind' },
  template: `
    @let item = signal();
    @switch (item.kind) {
      @case ('attention') { <ex-status-glyph status="attention" [size]="12" /> }
      @case ('failed') { <ex-status-glyph status="failed" [size]="12" /> }
      @case ('running') { <ex-status-glyph status="running" [size]="12" /> }
      @case ('quiet') {
        <svg class="quiet" width="12" height="12" viewBox="0 0 14 14"><circle cx="7" cy="7" r="5" /><path d="M7 2a5 5 0 0 1 5 5" /></svg>
      }
      @case ('asked') {
        <svg class="asked" width="12" height="12" viewBox="0 0 14 14"><path d="M7 1.6l5.4 5.4L7 12.4 1.6 7z" /></svg>
      }
      @case ('unread') { <ex-status-glyph status="review" [size]="12" /> }
      @case ('done') { <ex-status-glyph status="done" [size]="12" /> }
      @case ('planned') {
        <svg class="planned" width="12" height="12" viewBox="0 0 14 14"><circle cx="7" cy="7" r="5" /></svg>
      }
    }
    @if (item.count !== undefined && item.kind !== 'review') { <ex-ticker [value]="item.count" /> }
    @if (item.trailing) { <span class="trailing">{{ item.trailing }}</span> }
  `,
  styles: `
    :host {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      flex: none;
      min-width: 0;
      color: var(--ink-muted);
      font-size: var(--text-caption-size);
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }
    :host([data-kind='attention']) { color: var(--attention); }
    :host([data-kind='failed']) { color: var(--danger); }
    :host([data-kind='running']) { color: var(--running); }
    :host([data-kind='review']) .trailing { color: var(--review); font-family: var(--font-mono); font-size: var(--text-mono-meta-size); }
    .trailing { color: var(--ink-muted); overflow: hidden; text-overflow: ellipsis; }
    svg { display: block; flex: none; fill: none; stroke: currentColor; }
    .quiet circle { stroke-opacity: 0.25; stroke-width: 2; }
    .quiet path { stroke-width: 2; stroke-linecap: round; }
    .asked { stroke-width: 1.4; stroke-linejoin: round; }
    .planned { stroke-width: 1.3; stroke-dasharray: 2.2 2; }
  `,
})
export class LeadSignalComponent {
  readonly signal = input.required<LeadSignal>();
}
