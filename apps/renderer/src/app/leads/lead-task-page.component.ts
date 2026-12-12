import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import { IconComponent } from '../ui';
import type { TaskPagePreview } from '../tasks';

/** A running page on a lead task's card. Offscreen cards do no browser work. */
@Component({
  selector: 'ex-lead-task-page',
  imports: [IconComponent],
  template: `
    @if (page(); as item) {
      <button type="button" [attr.aria-label]="'Open Browser for ' + title() + ' at ' + address()" (click)="openBrowser.emit()">
        @if (item.thumbnail) { <img [src]="item.thumbnail" alt="" /> }
        @else { <ex-icon name="globe" [size]="17" /> }
        <span class="body">
          <strong>{{ item.title || address() }}</strong>
          <span>{{ address() }}</span>
        </span>
        <ex-icon name="forward" [size]="13" />
      </button>
    }`,
  styles: `
    :host { display: block; min-height: 1px; min-width: 0; }
    button { display: flex; align-items: center; gap: var(--space-2); width: calc(100% - 2 * var(--space-3)); min-width: 0; min-height: 38px; margin: 0 var(--space-3) var(--space-2); border: 1px solid var(--line); border-radius: var(--radius-sm); padding: var(--space-1) var(--space-2); background: var(--surface-sunken); color: var(--ink-muted); text-align: left; font: inherit; cursor: pointer; }
    button:hover { color: var(--accent); border-color: var(--line-strong); }
    img { display: block; width: 52px; height: 32px; object-fit: cover; object-position: top; border-radius: var(--radius-xs); }
    .body { display: grid; flex: 1; min-width: 0; }
    .body > * { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-size: var(--text-caption-size); line-height: var(--text-caption-line); }
    .body strong { color: var(--ink); font-weight: 500; } .body > span { font-family: var(--font-mono); }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class LeadTaskPageComponent {
  readonly title = input.required<string>();
  readonly page = input.required<TaskPagePreview>();
  readonly openBrowser = output<void>();
  protected readonly address = computed(() => {
    try { const url = new URL(this.page().address); return url.host + (url.pathname === '/' ? '' : url.pathname); }
    catch { return ''; }
  });
}
