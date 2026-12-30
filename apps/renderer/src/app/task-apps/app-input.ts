import type { TaskAppInput } from '@elevenex/shared';

/** Sends where the mouse went once for each frame, and always before what is done there. */
export class AppInputs {
  private move?: TaskAppInput;
  private frame = 0;
  constructor(private readonly send: (input: TaskAppInput) => void) {}

  push(input: TaskAppInput): void {
    if (input.kind === 'move') {
      this.move = input;
      this.frame ||= requestAnimationFrame(() => this.flush());
      return;
    }
    this.flush();
    this.send(input);
  }
  cancel(): void {
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.move = undefined;
  }
  private flush(): void {
    const move = this.move;
    this.cancel();
    if (move) this.send(move);
  }
}

/** The pixel of the picture under the pointer. Outside of it, the nearest one. */
export function appPoint(event: MouseEvent, canvas: HTMLCanvasElement, width: number, height: number): { x: number; y: number } | null {
  const bounds = canvas.getBoundingClientRect();
  if (!bounds.width || !bounds.height) return null;
  return {
    x: Math.min(width - 1, Math.max(0, Math.floor((event.clientX - bounds.left) * width / bounds.width))),
    y: Math.min(height - 1, Math.max(0, Math.floor((event.clientY - bounds.top) * height / bounds.height))),
  };
}

/**
 * A key as the app gets it, or nothing if it is text, which comes from the text
 * field with the keyboard layout, dead keys and input methods applied.
 */
export function appKey(event: KeyboardEvent, down: boolean): TaskAppInput | null {
  const typed = event.key.length === 1;
  const text = typed && !event.metaKey && (!event.ctrlKey || event.getModifierState('AltGraph')) && !(event.altKey && !event.getModifierState('AltGraph'));
  if (!event.code || (down && text)) return null;
  return { kind: 'key', code: event.code, down, ...(/^[a-z\d]$/i.test(event.key) ? { letter: event.key.toLowerCase() } : {}) };
}

/** What a paste or an input method types, in parts an engine takes. */
export function appText(text: string): readonly TaskAppInput[] {
  const parts: TaskAppInput[] = [];
  let part = '';
  const add = () => { if (part) parts.push({ kind: 'text', text: part }); part = ''; };
  for (const character of text) {
    if (character === '\n') {
      add();
      parts.push({ kind: 'key', code: 'Enter', down: true }, { kind: 'key', code: 'Enter', down: false });
    } else if (character !== '\r' && character !== '\0') {
      if (part.length + character.length > 256) add();
      part += character;
    }
  }
  add();
  return parts;
}
