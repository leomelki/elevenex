import type { CDPSession, Page } from 'patchright-core';
import type { ViewerEvent } from './validation.js';
import { InputLane } from './input-lane.js';
import { BrowserClipboard } from './clipboard.js';

/** Page-owned human input. Cleanup is ordered after accepted writes and before new input. */
export class BrowserInput {
  private readonly keys = new Map<
    string,
    Extract<ViewerEvent, { kind: 'key' }>
  >();
  private readonly buttons = new Map<
    string,
    Extract<ViewerEvent, { kind: 'pointer' }>
  >();
  private composing = false;
  private revision = 0;
  private readonly lane = new InputLane(16);
  private resetting?: Promise<void>;
  private readonly clipboard: BrowserClipboard;
  constructor(
    private readonly page: Page,
    private readonly cdp: CDPSession,
  ) { this.clipboard = new BrowserClipboard(page); }

  settled(): Promise<void> { return this.lane.settled(); }

  destroy(): void { this.revision++; this.clipboard.destroy(); this.lane.destroy(); }

  dispatch(
    input: ViewerEvent,
    current: () => void,
  ): Promise<{ clipboard?: string }> {
    if (input.kind === 'release') return this.reset().then(() => ({}));
    const revision = this.revision;
    const check = () => {
      current();
      if (revision !== this.revision)
        throw new Error('Browser input was interrupted');
    };
    return this.lane.enqueue(async () => {
      check();
      return this.deliver(input, check);
    });
  }

  reset(): Promise<void> {
    this.revision++;
    if (this.resetting) return this.resetting;
    const result = this.lane.enqueue(async () => {
      const keys = [...this.keys.values()],
        buttons = [...this.buttons.values()],
        composing = this.composing;
      this.keys.clear();
      this.buttons.clear();
      this.composing = false;
      if (this.page.isClosed()) return;
      // Cancel drag before releases so losing the presentation cannot drop an item.
      if (buttons.length)
        await this.cdp.send('Input.cancelDragging').catch(() => undefined);
      for (const button of buttons)
        await this.cdp
          .send('Input.dispatchMouseEvent', {
            type: 'mouseReleased',
            x: button.x,
            y: button.y,
            button: button.button,
            buttons: 0,
            clickCount: 0,
            modifiers: 0,
          })
          .catch(() => undefined);
      for (const key of keys)
        await this.cdp
          .send('Input.dispatchKeyEvent', {
            type: 'keyUp',
            key: key.key,
            code: key.code,
            windowsVirtualKeyCode: key.keyCode,
            modifiers: 0,
          })
          .catch(() => undefined);
      if (composing)
        await this.cdp
          .send('Input.imeSetComposition', {
            text: '',
            selectionStart: 0,
            selectionEnd: 0,
          })
          .catch(() => undefined);
    });
    // Disposal can remove a queued cleanup barrier. Closing the page is then
    // the cleanup boundary; it must not leave an unhandled teardown rejection.
    this.resetting = result.catch(() => undefined).finally(() => { this.resetting = undefined; });
    return this.resetting;
  }

  private async edit(command: 'Undo' | 'Redo' | 'SelectAll'): Promise<void> {
    // Blink commands follow the viewing device's intent, regardless of the host OS.
    await this.cdp.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      commands: [command],
    });
  }

  private async deliver(
    input: Exclude<ViewerEvent, { kind: 'release' }>,
    current: () => void,
  ): Promise<{ clipboard?: string }> {
    if (input.kind === 'pointer-exit') {
      // Preserve keyboard focus and held keys. A captured drag leaves only after
      // its release, so this event must never terminate a held host gesture.
      if (!this.buttons.size) await this.cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved', x: -1, y: -1, button: 'none', buttons: 0,
      });
    } else if (input.kind === 'pointer') {
      if (input.type === 'down') this.buttons.set(input.button, input);
      else if (input.type === 'up') this.buttons.delete(input.button);
      else
        for (const [button, held] of this.buttons)
          this.buttons.set(button, { ...held, x: input.x, y: input.y });
      await this.cdp.send('Input.dispatchMouseEvent', {
        type:
          input.type === 'down'
            ? 'mousePressed'
            : input.type === 'up'
              ? 'mouseReleased'
              : 'mouseMoved',
        x: input.x,
        y: input.y,
        button: input.button,
        buttons: input.buttons,
        clickCount: input.clicks,
        modifiers: input.modifiers,
      });
    } else if (input.kind === 'wheel')
      await this.cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x: input.x,
        y: input.y,
        deltaX: input.deltaX,
        deltaY: input.deltaY,
        modifiers: input.modifiers,
      });
    else if (input.kind === 'key') {
      const id = input.code || input.key;
      const repeat = this.keys.has(id);
      if (input.type === 'down') {
        if (this.keys.size >= 128 && !repeat)
          throw new Error('Too many pressed keys');
        this.keys.set(id, input);
      } else this.keys.delete(id);
      await this.cdp.send('Input.dispatchKeyEvent', {
        type: input.type === 'down' ? 'keyDown' : 'keyUp',
        key: input.key,
        code: input.code,
        windowsVirtualKeyCode: input.keyCode,
        modifiers: input.modifiers,
        autoRepeat: input.type === 'down' && repeat,
        ...(input.type === 'down' && (input.text !== undefined || input.key === 'Enter')
          ? { text: input.text ?? '\r' }
          : {}),
      });
    } else if (input.kind === 'composition') {
      this.composing = !!input.text;
      await this.cdp.send('Input.imeSetComposition', {
        text: input.text,
        selectionStart: input.selectionStart,
        selectionEnd: input.selectionEnd,
      });
    } else if (input.kind === 'text') {
      await this.page.keyboard.insertText(input.text);
      this.composing = false;
    } else if (input.kind === 'edit')
      await this.edit(input.operation === 'undo' ? 'Undo' : 'Redo');
    else if (input.operation === 'selectAll') await this.edit('SelectAll');
    else if (input.operation === 'copy' || input.operation === 'cut') {
      const text = await this.clipboard.read(current);
      current();
      if (input.operation === 'cut' && text)
        await this.page.keyboard.press('Backspace');
      return text ? { clipboard: text } : {};
    } else throw new Error('Paste must be provided by the viewing device');
    return {};
  }

}
