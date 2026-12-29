import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import type { InboxOutcome } from '@elevenex/shared';
import { ProjectMarkComponent, type ProjectMark } from '../tasks';
import { IconComponent, StatusGlyphComponent, type Status } from '../ui';

@Component({
  selector: 'ex-inbox-mark',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ProjectMarkComponent],
  template: `<ex-project-mark [size]="size()" [name]="project().name" [logo]="project().logo" [hue]="project().hue ?? 'steel'"
    [emoji]="project().emoji" [initials]="project().initials" [icon]="project().icon" [decorative]="true" />`,
  styles: ':host { display: inline-flex; flex: none; }',
})
export class InboxMarkComponent {
  readonly project = input.required<ProjectMark>();
  readonly size = input(20);
}

interface StatusMark {
  readonly label: string;
  readonly glyph?: Status;
  readonly icon?: string;
}

function status(row: InboxOutcome): StatusMark {
  if (row.state === 'stopped') return { icon: 'stop', label: 'Stopped' };
  if (row.state === 'recovery') return { glyph: 'attention', label: 'Interrupted' };
  if (row.state === 'paused') return { icon: 'pause', label: 'Paused' };
  if (row.decisions) return { glyph: 'attention', label: 'Needs you' };
  if (row.state === 'accepted') return { glyph: 'done', label: 'Accepted' };
  if (row.state === 'ready') return { icon: 'eye', label: 'Ready to review' };
  if (row.running) return { glyph: 'running', label: 'Running' };
  return { glyph: 'queued', label: 'Open' };
}

@Component({
  selector: 'ex-inbox-status',
  imports: [IconComponent, StatusGlyphComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '[class.attention]': 'mark().glyph === "attention"', '[class.ready]': 'mark().icon === "eye"' },
  template: `@if (mark().glyph; as glyph) { <ex-status-glyph [status]="glyph" aria-hidden="true" /> }
    @else if (mark().icon; as icon) { <ex-icon [name]="icon" [size]="14" /> }{{ mark().label }}`,
  styles: `:host { display: inline-flex; align-items: center; gap: var(--space-1); white-space: nowrap; color: var(--ink-muted);
    font-size: var(--text-caption-size); line-height: var(--text-caption-line); }
    :host(.attention) { color: var(--attention); } :host(.ready) { color: var(--accent); }`,
})
export class InboxStatusComponent {
  readonly row = input.required<InboxOutcome>();
  protected readonly mark = computed(() => status(this.row()));
}
