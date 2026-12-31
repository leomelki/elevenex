import { describe, expect, it, vi } from 'vitest';
import { HttpClient } from '../../backend/http/client';
import { PhoneEngine } from '../host/phone-engine';
import { CodeSession } from './code-session';
import type { TextFile } from './code-read';
import { at, firstDifference, indent, insert, lineRange, matches, newLine, position, replaceEvery, wholeLines } from './editor-commands';
import { EditorDocument } from './editor-document';
import { watchEditor } from './file-watch';

const scope = { id: 'tab', environment: { kind: 'local' as const } };
const target = { scopeId: scope.id, taskId: 7, identity: 'c'.repeat(64) };
const source: TextFile = { kind: 'file', path: 'code.ts', revision: '1'.repeat(64), content: 'first\nsecond\n',
  bom: false, eol: '\n', readOnly: '' };

function editor(request: typeof fetch) {
  const client = new HttpClient({ baseUrl: () => '/phone/tab', fetch: request });
  client.select(scope);
  const engine = new PhoneEngine(client);
  engine.select(scope.id);
  const doc = new EditorDocument(target.taskId, target.identity, source);
  doc.update(insert(doc.text(), at(0), 'my '));
  return { doc, engine, client };
}

describe('phone editor commands', () => {
  it('uses native UTF-16 offsets, selects whole lines and refuses unavailable line links', () => {
    const text = 'one\n🪐beta\n';
    expect(lineRange(text, 2, 3)).toEqual(at(6, 10));
    expect(lineRange(text, 2, 2)).toBeUndefined();
    expect(position(text, 6)).toEqual({ line: 2, column: 3 });
    expect(lineRange(text, 3)).toEqual(at(text.length));
    expect(lineRange(text, 1, 6)).toBeUndefined();
    expect(lineRange(text, Number.MAX_SAFE_INTEGER)).toBeUndefined();
    expect(wholeLines(text, at(2, 4))).toEqual(at(0, 4));
    expect(wholeLines(text, at(4))).toEqual(at(4, text.length));
    expect(firstDifference(text, text)).toBeUndefined();
    expect(firstDifference(text, text + 'changed')).toBe(3);
    expect(firstDifference(text, text.replace('beta', 'gamma'))).toBe(2);
  });

  it('indents selected lines only and inserts pairs and autoindented newlines as single edits', () => {
    const indented = indent('one\ntwo\nthree', at(0, 8), '  ');
    expect(indented.text).toBe('  one\n  two\nthree');
    expect(indent(indented.text, indented.range, '  ', true).text).toBe('one\ntwo\nthree');
    expect(indent('\t  word', at(0), '  ', true).text).toBe('  word');
    expect(insert('value', at(0, 5), '(', ')')).toEqual({ text: '(value)', range: at(1, 6) });
    expect(newLine('  {}', at(3), '  ')).toEqual({ text: '  {\n    \n  }', range: at(8) });
  });

  it('treats search text and replacement dollars literally and bounds replacement expansion', () => {
    const text = 'a.*A.*a.*';
    expect(matches(text, 'a.*', true)).toEqual([0, 6]);
    const offsets = matches(text, 'a.*', false);
    expect(offsets).toEqual([0, 3, 6]);
    expect(replaceEvery(text, offsets, 3, '$&', 6)?.text).toBe('$&$&$&');
    expect(replaceEvery(text, offsets, 3, 'long', 10)).toBeNull();
    expect(matches(text, '', false)).toEqual([]);
  });

  it('undoes to the original selection, redoes and drops the redo branch after new input', () => {
    const doc = new EditorDocument(target.taskId, target.identity, source);
    doc.selection.set(at(0, 5));
    doc.update(insert(doc.text(), doc.selection(), 'edited'));
    doc.history(false);
    expect(doc.selection()).toEqual(at(0, 5));
    expect(doc.dirty()).toBe(false);
    doc.history(true);
    expect(doc.text()).toBe('edited\nsecond\n');
    doc.history(false);
    doc.update(insert(doc.text(), doc.selection(), 'other'));
    expect(doc.canRedo()).toBe(false);
    expect(doc.dirty()).toBe(true);
  });
});

