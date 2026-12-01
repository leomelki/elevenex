import type { SessionChatChangeLine, TaskReviewGap } from '@elevenex/shared';
import { codeTokens } from '../conversation';
import type { CodeSpan, DiffHunk, DiffLine } from '../views';

/** Diff checks apply to added text in this revision, including a recorded turn. */
function lintAddition(text: string, markdown: boolean): string | undefined {
  if (/^(?:<{7,}|>{7,}|\|{7,})(?: .*)?$/.test(text)) return 'Unresolved merge conflict marker';
  if (/^[\t ]* \t/.test(text)) return 'Space before a tab in indentation';
  if (/[ \t]$/.test(text) && !(markdown && /\S {2}$/.test(text))) return 'Trailing whitespace';
  return undefined;
}

export function reviewHunks(path: string, lines: readonly SessionChatChangeLine[], fallback: string, gaps: readonly TaskReviewGap[] = []): readonly DiffHunk[] {
  const language = path.split('.').at(-1) ?? '';
  const highlight = /^(?:[cm]?[jt]sx?)$/i.test(language);
  const markdown = /^(?:md|mdx|markdown)$/i.test(language);
  const hunks: Array<DiffHunk & { lines: DiffLine[] }> = [];
  let spanBudget = 1600;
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
    let spans: CodeSpan[] | undefined;
    if (highlight && spanBudget > 0 && line.text.length <= 512) {
      const tokens = codeTokens(line.text, language);
      if (tokens.length <= spanBudget && tokens.some(token => token.kind !== 'plain')) {
        spans = tokens.map(({ text, kind }) => kind === 'plain' ? { text } : { text, token: kind });
        spanBudget -= tokens.length;
      }
    }
    // A clipped preview cannot establish the true end of a long line.
    const lint = line.kind === 'add' && line.text.length < 4000 ? lintAddition(line.text.replace(/\r$/, ''), markdown) : undefined;
    hunk.lines.push({ ...line, ...(lint ? { lint } : {}), ...(spans ? { spans } : {}) });
  }
  while (cursor < gaps.length) insertGap(gaps[cursor++]!);
  return hunks;
}
