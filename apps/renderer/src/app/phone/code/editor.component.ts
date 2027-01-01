import {
  ChangeDetectionStrategy, Component, DestroyRef, ElementRef, afterRenderEffect, computed, inject, input, output, signal, untracked, viewChild,
} from '@angular/core';
import { IconComponent } from '../../ui';
import { PhoneWorkspace } from '../phone-workspace';
import { maxFileBytes, sensitive } from './code-read';
import { at, indent, insert, lineRange, matches, newLine, position, replaceEvery, wholeLines, type Edit, type SelectionRange } from './editor-commands';
import type { EditorDocument } from './editor-document';
import { SourceComponent } from './source.component';

type Panel = 'jump' | 'find' | 'replace' | 'select' | null;
const symbols = [
  ['(', ')'], ['[', ']'], ['{', '}'], ['<', '>'], ["'", "'"], ['"', '"'], ['\x60', '\x60'],
  [';'], [':'], ['='], ['=>'], ['/'], ['\\'], ['|'], ['&'], ['$'], ['_'], ['-'], ['+'], ['!'], ['?'], ['#'], ['@'], ['*'], ['.'], [','],
] as const;

@Component({
  selector: 'ex-phone-editor',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [IconComponent, SourceComponent],
  templateUrl: './editor.component.html',
  styleUrls: ['./code.component.css', './editor.component.css'],
  host: { '(keydown)': 'shortcut($event)', '[class.editing]': 'doc().editing()' },
})
export class EditorComponent {
  readonly doc = input.required<EditorDocument>();
  readonly line = input<number>();
  readonly column = input<number>();
  readonly checked = input(false);
  readonly writable = input(false);
  readonly canManage = input(false);
  readonly save = output<void>();
  readonly check = output<void>();
  readonly manage = output<SelectionRange | undefined>();
  protected readonly source = viewChild(SourceComponent);
  readonly folder = output<void>();
  readonly compare = output<void>();
  private readonly hub = inject(PhoneWorkspace);
  protected readonly memoryOnly = computed(() => !!this.hub.writing && sensitive(this.doc().base().path));
  private readonly editor = viewChild<ElementRef<HTMLTextAreaElement>>('editor');
  private readonly probe = viewChild<ElementRef<HTMLElement>>('probe');
  private readonly field = viewChild<ElementRef<HTMLInputElement>>('field');
  protected readonly reveal = !this.hub.nav.position(this.hub.nav.key());
  protected readonly maxLength = maxFileBytes;
  protected readonly symbols = symbols;
  protected readonly showSymbols = signal(false);
  protected readonly panel = signal<Panel>(null);
  protected readonly query = signal('');
  protected readonly replacement = signal('');
  protected readonly matchCase = signal(false);
  protected readonly jump = signal('');
  protected readonly note = signal('');
  readonly composing = signal(false);
  protected readonly place = computed(() => {
    const { start, end, direction } = this.doc().selection();
    return position(this.doc().text(), direction === 'backward' ? start : end);
  });
  protected readonly offsets = computed(() => matches(this.doc().text(), this.query(), this.matchCase()));
  protected readonly current = computed(() => {
    const { start, end } = this.doc().selection();
    return end - start === this.query().length ? this.offsets().indexOf(start) : -1;
  });
  private before?: SelectionRange;
  private composition?: SelectionRange;

  constructor() {
    // Some mobile keyboards never dispatch compositionend if the page becomes inert.
    inject(DestroyRef).onDestroy(() => {
      const field = this.editor()?.nativeElement;
      if (field && this.composing()) this.finishComposition(field);
    });
    afterRenderEffect(onCleanup => {
      const field = this.editor()?.nativeElement, doc = this.doc();
      if (!field) return;
      untracked(() => {
        const key = this.hub.nav.key();
        const jump = this.line();
        const location = jump && key !== doc.location ? lineRange(doc.text(), jump, this.column()) : undefined;
        if (location) doc.selection.set(location);
        doc.location = key;
        this.sync(false, !!location);
        if (!location) { field.scrollTop = doc.top; field.scrollLeft = doc.left; }
        if (this.hub.nav.route().screen === 'files' && !this.hub.nav.position(key)?.focus) field.focus({ preventScroll: true });
      });
      // The visual keyboard and rotation can shrink the editor after a jump.
      // Keep native selection and IME state intact while moving only the viewport.
      let width = field.clientWidth, height = field.clientHeight;
      const observer = new ResizeObserver(() => {
        if (width === field.clientWidth && height === field.clientHeight) return;
        width = field.clientWidth;
        height = field.clientHeight;
        if (!this.composing() && (this.panel() || document.activeElement === field)) this.revealCaret(field);
      });
      observer.observe(field);
      onCleanup(() => observer.disconnect());
    });
    afterRenderEffect(() => {
      const panel = this.panel(), field = this.field()?.nativeElement;
      if (panel && field) { field.focus(); field.select(); }
    });
  }

