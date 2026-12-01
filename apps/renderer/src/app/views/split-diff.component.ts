import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { IconComponent } from '../ui';
import type { DiffLine } from './view.models';

interface Pair { readonly id: string; readonly cells: readonly [DiffLine | undefined, DiffLine | undefined] }

/** Align the two sides of each edit block in linear time. Context never moves across a hunk or page. */
function pairLines(lines: readonly DiffLine[]): Pair[] {
  const pairs: Pair[] = [];
  let removed: DiffLine[] = [], added: DiffLine[] = [];
  const flush = () => {
    for (let i = 0; i < Math.max(removed.length, added.length); i++) {
      pairs.push({ id: (removed[i] ?? added[i])!.id, cells: [removed[i], added[i]] });
    }
    removed = []; added = [];
  };
  for (const line of lines) {
    if (line.kind === 'del') removed.push(line);
    else if (line.kind === 'add') added.push(line);
    else { flush(); pairs.push({ id: line.id, cells: [line, line] }); }
  }
  flush();
  return pairs;
}

@Component({
  selector: 'ex-split-diff', imports: [IconComponent],
  templateUrl: './split-diff.component.html', styleUrls: ['./split-diff.component.css', './diff-text.css'], changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SplitDiffComponent {
  readonly lines = input.required<readonly DiffLine[]>();
  readonly showLint = input(true);
  readonly wrap = input(true);
  protected readonly pairs = computed(() => pairLines(this.lines()));
}
