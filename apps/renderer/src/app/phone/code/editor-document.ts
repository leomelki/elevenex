import { computed, signal } from '@angular/core';
import type { BackendResult } from '@elevenex/shared';
import { object } from '../../backend/http/workspace-values';
import type { PhoneEngine } from '../host/phone-engine';
import { encodeFile, maxFileBytes, revision, type Checkout, type FileWorkspace, type TextFile } from './code-read';
import { uncertain } from './code-session';
import { at, type Edit, type SelectionRange } from './editor-commands';

interface Change {
  start: number;
  removed: string;
  added: string;
  before: SelectionRange;
  after: SelectionRange;
}

/** Store only the changed range. A long document must not cost a copy per keystroke. */
function change(before: Edit, after: Edit): Change {
  let start = 0, left = before.text.length, right = after.text.length;
  while (start < left && start < right && before.text[start] === after.text[start]) start++;
  while (left > start && right > start && before.text[left - 1] === after.text[right - 1]) { left--; right--; }
  return { start, removed: before.text.slice(start, left), added: after.text.slice(start, right),
    before: before.range, after: after.range };
}

export class EditorDocument {
  readonly base;
  readonly text;
  readonly selection = signal<SelectionRange>(at(0));
  private readonly withoutBase = signal(false);
  readonly dirty = computed(() => this.withoutBase() || this.text() !== this.base().content);
  readonly wrapping = signal(true);
  readonly editing = signal(false);
  readonly latest = signal<TextFile | null>(null);
  readonly problem = signal('');
  readonly notice = signal('');
  readonly saving = signal(false);
  readonly needsCheck = signal(false);
  readonly unsaved = computed(() => this.dirty() || this.saving() || this.needsCheck() || !!this.latest());
  readonly canUndo = signal(false);
  readonly canRedo = signal(false);
  readonly indent = signal('  ');
  top = 0;
  left = 0;
  location?: string;
  private readonly undoStack: Change[] = [];
  private readonly redoStack: Change[] = [];
  private typedAt = 0;
  private unconfirmed?: string;

  constructor(readonly taskId: number, readonly identity: string, file: TextFile,
    readonly workspace?: FileWorkspace, private readonly changed?: (doc: EditorDocument) => void) {
    this.base = signal(file);
    this.text = signal(file.content);
    const indentation = /^(?:\t| {2,})/m.exec(file.content)?.[0];
    if (indentation) this.indent.set(indentation === '\t' ? '\t' : indentation.length % 4 === 0 ? '    ' : '  ');
  }

  matches(target: Checkout): boolean {
    const workspace = this.workspace;
    return target.identity === this.identity && target.taskId === this.taskId && (!workspace ||
      workspace.projectId === target.workspace?.projectId && workspace.repoId === target.workspace.repoId &&
      workspace.branchName === target.workspace.branchName);
  }

  /** The device has only the edited text and original revision. Even an empty
   * buffer is an edit until a fresh read supplies an authoritative baseline. */
  restore(text: string): void {
    this.text.set(text);
    this.withoutBase.set(true);
    this.needsCheck.set(true);
    this.editing.set(true);
    this.notice.set('Restored on this phone. Only Save changes the file on the computer.');
  }

  update(edit: Edit, before = this.selection(), typing = false): void {
    const text = this.text();
    this.selection.set(edit.range);
    if (edit.text === text) return;
    const delta = change({ text, range: before }, edit);
    const last = this.undoStack.at(-1), now = Date.now();
    if (last && typing && now - this.typedAt < 800 && !delta.removed && !last.removed &&
        delta.start === last.start + last.added.length && !/\s/.test(delta.added)) {
      last.added += delta.added;
      last.after = edit.range;
    } else this.undoStack.push(delta);
    this.typedAt = typing ? now : 0;
    this.redoStack.length = 0;
    let retained = 0;
    for (let i = this.undoStack.length - 1; i >= 0; i--) {
      const item = this.undoStack[i]!;
      retained += item.added.length + item.removed.length;
      if (retained > 2 * maxFileBytes || this.undoStack.length - i > 150) {
        this.undoStack.splice(0, i + 1);
        break;
      }
    }
    this.text.set(edit.text);
    this.canUndo.set(!!this.undoStack.length);
    this.canRedo.set(false);
    this.changed?.(this);
  }

