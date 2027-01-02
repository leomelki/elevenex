import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TypingGuardService } from './typing-guard.service';

describe('keys typed into a field that went away', () => {
  const shortcut = vi.fn(), cleanup: (() => void)[] = [];
  let now = 1000;
  const add = <T extends HTMLElement>(element: T) => { document.body.append(element); cleanup.push(() => element.remove()); return element; };
  /** One key wherever the focus is, as the keyboard sends it. */
  const press = (key: string, more: KeyboardEventInit = {}, after = 60) => {
    now += after;
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, composed: true, ...more });
    Object.defineProperty(event, 'timeStamp', { value: now });
    (document.activeElement ?? document.body).dispatchEvent(event);
    return event;
  };
  beforeEach(() => {
    now = 1000; shortcut.mockClear();
    TestBed.inject(TypingGuardService);
    window.addEventListener('keydown', shortcut); cleanup.push(() => window.removeEventListener('keydown', shortcut));
  });
  afterEach(() => { for (const stop of cleanup.splice(0)) stop(); TestBed.resetTestingModule(); });
  /** Somebody writes, and the field is gone in the middle of a word. */
  const writing = () => { const field = add(document.createElement('textarea')); field.focus(); press('s'); press('i'); shortcut.mockClear(); return field; };

  it('press nothing for a moment, however long somebody writes on', () => {
    writing().remove();
    for (const key of 'ngle n, and l') expect(press(key, {}, 200).defaultPrevented).toBe(true);
    press('Enter'); press('Backspace');
    expect(shortcut).not.toHaveBeenCalled();
    press('n', {}, 1100);
    expect(shortcut).toHaveBeenCalledOnce();
  });

  it('go back to the field if it was closed only for a moment', () => {
    const field = writing();
    field.blur(); field.disabled = true;
    expect(press('n').defaultPrevented).toBe(true);
    field.disabled = false;
    // The browser writes the letter where the focus is after this.
    expect(press('g').defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(field); expect(shortcut).not.toHaveBeenCalled();
  });

  it('never press a control that the app gave the focus to', () => {
    const button = add(document.createElement('button'));
    writing().remove(); button.focus();
    expect([press(' '), press('Enter'), press('y')].every(event => event.defaultPrevented)).toBe(true);
    expect(document.activeElement).toBe(button);
  });

  it('are shortcuts again for somebody who left the field on purpose', () => {
    for (const leave of [() => press('Escape'), () => press('Tab'), () => press('k', { ctrlKey: true }), () => document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }))]) {
      const field = writing();
      leave(); field.remove(); shortcut.mockClear();
      expect(press('n').defaultPrevented).toBe(false); expect(shortcut).toHaveBeenCalledOnce();
    }
  });

  it('after Enter, letters still press nothing, and Enter may answer what comes next', () => {
    const field = writing();
    press('Enter'); field.remove(); shortcut.mockClear();
    expect(press('n').defaultPrevented).toBe(true); expect(shortcut).not.toHaveBeenCalled();
    const next = add(document.createElement('textarea'));
    next.focus(); press('a'); press('Enter'); next.remove(); shortcut.mockClear();
    expect(press('Enter').defaultPrevented).toBe(false); expect(shortcut).toHaveBeenCalledOnce();
  });

  it('leaves modifiers and other fields alone', () => {
    writing().remove();
    press('Shift'); expect(press('N', { shiftKey: true }).defaultPrevented).toBe(true);
    shortcut.mockClear();
    const other = add(document.createElement('input')); other.focus();
    expect(press('n').defaultPrevented).toBe(false); expect(shortcut).toHaveBeenCalledOnce();
  });
});
