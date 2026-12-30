import type { SessionChatChangeLine, TaskReviewGap } from '@elevenex/shared';
import type { DiffHunk, DiffLine } from '../views';
import type { ReviewTokenizer } from './review-syntax';

const WINDOW_SPANS = 1600;

/** Expanded context shares the same total as the original page. Hidden lines release their budget. */
export function remainingSpans(hunks: readonly DiffHunk[]): number {
  let remaining = WINDOW_SPANS;
  for (const { lines, gap } of hunks) {
    for (const line of lines) remaining -= line.spans?.length ?? 0;
    if (gap) {
      for (const line of gap.start) remaining -= line.spans?.length ?? 0;
      for (const line of gap.end) remaining -= line.spans?.length ?? 0;
    }
  }
  return remaining;
}

/** Diff checks apply to added text in this revision, including a recorded turn. */
function lintAddition(text: string, markdown: boolean): string | undefined {
  if (/^(?:<{7,}|>{7,}|\|{7,})(?: .*)?$/.test(text)) return 'Unresolved merge conflict marker';
  if (/^[\t ]* \t/.test(text)) return 'Space before a tab in indentation';
  if (/[ \t]$/.test(text) && !(markdown && /\S {2}$/.test(text))) return 'Trailing whitespace';
  return undefined;
}

export function reviewHunks(path: string, lines: readonly SessionChatChangeLine[], fallback: string,
  tokenize: ReviewTokenizer | undefined, gaps: readonly TaskReviewGap[] = [], spanBudget = WINDOW_SPANS): readonly DiffHunk[] {
  const markdown = /\.(?:md|mdx|markdown)$/i.test(path);
  const hunks: Array<DiffHunk & { lines: DiffLine[] }> = [];
  let previousGroup: string | undefined;
  let cursor = 0;
  const insertGap = ({ row, count, placement }: TaskReviewGap) => {
    hunks.push({ id: 'gap:' + row, heading: '', lines: [], gap: { row, placement, remaining: count, start: [], end: [] } });
  };
  for (const line of lines) {
    while (cursor < gaps.length && gaps[cursor]!.row < Number.parseInt(line.id, 10))
      insertGap(gaps[cursor++]!);
    // Turn IDs include their recorded hunk index. Git windows supply the @@ heading.
    const group = line.id.split(':', 1)[0];
    const heading = line.evidence ?? fallback;
    let hunk = hunks.at(-1);
    if (!hunk || hunk.heading !== heading || (line.id.includes(':') && group !== previousGroup)) {
      hunk = { id: line.id, heading, lines: [] };
      hunks.push(hunk);
    }
    previousGroup = group;
    const tokens = spanBudget > 0 ? tokenize?.(line.text) : undefined;
    const spans = tokens && tokens.length <= spanBudget ? tokens : undefined;
    // Charge the first rejected row too, or a small remainder keeps lexing every dense row.
    if (tokens) spanBudget -= tokens.length;
    // A clipped preview cannot establish the true end of a long line.
    const lint = line.kind === 'add' && line.text.length < 4000 ? lintAddition(line.text.replace(/\r$/, ''), markdown) : undefined;
    hunk.lines.push({ ...line, ...(lint ? { lint } : {}), ...(spans ? { spans } : {}) });
  }
  while (cursor < gaps.length) insertGap(gaps[cursor++]!);
  return hunks;
}