  focus(): void { this.editor()?.nativeElement.focus({ preventScroll: true }); }

  protected tools(next: Panel): void {
    const doc = this.doc(), range = doc.selection();
    this.note.set('');
    if (next === 'jump') this.jump.set(String(this.place().line));
    if (next === 'find' && range.start !== range.end && range.end - range.start <= 256) {
      const text = doc.text().slice(range.start, range.end);
      if (!text.includes('\n')) this.query.set(text);
    }
    this.panel.set(next);
    if (!next || next === 'select') this.focus();
  }

  protected navigate(event: KeyboardEvent, action: 'jump' | 'find'): void {
    if (event.key !== 'Enter' || event.isComposing) return;
    // Both actions transfer focus. Do not send the same Enter to the newly selected code.
    event.preventDefault();
    if (action === 'jump') this.go();
    else this.match(event.shiftKey);
  }

  protected go(): void {
    const numbers = /^(\d+)(?::(\d+))?$/.exec(this.jump().trim());
    const location = numbers && lineRange(this.doc().text(), Number(numbers[1]), Number(numbers[2] ?? 1));
    if (!location) { this.note.set('Enter an existing line or line:column.'); return; }
    this.doc().selection.set(location);
    this.tools(null);
    this.sync();
  }

  protected match(previous = false): void {
    const offsets = this.offsets(), count = offsets.length;
    this.note.set('');
    if (!count) { this.note.set('No matches.'); return; }
    const current = this.current(), start = this.doc().selection().start;
    const next = offsets.findIndex(offset => offset >= start);
    const index = current >= 0 ? (count + current + (previous ? -1 : 1)) % count :
      previous ? (next <= 0 ? count - 1 : next - 1) : Math.max(0, next);
    const offset = offsets[index]!;
    this.doc().selection.set(at(offset, offset + this.query().length));
    this.sync();
  }

  protected replace(all: boolean): void {
    const offsets = this.offsets();
    if (!offsets.length) return;
    if (!all && this.current() < 0) { this.match(); return; }
    const doc = this.doc();
    const edit = all ? replaceEvery(doc.text(), offsets, this.query().length, this.replacement(), maxFileBytes) :
      insert(doc.text(), doc.selection(), this.replacement());
    if (!edit || !this.apply(edit, false)) { this.note.set('Replacement exceeds the editor limit.'); return; }
    if (!all && this.offsets().length) this.match();
    this.note.set(all ? 'Replaced ' + offsets.length + '.' : 'Replaced 1.');
  }

  protected range(field: HTMLTextAreaElement): SelectionRange {
    return { start: field.selectionStart, end: field.selectionEnd, direction: field.selectionDirection };
  }

  protected select(field: HTMLTextAreaElement): void {
    if (!this.composing() && field.value === this.doc().text()) this.doc().selection.set(this.range(field));
  }

  protected scroll(field: HTMLTextAreaElement): void {
    this.doc().top = field.scrollTop;
    this.doc().left = field.scrollLeft;
  }

  protected beforeInput(event: Event, field: HTMLTextAreaElement): void {
    if (!(event instanceof InputEvent) || this.composing() || event.isComposing) return;
    this.before = this.range(field);
    if (!event.cancelable) return;
    if (event.inputType === 'historyUndo' || event.inputType === 'historyRedo') {
      event.preventDefault();
      this.history(event.inputType === 'historyRedo');
    } else if (event.inputType === 'insertLineBreak' || event.inputType === 'insertParagraph') {
      event.preventDefault();
      this.apply(newLine(field.value, this.before, this.doc().indent()));
    }
  }

  protected paste(event: ClipboardEvent, field: HTMLTextAreaElement): void {
    const value = event.clipboardData?.getData('text/plain');
    if (!value) return;
    const length = field.value.length - (field.selectionEnd - field.selectionStart);
    // maxlength on a native textarea would silently insert only the first part of the paste.
    if (value.includes('\0') || value.replace(/\r\n/g, '\n').length + length > maxFileBytes) {
      event.preventDefault();
      this.note.set('Paste canceled. Use text without NUL characters up to 512 KiB.');
    }
  }

