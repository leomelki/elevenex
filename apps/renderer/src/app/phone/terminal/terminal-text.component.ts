import {
  ChangeDetectionStrategy, Component, DestroyRef, ElementRef, afterNextRender, computed, inject, input, output, resource, signal, viewChild,
} from '@angular/core';
import type { TaskTerminal } from '@elevenex/shared';
import type { IBuffer } from '@xterm/xterm';
import { ButtonComponent, IconComponent } from '../../ui';
import { PhoneWorkspace } from '../phone-workspace';
import { contextText, isCurrent, type TerminalPlace } from './terminal-actions';
import { reviewPaste } from './terminal-input';
import type { RunNotes } from './terminal-memory';

/** Freeze a bounded copy on demand. A stream update must not move selection under a finger. */
export function historyText(buffer: IBuffer): { text: string; clipped: boolean } {
  const lines: string[] = [];
  let length = 0, end = buffer.length, wrapped = false;
  for (; end > 0 && lines.length < 2000; end--) {
    const line = buffer.getLine(end - 1);
    if (!line) break;
    // A space at the end of a soft wrap belongs to the command.
    const value = (line.isWrapped || end === 1 ? '' : '\n') + line.translateToString(!wrapped);
    wrapped = line.isWrapped;
    if (length + value.length > 256_000) break;
    lines.push(value);
    length += value.length;
  }
  return { text: lines.reverse().join('').replace(/^\n|\n+$/g, ''), clipped: end > 0 };
}

@Component({
  selector: 'ex-phone-terminal-text',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ButtonComponent, IconComponent],
  templateUrl: './terminal-text.component.html',
  styleUrl: './terminal-text.component.css',
})
export class TerminalTextComponent {
  readonly mode = input.required<'history' | 'context' | 'paste'>();
  readonly target = input.required<TerminalPlace>();
  readonly row = input.required<TaskTerminal>();
  readonly history = input.required<ReturnType<typeof historyText>>();
  readonly notes = input.required<RunNotes>();
  readonly writable = input(false);
  readonly sharingChanged = input(false);
  readonly bracketed = input(false);
  readonly submitText = output<string>();
  readonly done = output<void>();
  private readonly hub = inject(PhoneWorkspace);
  private readonly destroyed = inject(DestroyRef);
  private readonly field = viewChild<ElementRef<HTMLTextAreaElement>>('outputField');
  private readonly generation = computed(() => this.row().generation);
  protected readonly feedback = signal('');
  protected readonly reading = signal(false);
  protected readonly composing = signal(false);
  protected readonly paste = computed(() => reviewPaste(this.notes().paste(), this.bracketed()));
  protected readonly context = resource({
    params: () => this.mode() === 'context' ? this.generation() : undefined,
    loader: ({ params, abortSignal }) => this.hub.connection.engine.request(this.target(), {
      kind: 'terminals', terminalId: this.row().id, generation: params, part: 'context',
    }, contextText, { signal: abortSignal, limit: 64 * 1024 }),
  });
  protected readonly text = computed(() => {
    if (this.mode() === 'history') return this.history().text;
    const context = this.context.value();
    return context?.ok ? context.value : '';
  });

  constructor() {
    afterNextRender(() => {
      const field = this.field()?.nativeElement;
      if (field && this.mode() === 'history') field.scrollTop = field.scrollHeight;
    });
  }

  protected edit(editor: HTMLTextAreaElement): void {
    const error = this.notes().save(editor.value);
    this.feedback.set(error);
    if (error) editor.value = this.notes().paste();
  }

  protected async copy(): Promise<void> {
    const field = this.field()?.nativeElement;
    if (!field) return;
    const selected = field.value.slice(field.selectionStart, field.selectionEnd);
    try {
      await navigator.clipboard.writeText(selected || field.value);
      if (!this.destroyed.destroyed) this.feedback.set(selected ? 'Selection copied.' : 'Output copied.');
    } catch {
      if (this.destroyed.destroyed) return;
      if (!selected) field.select();
      this.feedback.set('Use Copy in the system selection menu.');
    }
  }

  protected async read(): Promise<void> {
    if (this.notes().paste() || this.reading()) return;
    this.reading.set(true);
    try {
      const text = await navigator.clipboard.readText();
      if (this.destroyed.destroyed || this.notes().paste() || !isCurrent(this.hub, this.target())) return;
      if (!text) this.feedback.set('The clipboard has no text.');
      else this.feedback.set(this.notes().save(text));
    } catch {
      if (!this.destroyed.destroyed) this.feedback.set('Touch and hold the field to paste using the system menu.');
    } finally { this.reading.set(false); }
  }

  protected find(query: string): void {
    const field = this.field()?.nativeElement;
    if (!field || !query) return;
    const first = field.value.indexOf(query, field.selectionEnd);
    const start = first >= 0 ? first : field.value.indexOf(query);
    if (start < 0) { this.feedback.set('No match in this output.'); return; }
    this.feedback.set('');
    field.focus({ preventScroll: true });
    field.setSelectionRange(start, start + query.length);
    // wrap="off" keeps visual lines aligned with the copied text.
    const line = field.value.slice(0, start).split('\n').length - 1;
    field.scrollTop = Math.max(0, line * parseFloat(getComputedStyle(field).lineHeight) - field.clientHeight / 3);
  }
}
