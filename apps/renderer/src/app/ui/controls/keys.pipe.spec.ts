import { expect, it } from 'vitest';
import { keys } from './keys.pipe';

it('names a shortcut as the keyboard in front of somebody does', () => {
  const both = (shortcut: string) => [keys(shortcut, true), keys(shortcut, false)];
  expect(both('Mod+U')).toEqual(['⌘U', 'Ctrl+U']);
  expect(both('Mod+Shift+N')).toEqual(['⇧⌘N', 'Ctrl+Shift+N']);
  expect(both('Alt+Enter')).toEqual(['⌥↵', 'Alt+↵']);
  expect(both('Alt+Up')).toEqual(['⌥↑', 'Alt+↑']);
  expect(both('Shift+Tab')).toEqual(['⇧⇥', 'Shift+Tab']);
  expect(both('Mod+\\')).toEqual(['⌘\\', 'Ctrl+\\']);
  expect(both('Mod+.')).toEqual(['⌘.', 'Ctrl+.']);
});
