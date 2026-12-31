import {
  ChangeDetectionStrategy, Component, DestroyRef, ElementRef, inject, input, output, signal, viewChild,
} from '@angular/core';
import { IconComponent } from '../../ui';
import { controlCode, terminalKey } from './terminal-input';

// Some Android keyboards send no delete event when the field is empty.
const anchor = '\u200b';

@Component({
  selector: 'ex-phone-terminal-keyboard',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [IconComponent],
  templateUrl: './terminal-keyboard.component.html',
  styleUrl: './terminal-keyboard.component.css',
})
export class TerminalKeyboardComponent {
  readonly applicationCursor = input(false);
  readonly receipt = input('');
  readonly typed = output<string>();
  readonly pasteText = output<string>();
  readonly interrupt = output<void>();
  readonly typing = output<boolean>();
  readonly problem = output<string>();
  protected readonly field = viewChild.required<ElementRef<HTMLTextAreaElement>>('entry');
  protected readonly ctrl = signal(false);
  protected readonly focused = signal(false);
  protected readonly composing = signal(false);
  protected readonly keys = [
    { key: 'Escape', label: 'Esc' }, { key: 'Control', label: 'Ctrl' }, { key: 'Tab', label: 'Tab' },
    { key: 'ArrowLeft', label: 'Left', icon: 'back' }, { key: 'ArrowUp', label: 'Up', icon: 'arrow-up' },
    { key: 'ArrowDown', label: 'Down', icon: 'arrow-down' }, { key: 'ArrowRight', label: 'Right', icon: 'forward' },
  ] as const;
  private committed?: string;
  private clearCommit?: ReturnType<typeof setTimeout>;

  constructor() {
    inject(DestroyRef).onDestroy(() => clearTimeout(this.clearCommit));
  }

  focus(): void { this.field().nativeElement.focus({ preventScroll: true }); }

  stop(): void {
    this.clear();
    this.field().nativeElement.blur();
  }

  protected clear(): void {
    if (this.focused()) this.typing.emit(false);
    this.focused.set(false);
    this.composing.set(false);
    this.ctrl.set(false);
    this.committed = undefined;
    clearTimeout(this.clearCommit);
    this.field().nativeElement.value = '';
  }

  protected arm(): void {
    this.focused.set(true);
    this.typing.emit(true);
    this.resetField();
  }

  protected accessory(key: string): void {
    if (this.composing()) return;
    if (key === 'Control') {
      this.focus();
      this.ctrl.update(value => !value);
      return;
    }
    const data = terminalKey({ key, metaKey: false, altKey: false, shiftKey: false, ctrlKey: false },
      this.applicationCursor(), this.ctrl());
    if (data) this.emit(data);
  }

  protected keydown(event: KeyboardEvent): void {
    if (!this.focused() || event.isComposing || this.composing() || event.keyCode === 229) return;
    this.committed = undefined;
    const data = terminalKey(event, this.applicationCursor(), this.ctrl());
    if (data === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    this.emit(data);
  }

  protected startComposition(): void {
    if (!this.focused()) return;
    this.committed = undefined;
    this.composing.set(true);
  }

  protected finishComposition(event: CompositionEvent): void {
    if (!this.focused() || !this.composing()) return;
    this.composing.set(false);
    this.resetField();
    if (!event.data) return;
    // Chromium commits before compositionend, other WebViews can fire a
    // second insert immediately after it. Only deliver this composition once.
    this.committed = event.data;
    clearTimeout(this.clearCommit);
    this.clearCommit = setTimeout(() => this.committed = undefined, 0);
    this.text(event.data);
  }

  protected before(event: Event): void {
    const input = event as InputEvent;
    if (!this.focused() || input.isComposing || this.composing() || !event.cancelable) return;
    if (input.inputType === 'deleteContentBackward' || input.inputType === 'deleteContentForward') {
      event.preventDefault();
      this.accessory(input.inputType === 'deleteContentBackward' ? 'Backspace' : 'Delete');
    } else if (input.inputType === 'insertParagraph' || input.inputType === 'insertLineBreak') {
      event.preventDefault();
      this.accessory('Enter');
    }
  }

  protected changed(event: Event): void {
    const input = event as InputEvent;
    if (!this.focused() || input.isComposing || this.composing()) return;
    const field = this.field().nativeElement;
    const value = input.data ?? field.value.replace(anchor, '');
    this.resetField();
    if (input.inputType === 'insertFromComposition' || value === this.committed) return;
    switch (input.inputType) {
      case 'deleteContentBackward': this.accessory('Backspace'); break;
      case 'deleteContentForward': this.accessory('Delete'); break;
      case 'insertParagraph':
      case 'insertLineBreak': this.accessory('Enter'); break;
      case 'insertText':
      case 'insertCompositionText': this.text(value); break;
      default: if (value) this.pasteText.emit(value);
    }
  }

  protected paste(event: ClipboardEvent): void {
    event.preventDefault();
    if (this.focused()) this.pasteText.emit(event.clipboardData?.getData('text/plain') ?? '');
  }

  private text(text: string): void {
    if (!text) return;
    if (/[\p{Cc}\p{Cs}]/u.test(text)) {
      this.pasteText.emit(text);
      return;
    }
    const data = this.ctrl() ? controlCode(text) : text;
    if (data === undefined) {
      this.ctrl.set(false);
      this.problem.emit('Ctrl needs a single letter or control key. No text sent.');
    } else this.emit(data);
  }

  private emit(data: string): void {
    this.ctrl.set(false);
    if (data === '\x03') this.interrupt.emit();
    else this.typed.emit(data);
  }

  private resetField(): void {
    const field = this.field().nativeElement;
    field.value = anchor;
    field.setSelectionRange(1, 1);
  }
}