describe('revision-checked phone documents', () => {
  it('commits only the submitted snapshot and preserves typing during a delayed save', async () => {
    let finish!: (value: Response) => void;
    const fetch = vi.fn<typeof globalThis.fetch>(() => new Promise(resolve => finish = resolve));
    const { doc, engine } = editor(fetch);
    const sent = doc.text(), save = doc.save(engine, target);
    doc.update(insert(doc.text(), at(0), 'later '));
    await doc.save(engine, target);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body))).toEqual({
      identity: target.identity, path: '/code.ts', revision: source.revision, content: btoa(sent),
    });
    finish(Response.json({ revision: '2'.repeat(64) }));
    await save;
    expect(doc.base()).toMatchObject({ content: sent, revision: '2'.repeat(64) });
    expect(doc.text()).toBe('later ' + sent);
    expect(doc.dirty()).toBe(true);
  });

  it('preserves both versions after a conflict until an explicit choice and a fresh save', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({ code: 'file-conflict',
      message: 'File changed' }, { status: 409 })).mockResolvedValueOnce(Response.json({ revision: '3'.repeat(64) }));
    const { doc, engine } = editor(fetch);
    await doc.save(engine, target);
    expect(doc.needsCheck()).toBe(true);
    await doc.save(engine, target);
    const next = { ...source, revision: '2'.repeat(64), content: 'disk' };
    doc.reconcile(next);
    await doc.save(engine, target);
    expect(doc.latest()).toEqual(next);
    expect(doc.text()).toBe('my ' + source.content);
    doc.keepDraft();
    expect(fetch).toHaveBeenCalledTimes(1);
    await doc.save(engine, target);
    expect(JSON.parse(String(fetch.mock.calls[1]![1]?.body)).revision).toBe(next.revision);
    expect(doc.dirty()).toBe(false);
    expect(doc.base().revision).toBe('3'.repeat(64));
  });

  it('reconciles an unconfirmed save by content across lease loss without replaying it', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json({ accepted: false }));
    const { doc, engine } = editor(fetch);
    const snapshot = doc.text();
    await doc.save(engine, target);
    doc.update(insert(doc.text(), at(0), 'more '));
    await doc.save(engine, target);
    expect(doc.needsCheck()).toBe(true);
    doc.reconcile({ ...source, content: snapshot, revision: '5'.repeat(64) });
    expect(doc.needsCheck()).toBe(false);
    expect(doc.latest()).toBeNull();
    expect(doc.dirty()).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('never applies a retained draft to a different task or replacement checkout', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const { engine } = editor(fetch), state = new CodeSession();
    const open = () => new EditorDocument(7, target.identity, source);
    const original = state.open(target, source, open)!;
    original.update(insert(source.content, at(0), 'draft'));
    const other = { ...target, taskId: 8 }, moved = { ...target, identity: 'e'.repeat(64) };
    expect(state.open(other, source, () => new EditorDocument(8, target.identity, source))?.text()).toBe(source.content);
    expect(state.open(moved, source, open)).toBe(original);
    await original.save(engine, other);
    await original.save(engine, moved);
    expect(fetch).not.toHaveBeenCalled();
    expect(state.open({ ...target, scopeId: 'resumed' }, source, open)?.text()).toBe('draft' + source.content);
  });

  it('distinguishes a missing save receipt with the old bytes still on disk from a confirmed edit', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ accepted: false }));
    const { doc, engine } = editor(fetch);
    await doc.save(engine, target);
    doc.reconcile(source);
    expect(doc.notice()).toContain('wasn’t found');
    expect(doc.dirty()).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    doc.reconcile({ ...source, readOnly: 'Locked.' });
    await doc.save(engine, target);
    expect(doc.editing()).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('observes only the current directory and stops a visible editor watch without replacing local edits', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    try {
      const fetch = vi.fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(Response.json({ sequence: 10, paths: ['/other'], reset: false }))
        .mockResolvedValueOnce(Response.json({ sequence: 11, paths: ['/'], reset: false }))
        .mockResolvedValueOnce(Response.json({ type: 1, size: 7 }))
        .mockResolvedValueOnce(Response.json({ revision: 'd'.repeat(64), content: btoa('outside') }));
      const { engine, doc } = editor(fetch);
      let active = true;
      const failed = vi.fn();
      watchEditor(engine, target, doc, controller.signal, () => active, failed);
      await vi.advanceTimersByTimeAsync(5000);
      expect(fetch).toHaveBeenCalledTimes(1);
      active = false;
      await vi.advanceTimersByTimeAsync(5000);
      expect(fetch).toHaveBeenCalledTimes(1);
      active = true;
      await vi.advanceTimersByTimeAsync(5000);
      expect(JSON.parse(String(fetch.mock.calls[1]![1]?.body)).after).toBe(10);
      expect(doc.latest()?.content).toBe('outside');
      expect(doc.text()).toBe('my ' + source.content);
      controller.abort();
      await vi.advanceTimersByTimeAsync(10000);
      expect(fetch).toHaveBeenCalledTimes(4);
      expect(failed).not.toHaveBeenCalled();
    } finally { controller.abort(); vi.useRealTimers(); }
  });

  it('keeps unsaved documents pinned even when the editor budget is full', () => {
    const session = new CodeSession();
    for (let i = 0; i < 12; i++) {
      const file = { ...source, path: i + '.ts' };
      const doc = session.open(target, file, file => new EditorDocument(7, target.identity, file))!;
      doc.update(insert(file.content, at(0), 'change'));
    }
    expect(session.open(target, source, file => new EditorDocument(7, target.identity, file))).toBeNull();
    expect(session.unsaved()).toHaveLength(12);
    expect(session.find(7, '0.ts')?.text()).toBe('change' + source.content);
  });
});
