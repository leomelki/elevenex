import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import { markdownArtefactSections } from '@elevenex/shared';
import { MarkdownComponent } from '../conversation';

/**
 * Renders a Markdown artefact as heading sections so each part can be navigated to
 * and referenced. Sections come from the shared helper the backend uses for parts.
 * File, web and media links stay inert: no handlers or resolver are bound.
 */
@Component({
  selector: 'ex-artefact-markdown',
  imports: [MarkdownComponent],
  template: `@for (section of sections(); track section.key) {
    <section class="section" [attr.data-part]="section.part?.id ?? null" [attr.aria-label]="section.part?.label ?? null">
      <ex-markdown
        [source]="section.text"
        [linksEnabled]="false"
        [copiedCode]="copiedCode()"
        (copyCode)="copyCode.emit($event)"
      />
    </section>
  }`,
  styles: `
    :host { display: block; }
    .section { scroll-margin-top: var(--space-4); border-radius: var(--radius-sm); }
    .section + .section { margin-top: var(--space-3); }
    /* A revealed part gets one accent ring that fades; reduced motion holds it briefly instead. */
    .section.part-flash { animation: part-flash calc(var(--dur-deliberate) * 3) var(--ease-in) 1; }
    @keyframes part-flash {
      from, 40% { box-shadow: 0 0 0 2px var(--surface-raised), 0 0 0 4px var(--accent); }
      to { box-shadow: 0 0 0 2px transparent, 0 0 0 4px transparent; }
    }
    @keyframes part-hold {
      from { box-shadow: 0 0 0 2px var(--surface-raised), 0 0 0 4px var(--accent); }
      to { box-shadow: none; }
    }
    @media (prefers-reduced-motion: reduce) {
      .section.part-flash { animation: part-hold 1.5s steps(1, end) 1; }
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ArtefactMarkdownComponent {
  readonly text = input.required<string>();
  readonly copiedCode = input<string | null>(null);
  readonly copyCode = output<string>();
  protected readonly sections = computed(() =>
    markdownArtefactSections(this.text()).map((section, index) => ({ ...section, key: section.part?.id ?? `lead-${index}` })));
}
