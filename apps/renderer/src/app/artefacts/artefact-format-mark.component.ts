import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import type { TaskArtefactFormat } from '@elevenex/shared';
import { IconComponent } from '../ui';

/**
 * The bundled icon set has no chart or picture glyph; these two follow Lucide's
 * shapes on the same 16px grid and 1.5px stroke, as the design system asks.
 */
const LOCAL_PATHS: Partial<Record<TaskArtefactFormat, string>> = {
  chart: 'M2.5 13.5h11M4.5 11V8M8 11V4.5M11.5 11V6.5',
  image: 'M3.5 2.5h9a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1zM13.5 10l-3-3-6.5 6.5M6 6.5a.5.5 0 1 0 0-1 .5.5 0 0 0 0 1z',
};
const SET_ICONS: Record<TaskArtefactFormat, string> = {
  html: 'window',
  markdown: 'file',
  text: 'file',
  image: 'file',
  chart: 'grid',
};

/** Decorative format glyph; the owning control names the artefact. */
@Component({
  selector: 'ex-artefact-format-mark',
  imports: [IconComponent],
  host: { 'aria-hidden': 'true' },
  template: `@if (localPath(); as path) {
      <svg [attr.width]="size()" [attr.height]="size()" viewBox="0 0 16 16" fill="none" stroke="currentColor"
        stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path [attr.d]="path" /></svg>
    } @else {
      <ex-icon [name]="icon()" [size]="size()" />
    }`,
  styles: ':host { display: inline-flex; flex: none; } svg { display: block; }',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ArtefactFormatMarkComponent {
  readonly format = input.required<TaskArtefactFormat>();
  readonly size = input(14);
  protected readonly localPath = computed(() => LOCAL_PATHS[this.format()] ?? null);
  protected readonly icon = computed(() => SET_ICONS[this.format()]);
}
