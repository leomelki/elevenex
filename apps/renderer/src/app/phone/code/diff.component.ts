import { NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, ElementRef, afterRenderEffect, computed, inject, input, output } from '@angular/core';
import { IconComponent } from '../../ui';
import { MAX_EXPANDED_CONTEXT_LINES, type DiffHunk, type DiffContextGap, type DiffFileContent, type DiffGapRequest } from '../../views';

@Component({
  selector: 'ex-phone-diff',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [IconComponent, NgTemplateOutlet],
  templateUrl: './diff.component.html',
  styleUrls: ['./syntax.css', './diff.component.css'],
})
export class DiffComponent {
  readonly content = input.required<DiffFileContent>();
  readonly shareable = input(false);
  readonly ask = output<{ hunk: DiffHunk; button: HTMLButtonElement }>();
  protected readonly changes = computed(() => new Set(this.content().hunks?.filter(hunk =>
    !hunk.gap && hunk.lines.some(line => line.kind !== 'context'))));
  readonly wrap = input(true);
  readonly gap = output<DiffGapRequest>();
  readonly more = output<'more' | 'previous'>();
  protected readonly max = MAX_EXPANDED_CONTEXT_LINES;
  protected readonly expanded = computed(() => this.content().hunks?.reduce((total, hunk) =>
    total + (hunk.gap ? hunk.gap.start.length + hunk.gap.end.length : 0), 0) ?? 0);
  private readonly root = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private anchor?: { readonly row: number; readonly element: HTMLElement; readonly top: number };
  private index = -1;

  constructor() {
    afterRenderEffect(() => {
      const content = this.content(), anchor = this.anchor;
      if (!anchor || content.hunks?.find(hunk => hunk.gap?.row === anchor.row)?.gap?.pending) return;
      this.anchor = undefined;
      const main = this.root.closest('main');
      if (!main || !anchor.element.isConnected) return;
      // Opening lines above a hunk should not move the code already being read.
      main.scrollTop += anchor.element.getBoundingClientRect().top - anchor.top;
    });
  }

  jump(backward = false): void {
    const changes = this.root.querySelectorAll<HTMLElement>('[data-change]');
    if (!changes.length) return;
    this.index = backward && this.index < 0 ? changes.length - 1 :
      (this.index + changes.length + (backward ? -1 : 1)) % changes.length;
    const change = changes[this.index]!;
    change.focus({ preventScroll: true });
    change.scrollIntoView({ block: 'center', inline: 'nearest' });
  }

  protected expand(gap: DiffContextGap, action: DiffGapRequest['action'], row: HTMLElement): void {
    const item = this.content(), element = action === 'end' ? row.nextElementSibling : row.previousElementSibling;
    if (element instanceof HTMLElement) {
      this.anchor = { element, row: gap.row, top: element.getBoundingClientRect().top };
    }
    this.gap.emit({ fileId: item.fileId, rev: item.rev, row: gap.row, action });
  }
}
