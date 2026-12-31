import { TASK_TERMINAL_INPUT_BYTES } from '@elevenex/shared';

const cursorKeys: Readonly<Record<string, string>> = {
  ArrowUp: 'A', ArrowDown: 'B', ArrowRight: 'C', ArrowLeft: 'D', Home: 'H', End: 'F',
};
const tildeKeys: Readonly<Record<string, number>> = {
  Insert: 2, Delete: 3, PageUp: 5, PageDown: 6, F5: 15, F6: 17, F7: 18,
  F8: 19, F9: 20, F10: 21, F11: 23, F12: 24,
};

export function controlCode(key: string): string | undefined {
  if (key === ' ' || key === '2') return '\0';
  if (key === '?' || key === '8') return '\x7f';
  if (!/^[a-zA-Z@[\]\\^_]$/.test(key)) return undefined;
  return String.fromCharCode(key.toUpperCase().charCodeAt(0) & 31);
}

/** Leave ordinary text, dead keys, AltGr and system clipboard shortcuts to the native field. */
export function terminalKey(event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'shiftKey' | 'metaKey' | 'altKey'>,
  applicationCursor: boolean, ctrl: boolean): string | undefined {
  const { key, altKey, shiftKey, ctrlKey, metaKey } = event;
  if (metaKey || (altKey && ctrlKey) || (ctrlKey && key.toLowerCase() === 'v') ||
      shiftKey && (key === 'Tab' || key === 'Insert')) return undefined;
  const modifier = 1 + Number(shiftKey) + 2 * Number(altKey) + 4 * Number(ctrlKey || ctrl);
  const suffix = modifier === 1 ? '' : ';' + modifier;
  const cursor = cursorKeys[key];
  if (cursor) return (suffix ? '\x1b[1' + suffix : applicationCursor ? '\x1bO' : '\x1b[') + cursor;
  if (/^F[1-4]$/.test(key)) return (suffix ? '\x1b[1' + suffix : '\x1bO') + String.fromCharCode(79 + Number(key[1]));
  if (tildeKeys[key]) return '\x1b[' + tildeKeys[key] + suffix + '~';
  const prefix = altKey ? '\x1b' : '';
  switch (key) {
    case 'Escape': return '\x1b';
    case 'Tab': return '\t';
    case 'Enter': return prefix + '\r';
    case 'Backspace': return prefix + (ctrlKey || ctrl ? '\x08' : '\x7f');
    default:
      if (ctrlKey) return controlCode(key);
      if (altKey && key.length === 1) return prefix + key;
      return undefined;
  }
}

export function reviewPaste(text: string, bracketed: boolean) {
  const data = text.replace(/\r\n?/g, '\n');
  const lines = data.split('\n').length;
  const normalized = data.replace(/\n/g, '\r');
  const keys = bracketed ? '\x1b[200~' + normalized + '\x1b[201~' : normalized;
  // Never allow embedded escape sequences to end a bracketed paste, hidden
  // direction changes to disguise a command, or lone surrogates to change in transit.
  const unsafe = /[\p{Cc}\p{Cs}\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\ufeff]/u.test(data.replace(/[\n\t]/g, ''));
  const error = unsafe ? 'Remove hidden controls or text direction marks before pasting.'
    : new TextEncoder().encode(keys).length > TASK_TERMINAL_INPUT_BYTES ? 'Paste a smaller block. The limit is 64 KiB.' : '';
  return { lines, keys: error || !text ? '' : keys, error, endsLine: data.endsWith('\n') };
}
