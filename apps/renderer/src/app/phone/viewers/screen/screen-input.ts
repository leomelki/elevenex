import type { TaskAppInput, TaskBrowserStreamEvent } from '@elevenex/shared';
import { appText } from '../../../task-apps/app-input';

export interface ScreenSize { readonly width: number; readonly height: number }
/** The authority that supplied the displayed coordinates, never the latest unpainted update. */
export interface DisplayedScene extends ScreenSize { readonly key: string }
export type ScreenEvent = Extract<TaskBrowserStreamEvent, { kind: 'pointer' | 'wheel' | 'key' | 'text' | 'release' }>;
export interface ScreenInput {
  readonly scene: DisplayedScene;
  readonly events: readonly ScreenEvent[];
  /** Only the staged native field is cleared after successful submission. */
  readonly draft?: Extract<ScreenEvent, { kind: 'text' }>;
}
export interface Point { readonly x: number; readonly y: number }

export function pixel(point: Point, bounds: DOMRect, size: ScreenSize): Point {
  return {
    x: Math.max(0, Math.min(size.width - 1, Math.floor((point.x - bounds.left) * size.width / bounds.width))),
    y: Math.max(0, Math.min(size.height - 1, Math.floor((point.y - bounds.top) * size.height / bounds.height))),
  };
}

export function mouse(point: Point, type: 'down' | 'up' | 'move', button: number, modifiers = 0): ScreenEvent {
  return { kind: 'pointer', type, ...point, modifiers, clicks: type === 'move' ? 0 : 1,
    button: type === 'move' ? 'none' : button === 2 ? 'right' : button === 1 ? 'middle' : 'left',
    buttons: type === 'up' ? 0 : button === 2 ? 2 : button === 1 ? 4 : 1 };
}

export function modifiers(event: MouseEvent | KeyboardEvent): number {
  return Number(event.altKey) + 2 * Number(event.ctrlKey) + 4 * Number(event.metaKey) + 8 * Number(event.shiftKey);
}

export const softKeys = [
  ['Enter', 13, 'Return'], ['Backspace', 8, 'Delete'], ['Tab', 9, 'Tab'], ['Escape', 27, 'Esc'],
  ['ArrowLeft', 37, '←'], ['ArrowRight', 39, '→'], ['ArrowUp', 38, '↑'], ['ArrowDown', 40, '↓'],
] as const;

export function appEvents(event: ScreenEvent): readonly TaskAppInput[] {
  switch (event.kind) {
    case 'pointer': return event.type === 'move' ? [{ kind: 'move', x: event.x, y: event.y }] :
      [{ kind: event.type, x: event.x, y: event.y, button: event.button === 'right' ? 2 : event.button === 'middle' ? 1 : 0 }];
    case 'wheel': return [{ kind: 'wheel', x: event.x, y: event.y, deltaX: event.deltaX, deltaY: event.deltaY }];
    case 'key': return [{ kind: 'key', code: event.code, down: event.type === 'down',
      ...(/^[a-z0-9]$/i.test(event.key) ? { letter: event.key.toLowerCase() } : {}) }];
    case 'text': return appText(event.text);
    case 'release': return [];
  }
}
