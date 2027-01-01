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

export function diffReference(file: TaskReviewFile, comparison: TaskReviewComparison, revision: string,
  content: DiffFileContent, hunk: DiffHunk): TextReference | null {
  if (!shareableChange(file) || !/^[a-f0-9]{64}$/.test(revision) || content.rev !== revision ||
      content.fileId !== file.path || content.mode !== 'changes' || content.state !== 'ready' ||
      hunk.gap || !content.hunks?.includes(hunk)) return null;
  const old: number[] = [], current: number[] = [], lines: string[] = [];
  for (const line of hunk.lines) {
    if (line.kind === 'context') continue;
    const number = line.kind === 'del' ? line.oldNumber : line.newNumber;
    if (!number || !Number.isSafeInteger(number) || number < 1) return null;
    (line.kind === 'del' ? old : current).push(number);
    if (lines.length < 24) lines.push((line.kind === 'del' ? '-' : '+') + line.text);
  }
  if (!lines.length) return null;
  const sides = [old.length ? 'old ' + range(old) : '', current.length ? 'new ' + range(current) : ''].filter(Boolean);
  const path = file.oldPath ? file.oldPath + ' → ' + file.path : file.path;
  return { kind: 'diff', reference: 'Diff (' + comparison + ') ' + path + ' · ' + sides.join(', ') + '\nRevision ' + revision,
    excerpt: old.length + current.length <= 24 ? quoteCode(lines.join('\n')) : undefined };
}