  protected inputText(field: HTMLTextAreaElement, event: Event): void {
    const composing = this.composing() || event instanceof InputEvent && event.isComposing;
    // Keep composed text in the native field until it commits. Binding value mid-composition can close the IME.
    if (composing) return;
    this.note.set('');
    this.doc().update({ text: field.value, range: this.range(field) }, this.composition ?? this.before,
      event instanceof InputEvent && event.inputType === 'insertText');
    this.before = undefined;
    this.composition = undefined;
  }

  protected startComposition(field: HTMLTextAreaElement): void {
    this.composition = this.range(field);
    this.composing.set(true);
  }

  protected finishComposition(field: HTMLTextAreaElement): void {
    if (!this.composing()) return;
    this.composing.set(false);
    this.doc().update({ text: field.value, range: this.range(field) }, this.composition);
    this.before = undefined;
    this.composition = undefined;
  }

  protected history(redo: boolean): void {
    if (this.composing()) return;
    this.doc().history(redo);
    this.note.set('');
    this.sync();
  }

  protected tab(out: boolean): void {
    const doc = this.doc();
    this.apply(indent(doc.text(), doc.selection(), doc.indent(), out));
  }

  protected changeIndent(): void {
    this.doc().indent.update(unit => unit === '  ' ? '    ' : unit === '    ' ? '\t' : '  ');
    this.focus();
  }

  protected symbol(pair: readonly string[]): void {
    const doc = this.doc();
    this.apply(insert(doc.text(), doc.selection(), pair[0]!, pair[1]));
  }

  protected selectText(kind: 'lines' | 'all' | 'start' | 'end'): void {
    const doc = this.doc(), range = doc.selection();
    doc.selection.set(kind === 'all' ? at(0, doc.text().length) : kind === 'lines' ? wholeLines(doc.text(), range) :
      at(kind === 'start' ? range.start : range.end));
    this.sync();
  }

  protected shortcut(event: KeyboardEvent): void {
    if (event.isComposing || this.composing() || event.defaultPrevented) return;
    const field = this.editor()?.nativeElement;
    if (event.key === 'Escape' && this.panel()) { event.preventDefault(); this.tools(null); return; }
    if (!field || !(event.metaKey || event.ctrlKey) || event.altKey) return;
    const key = event.key.toLowerCase();
    if (key === 's') { event.preventDefault(); if (this.writable()) this.save.emit(); return; }
    if (event.target !== field) return;
    switch (key) {
      case 'z': this.history(event.shiftKey); break;
      case 'y': this.history(true); break;
      case 'f': this.tools('find'); break;
      case 'h': this.tools('replace'); break;
      case 'g': this.tools('jump'); break;
      case '[': this.tab(true); break;
      case ']': this.tab(false); break;
      default: return;
    }
    event.preventDefault();
  }

  private apply(edit: Edit, focus = true): boolean {
    if (this.composing() || edit.text.length > maxFileBytes) {
      this.note.set('The editor limit is 512 KiB.');
      return false;
    }
    this.note.set('');
    this.doc().update(edit);
    this.sync(focus);
    return true;
  }

  private sync(focus = true, reveal = true): void {
    const field = this.editor()?.nativeElement;
    if (!field) return;
    const doc = this.doc(), { start, end, direction } = doc.selection();
    if (field.value !== doc.text()) field.value = doc.text();
    if (focus) this.focus();
    field.setSelectionRange(start, end, direction);
    if (reveal) this.revealCaret(field);
  }

  private revealCaret(field: HTMLTextAreaElement): void {
    const probe = this.probe()?.nativeElement;
    if (!probe || !field.clientHeight) return;
    // Measure only explicit jumps, helpers and viewport changes.
    probe.textContent = field.value.slice(0, field.selectionStart);
    const marker = document.createElement('span');
    marker.textContent = '\u200B';
    probe.append(marker);
    const y = marker.offsetTop, x = marker.offsetLeft;
    const line = parseFloat(getComputedStyle(field).lineHeight);
    if (y < field.scrollTop || y + line > field.scrollTop + field.clientHeight) field.scrollTop = y - field.clientHeight / 3;
    if (x < field.scrollLeft || x + line > field.scrollLeft + field.clientWidth) field.scrollLeft = x - field.clientWidth / 3;
    probe.textContent = '';
  }
}
