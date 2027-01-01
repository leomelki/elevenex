import type { TaskReviewComparison, TaskReviewFile } from '@elevenex/shared';
import type { DiffFileContent, DiffHunk } from '../../views';
import type { TextReference } from '../context/draft-context';
import { quoteCode } from '../context/reference-text';
import { safePath, sensitive } from './code-read';
import { lineRange, position, type SelectionRange } from './editor-commands';
import type { EditorDocument } from './editor-document';

function allowed(path: string): boolean {
  // Don't rewrite a real filename to escape a special chat marker.
  return safePath(path) && !sensitive(path) && !/[❶-❽\u2028\u2029]/u.test(path);
}

export function fileReference(doc: EditorDocument, line = 1, column = 1, readerSelection?: SelectionRange): TextReference | null {
  const { path } = doc.base();
  if (!allowed(path) || doc.saving() || doc.latest() || doc.needsCheck()) return null;
  const text = doc.text(), selection = doc.editing() ? doc.selection() : readerSelection ?? lineRange(text, line, column);
  if (!selection) return null;
  const { start, end } = selection;
  if (![start, end].every(n => Number.isSafeInteger(n) && n >= 0 && n <= text.length &&
      !/[\uDC00-\uDFFF]/u.test(text.charAt(n))) || end < start) return null;
  const first = position(text, start);
  let location = path + ':' + first.line + ':' + first.column;
  const selected = (doc.editing() || readerSelection) && end > start;
  if (selected) {
    const last = position(text, end);
    location += '–' + last.line + ':' + last.column + ' (end exclusive)';
  }
  return { kind: 'code', reference: 'File ' + location + (doc.dirty() ? ' (unsaved on phone)' : ''),
    excerpt: selected && end - start <= 1200 ? quoteCode(text.slice(start, end)) : undefined };
}

export function shareableChange(file: TaskReviewFile | undefined): boolean {
  return !!file && !file.binary && allowed(file.path) && (!file.oldPath || allowed(file.oldPath));
}

function range(numbers: number[]): string {
  const first = numbers[0], last = numbers.at(-1);
  return first === last ? String(first) : first + '–' + last;
}

export function changedRanges(hunk: DiffHunk) {
  if (hunk.gap) return null;
  const old: number[] = [], current: number[] = [];
  for (const line of hunk.lines) {
    if (line.kind === 'context') continue;
    const number = line.kind === 'del' ? line.oldNumber : line.newNumber;
    const side = line.kind === 'del' ? old : current;
    if (number === undefined || !Number.isSafeInteger(number) || number <= (side.at(-1) ?? 0)) return null;
    side.push(number);
  }
  return old.length || current.length ? { old, current } : null;
}

export function diffReference(file: TaskReviewFile, comparison: TaskReviewComparison, revision: string,
  content: DiffFileContent, hunk: DiffHunk): TextReference | null {
  if (!shareableChange(file) || !/^[a-f0-9]{64}$/.test(revision) || content.rev !== revision ||
      content.fileId !== file.path || content.mode !== 'changes' || content.state !== 'ready' ||
      !content.hunks?.includes(hunk)) return null;
  const ranges = changedRanges(hunk);
  if (!ranges) return null;
  const { old, current } = ranges;
  const sides = [old.length ? 'old ' + range(old) : '', current.length ? 'new ' + range(current) : ''].filter(Boolean);
  const path = file.oldPath ? file.oldPath + ' → ' + file.path : file.path;
  const excerpt = old.length + current.length <= 24 ? quoteCode(hunk.lines.filter(line => line.kind !== 'context')
    .map(line => (line.kind === 'del' ? '-' : '+') + line.text).join('\n')) : undefined;
  return { kind: 'diff', reference: 'Diff (' + comparison + ') ' + path + ' · ' + sides.join(', ') + '\nRevision ' + revision,
    excerpt };
}