  history(redo: boolean): void {
    const item = (redo ? this.redoStack : this.undoStack).pop();
    if (!item) return;
    const from = redo ? item.removed : item.added, to = redo ? item.added : item.removed;
    this.text.update(text => text.slice(0, item.start) + to + text.slice(item.start + from.length));
    this.selection.set(redo ? item.after : item.before);
    (redo ? this.undoStack : this.redoStack).push(item);
    this.typedAt = 0;
    this.canUndo.set(!!this.undoStack.length);
    this.canRedo.set(!!this.redoStack.length);
    this.changed?.(this);
  }

  /** A read can confirm the snapshot that was sent even if typing continued during the save. */
  reconcile(file: TextFile, active = false): void {
    if (file.path !== this.base().path || this.saving()) return;
    const previous = this.base(), pending = this.unconfirmed;
    this.unconfirmed = undefined;
    this.needsCheck.set(false);
    this.problem.set('');
    const confirmed = pending !== undefined && pending === file.content && file.bom === previous.bom &&
      (file.eol === previous.eol || !pending.includes('\n'));
    if (file.readOnly && file.content !== this.text() && this.dirty()) {
      // Keep the draft's writable encoding for Save a copy after a permissions change.
      this.latest.set(file);
    } else if (file.revision === previous.revision || file.content === this.text() || confirmed) {
      this.base.set(file);
      this.withoutBase.set(false);
      this.latest.set(null);
      if (file.readOnly) this.editing.set(false);
      if (pending !== undefined) this.notice.set(confirmed ? 'Checked disk. The submitted version was saved.' :
        'The submitted version wasn’t found on disk. Check your draft before saving again.');
    } else if (active || this.dirty() || this.latest()) this.latest.set(file);
    else this.useDisk(file);
    this.changed?.(this);
  }

  useDisk(file: TextFile): void {
    this.base.set(file);
    this.withoutBase.set(false);
    this.latest.set(null);
    this.update({ text: file.content, range: at(Math.min(this.selection().start, file.content.length)) });
    this.problem.set('');
    this.notice.set('');
    if (file.readOnly) this.editing.set(false);
    this.changed?.(this);
  }

  /** Only following explicit comparison. This updates the baseline, never writes. */
  keepDraft(): void {
    const disk = this.latest();
    if (!disk || disk.readOnly) return;
    this.base.set(disk);
    this.withoutBase.set(false);
    this.latest.set(null);
    this.problem.set('');
    this.notice.set('Saving will replace the disk version you reviewed.');
    this.changed?.(this);
  }

  async save(engine: PhoneEngine, target: Checkout, current = () => true): Promise<void> {
    const base = this.base(), content = this.text();
    if (!this.matches(target) || this.saving() ||
        this.latest() || this.needsCheck() || base.readOnly || !this.dirty()) return;
    const encoded = encodeFile(base, content);
    if (encoded === null) {
      this.problem.set('Use valid UTF-8 text without NUL characters, up to 512 KiB including line endings.');
      return;
    }
    this.saving.set(true);
    this.problem.set('');
    this.notice.set('');
    this.typedAt = 0;
    let result: BackendResult<string>;
    try {
      result = await engine.request(target, { kind: 'code', operation: 'write', body: {
        identity: target.identity, path: '/' + base.path, content: encoded, revision: base.revision,
      } }, value => revision(object(value)['revision']));
    } catch {
      result = { ok: false, error: { code: 'outcome-unknown', message: 'Save not confirmed.' } };
    }
    this.saving.set(false);
    if (!current()) {
      this.needsCheck.set(true);
      this.problem.set('The workspace changed. Check disk before saving again.');
      return;
    }
    if (result.ok) {
      this.base.set({ ...base, revision: result.value, content });
      this.changed?.(this);
      return;
    }
    const error = result.error;
    const unknown = uncertain(error);
    if (unknown) this.unconfirmed = content;
    this.needsCheck.set(unknown || error.status === 409 || error.status === 404);
    this.problem.set(unknown ? 'Save not confirmed. Check the file on the computer before saving again.' : error.message);
  }
}
