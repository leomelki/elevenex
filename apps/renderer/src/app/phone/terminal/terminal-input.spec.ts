import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { reviewPaste, terminalKey } from './terminal-input';
import { TerminalKeyboardComponent } from './terminal-keyboard.component';

function keyboard() {
  const component = TestBed.createComponent(TerminalKeyboardComponent);
  component.detectChanges();
  const element: HTMLElement = component.nativeElement;
  const field = element.querySelector('textarea')!;
  const sent: string[] = [], pastes: string[] = [], interrupt = vi.fn();
  component.componentInstance.typed.subscribe(text => sent.push(text));
  component.componentInstance.pasteText.subscribe(text => pastes.push(text));
  component.componentInstance.interrupt.subscribe(interrupt);
  const event = (type: string, inputType: string, data: string | null, composing = false) =>
    field.dispatchEvent(new InputEvent(type, { inputType, data, bubbles: true, isComposing: composing, cancelable: true }));
  const key = (name: string, args: KeyboardEventInit = {}) =>
    field.dispatchEvent(new KeyboardEvent('keydown', { key: name, cancelable: true, bubbles: true, ...args }));
  const press = (key: string) => element.querySelector<HTMLButtonElement>('button[aria-label=' + key + ']')!.click();
  field.focus();
  return { component, field, event, key, press, sent, pastes, interrupt };
}

afterEach(() => TestBed.resetTestingModule());

describe('terminal typing', () => {
  it('commits IME once, never sends unfinished text on blur and ignores composition returns', () => {
    const { field, event, sent, key } = keyboard();
    field.dispatchEvent(new CompositionEvent('compositionstart'));
    event('input', 'insertCompositionText', 'tou', true);
    key('Enter', { isComposing: true });
    expect(sent).toEqual([]);
    field.dispatchEvent(new CompositionEvent('compositionend', { data: '東京' }));
    event('input', 'insertText', '東京');
    expect(sent).toEqual(['東京']);
    expect(field.value).not.toContain('東京');
    field.dispatchEvent(new CompositionEvent('compositionstart'));
    field.blur();
    field.dispatchEvent(new CompositionEvent('compositionend', { data: 'wrong' }));
    event('input', 'insertText', 'lost focus');
    expect(sent).toEqual(['東京']);
    expect(field.value).toBe('');
  });

  it('supports hardware arrows, soft delete and Return, one-shot Ctrl, and keeps Escape inside the terminal', () => {
    const { field, event, key, press, sent, component, interrupt } = keyboard();
    expect(key('Escape')).toBe(false);
    expect(document.activeElement).toBe(field);
    expect(key('Tab')).toBe(false);
    expect(key('Tab', { shiftKey: true })).toBe(true);
    key('ArrowLeft');
    key('Backspace');
    key('l', { ctrlKey: true });
    key('a');
    event('input', 'insertText', 'a');
    expect(event('beforeinput', 'deleteContentBackward', null)).toBe(false);
    expect(event('beforeinput', 'insertLineBreak', null)).toBe(false);
    event('input', 'insertText', '🐚');
    press('Control');
    event('input', 'insertText', 'u');
    event('input', 'insertText', 'v');
    component.componentRef.setInput('applicationCursor', true);
    component.detectChanges();
    press('ArrowUp');
    key('c', { ctrlKey: true });
    expect(interrupt).toHaveBeenCalledOnce();
    expect(sent).toEqual(['\x1b', '\t', '\x1b[D', '\x7f', '\x0c', 'a', '\x7f', '\r', '🐚', '\x15', 'v', '\x1bOA']);
    press('Control');
    field.blur();
    field.focus();
    event('input', 'insertText', 'x');
    expect(sent.at(-1)).toBe('x');
  });

  it('routes native pastes, drops and multiline dictation through review without sending', () => {
    const { field, event, key, sent, pastes } = keyboard();
    expect(key('v', { ctrlKey: true })).toBe(true);
    const paste = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(paste, 'clipboardData', { value: { getData: () => 'pwd\n' } });
    expect(field.dispatchEvent(paste)).toBe(false);
    event('input', 'insertFromPaste', 'whoami');
    event('input', 'insertText', 'line one\nline two');
    event('input', 'insertFromDrop', 'hello');
    expect(sent).toEqual([]);
    expect(pastes).toEqual(['pwd\n', 'whoami', 'line one\nline two', 'hello']);
  });

  it('preserves line endings deliberately, respects paste mode and rejects encoded terminators and oversize data', () => {
    expect(reviewPaste('a\r\nb\n', false)).toMatchObject({ keys: 'a\rb\r', endsLine: true, lines: 3 });
    expect(reviewPaste('a\nb', true).keys).toBe('\x1b[200~a\rb\x1b[201~');
    for (const data of ['\x1b[201~\r', '\u009b201~', '\u202e', '\u200b', '\u2028', '\0', 'x\ud800', '\x7f']) {
      expect(reviewPaste(data, true).keys).toBe('');
    }
    expect(reviewPaste('é'.repeat(32768), false).error).toBe('');
    expect(reviewPaste('é'.repeat(32768), true).error).toContain('64 KiB');
    expect(reviewPaste('', true).keys).toBe('');
  });

  it('leaves international text composition to the native field and respects terminal modes', () => {
    const event = { key: 'q', ctrlKey: true, altKey: true, shiftKey: false, metaKey: false };
    expect(terminalKey(event, true, false)).toBeUndefined();
    expect(terminalKey({ ...event, key: 'ArrowDown', altKey: false }, false, false)).toBe('\x1b[1;5B');
    expect(terminalKey({ ...event, key: 'Delete', altKey: false, ctrlKey: false }, true, false)).toBe('\x1b[3~');
  });
});
