import { ChangeDetectionStrategy, Component, ElementRef, afterRenderEffect, computed, input, resource, viewChild } from '@angular/core';
import { ReviewSyntax } from '../../task-review/review-syntax';
import type { CodeSpan } from '../../views';
import { lineRange } from './editor-commands';

interface SourceRow { readonly text: string; readonly spans?: readonly CodeSpan[] }

@Component({
  selector: 'ex-phone-source',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './source.component.html',
  styleUrls: ['./syntax.css', './source.component.css'],
})
export class SourceComponent {
  readonly path = input.required<string>();
  readonly text = input.required<string>();
  readonly line = input<number>();
  readonly column = input<number>();
  readonly wrap = input(true);
  readonly reveal = input(false);
  readonly compare = input(false);
  private readonly syntax = new ReviewSyntax();
  private readonly marker = viewChild<ElementRef<HTMLElement>>('mark');
  private readonly source = viewChild.required<ElementRef<HTMLElement>>('source');
  protected readonly location = computed(() => {
    const line = this.line();
    return line ? lineRange(this.text(), line, this.column()) : undefined;
  });
  private readonly lines = computed(() => {
    const text = this.text();
    if (text.length > 48 * 1024) return;
    const lines = text.split('\n', 601);
    if (lines.length <= 600) return lines.map(text => ({ text }));
    return;
  });
  private readonly grammar = resource({
    params: () => this.lines() ? this.path() : undefined,
    loader: async ({ params }) => this.syntax.forFile(params, this.lines() ?? []),
  });
  protected readonly rows = computed((): readonly SourceRow[] | undefined => {
    const tokenize = this.grammar.value();
    let budget = 1600;
    return this.lines()?.map(row => {
      const spans = budget > 0 ? tokenize?.(row.text) : undefined;
      if (!spans) return row;
      budget -= spans.length;
      return budget >= 0 ? { ...row, spans } : row;
    });
  });

  constructor() {
    afterRenderEffect(() => {
      const mark = this.marker()?.nativeElement;
      if (!mark) return;
      if (this.compare()) {
        const area = this.source().nativeElement;
        area.scrollTop += mark.getBoundingClientRect().top - area.getBoundingClientRect().top - area.clientHeight / 3;
      } else if (this.reveal()) mark.scrollIntoView({ block: 'center', inline: 'nearest' });
    });
  }
}
