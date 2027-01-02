import { Pipe, type PipeTransform } from '@angular/core';

const MAC = /Mac/i.test(globalThis.navigator?.userAgent ?? '');
/** What stands on the key: on a Mac, and everywhere else. In the order each of them writes modifiers. */
const MODIFIERS: Readonly<Record<string, { readonly mac: string; readonly other: string; readonly order: readonly [mac: number, other: number] }>> = {
  Mod: { mac: '⌘', other: 'Ctrl', order: [3, 0] },
  Alt: { mac: '⌥', other: 'Alt', order: [1, 1] },
  Shift: { mac: '⇧', other: 'Shift', order: [2, 2] },
};
const NAMES: Readonly<Record<string, string>> = { Enter: '↵', Up: '↑', Down: '↓' };

/**
 * A shortcut as the keyboard of this computer shows it: `Mod+Shift+N` is ⇧⌘N on a Mac and Ctrl+Shift+N elsewhere.
 * The only place that writes key signs, so that nobody reads about keys they do not have.
 */
export function keys(shortcut: string, mac = MAC): string {
  const parts = shortcut.split('+'), key = parts.pop() ?? '', at = mac ? 0 : 1;
  const modifiers = parts.flatMap(part => MODIFIERS[part] ?? []).sort((a, b) => a.order[at] - b.order[at]).map(part => mac ? part.mac : part.other);
  return [...modifiers, NAMES[key] ?? (key === 'Tab' && mac ? '⇥' : key)].join(mac ? '' : '+');
}

/** `{{ 'Mod+U' | keys }}` */
@Pipe({ name: 'keys' })
export class KeysPipe implements PipeTransform {
  transform(shortcut: string, mac?: boolean): string { return keys(shortcut, mac); }
}
