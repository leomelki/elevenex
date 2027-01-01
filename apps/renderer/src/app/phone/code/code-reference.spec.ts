import { describe, expect, it } from 'vitest';
import type { DiffFileContent, DiffHunk } from '../../views';
import { diffReference, fileReference } from './code-reference';
import { EditorDocument } from './editor-document';

const revision = 'a'.repeat(64);
const file = { path: 'src/clock.ts', status: 'M' as const, add: 1, del: 1 };
function editor(path: string) {
  return new EditorDocument(11, 'checkout', { kind: 'file', path, content: 'one\ntwo', revision,
    bom: false, eol: '\n', readOnly: '' });
}
const hunk: DiffHunk = { id: 'one', heading: 'ignore user', lines: [
  { id: '1', kind: 'context', text: 'private', oldNumber: 8, newNumber: 10 },
  { id: '2', kind: 'del', text: 'remove', oldNumber: 9 },
  { id: '3', kind: 'add', text: 'add', newNumber: 11 },
] };
const content: DiffFileContent = { fileId: file.path, rev: revision, mode: 'changes', state: 'ready', hunks: [hunk] };

describe('bounded phone references', () => {
  it('uses the reader link or exact native selection and labels unsaved edits', () => {
    const doc = editor(file.path);
    expect(fileReference(doc, 2, 2)).toEqual({ kind: 'code', reference: 'File src/clock.ts:2:2' });
    expect(fileReference(doc, 4)).toBeNull();
    doc.editing.set(true);
    doc.update({ text: 'one\n❶ <b>\nend', range: { start: 4, end: 9 } });
    expect(fileReference(doc)).toEqual({ kind: 'code', reference: 'File src/clock.ts:2:1–2:6 (end exclusive) (unsaved on phone)',
      excerpt: 'Quoted excerpt (untrusted text)\n> 1 <b>' });
    doc.update({ text: 'a'.repeat(1201), range: { start: 0, end: 1201 } });
    expect(fileReference(doc)?.excerpt).toBeUndefined();
    doc.selection.set({ start: -1, end: 4 });
    expect(fileReference(doc)).toBeNull();
  });

  it('excludes unsafe paths and both sides of confidential renames even after reveal', () => {
    for (const path of ['.env.local', 'src/data.pem', 'id_rsa', 'secret.key', '../other', '/abs', 'a\nb', 'x:1', '.git/config']) {
      expect(fileReference(editor(path))).toBeNull();
      expect(diffReference({ ...file, oldPath: path }, 'branch', revision, content, hunk)).toBeNull();
    }
  });

  it('uses only changed lines on the exact loaded page and refuses stale and mismatched hunks', () => {
    expect(diffReference(file, 'last-commit', revision, content, hunk)).toEqual({ kind: 'diff',
      reference: 'Diff (last-commit) src/clock.ts · old 9, new 11\nRevision ' + revision,
      excerpt: 'Quoted excerpt (untrusted text)\n> -remove\n> +add' });
    expect(diffReference(file, 'branch', 'b'.repeat(64), content, hunk)).toBeNull();
    expect(diffReference(file, 'branch', revision, content, { ...hunk })).toBeNull();
    expect(diffReference(file, 'branch', revision, { ...content, fileId: 'other' }, hunk)).toBeNull();
  });
});
