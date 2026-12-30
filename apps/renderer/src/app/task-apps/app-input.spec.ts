import type { TaskAppInput } from '@elevenex/shared';
import { AppInputs, appKey, appPoint, appText } from './app-input';

describe('App input', () => {
  afterEach(() => vi.useRealTimers());

  it('maps the displayed canvas and clamps a captured drag to its last pixel', () => {
    const canvas = document.createElement('canvas');
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({ left: 10, top: 20, width: 100, height: 50 } as DOMRect);
    expect(appPoint({ clientX: 60, clientY: 45 } as MouseEvent, canvas, 1280, 800)).toEqual({ x: 640, y: 400 });
    expect(appPoint({ clientX: 900, clientY: -5 } as MouseEvent, canvas, 1280, 800)).toEqual({ x: 1279, y: 0 });
  });

  it('sends one move for each frame and never a click before the move to its place', () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    const sent: TaskAppInput[] = [], inputs = new AppInputs(input => sent.push(input));
    const move = (x: number): TaskAppInput => ({ kind: 'move', x, y: 1 }), down: TaskAppInput = { kind: 'down', x: 3, y: 1, button: 0 };
    inputs.push(move(1)); inputs.push(move(2));
    expect(sent).toEqual([]);
    vi.advanceTimersToNextFrame();
    inputs.push(move(3)); inputs.push(down);
    expect(sent).toEqual([move(2), move(3), down]);
    inputs.push(move(4)); inputs.cancel();
    vi.advanceTimersToNextFrame();
    expect(sent).toHaveLength(3);
  });

  it('leaves text to the text field and names shortcuts by their letter', () => {
    const key = (init: KeyboardEventInit, down = true) => appKey(new KeyboardEvent('keydown', init), down);
    expect(key({ key: 'a', code: 'KeyQ' })).toBeNull();
    // On a French keyboard, where A is in the place of Q.
    expect(key({ key: 'a', code: 'KeyQ', ctrlKey: true })).toEqual({ kind: 'key', code: 'KeyQ', down: true, letter: 'a' });
    expect(key({ key: '@', code: 'KeyQ', ctrlKey: true, altKey: true, modifierAltGraph: true })).toBeNull();
    expect(key({ key: 'f', code: 'KeyF', altKey: true })).toEqual({ kind: 'key', code: 'KeyF', down: true, letter: 'f' });
    expect(key({ key: 'ArrowUp', code: 'ArrowUp' })).toEqual({ kind: 'key', code: 'ArrowUp', down: true });
    expect(key({ key: 'Unidentified', code: '' })).toBeNull();
  });

  it('types a paste in parts that split no character, and line breaks as Enter', () => {
    const parts = appText('x'.repeat(255) + '😀\r\nend');
    expect(parts.map(part => part.kind === 'text' ? part.text.length : part.kind)).toEqual([255, 2, 'key', 'key', 3]);
    expect(appText('')).toEqual([]);
  });
});
