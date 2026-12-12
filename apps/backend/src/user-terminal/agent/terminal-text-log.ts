import type { TerminalOutputSpools } from './terminal-output-spool.js';
import { TerminalOutputBuffer } from '../../terminal/terminal-output-buffer.js';

/** The human viewport is authoritative for redraws. This independent plain-text
 * cursor is for incremental command output, including prompts without a newline. */
export class TerminalTextLog {
  private spool?: ReturnType<TerminalOutputSpools['claim']>;
  constructor(private spools?: TerminalOutputSpools) {}
  dispose(): void {
    void this.spool?.close();
    this.spool = undefined;
    this.spools = undefined;
  }
  private buffer = new TerminalOutputBuffer(512 * 1024);
  private state: 'text' | 'esc' | 'csi' | 'string' | 'endString' = 'text';
  private previousCR = false;
  private visible = true;
  sequence = 0;

  share(visible: boolean): void {
    this.dispose();
    this.visible = visible;
    this.buffer = new TerminalOutputBuffer(512 * 1024);
    this.previousCR = false;
    this.sequence++; // Invalidate pre-handoff cursors, including at the former tip.
  }

  append(raw: string): void {
    let output = '';
    if (
      this.state === 'text' &&
      !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(raw)
    ) {
      if (!this.visible || !raw) return;
      const text = this.previousCR && raw.startsWith('\n') ? raw.slice(1) : raw;
      output = text.replace(/\r\n?/g, '\n');
      this.previousCR = raw.endsWith('\r');
    } else
      for (const ch of raw) {
        if (this.state === 'string' || this.state === 'endString') {
          if (
            ch === '\x07' ||
            ch === '\x9c' ||
            (this.state === 'endString' && ch === '\\')
          )
            this.state = 'text';
          else this.state = ch === '\x1b' ? 'endString' : 'string';
        } else if (ch === '\x1b') this.state = 'esc';
        else if (ch === '\x9b' || (this.state === 'esc' && ch === '['))
          this.state = 'csi';
        else if (
          '\x90\x98\x9d\x9e\x9f'.includes(ch) ||
          (this.state === 'esc' && ']PX^_'.includes(ch))
        )
          this.state = 'string';
        else if (this.state === 'esc' || this.state === 'csi') {
          if (ch >= (this.state === 'esc' ? '0' : '@') && ch <= '~')
            this.state = 'text';
        } else if (this.visible) {
          if (ch === '\r') output += '\n';
          else if (ch === '\n') {
            if (!this.previousCR) output += ch;
          } else if (
            ch === '\t' ||
            (ch >= ' ' && !(ch >= '\x7f' && ch <= '\x9f'))
          )
            output += ch;
          this.previousCR = ch === '\r';
        }
      }
    if (this.spools && this.sequence + output.length > 512 * 1024) {
      this.spool = this.spools.claim();
      this.spools = undefined;
      this.spool?.append(this.buffer.snapshot());
    }
    this.spool?.append(output);
    this.sequence += output.length;
    this.buffer.append(output);
  }

  async read(cursor: number, budget: number, tail = false) {
    if (
      !tail &&
      this.spool &&
      cursor < this.sequence - this.buffer.size &&
      cursor < this.spool.length
    ) {
      let output = await this.spool.read(cursor, budget);
      if (output) {
        let from = cursor;
        if (/^[\uDC00-\uDFFF]/.test(output)) {
          output = output.slice(1);
          from++;
        }
        if (/[\uD800-\uDBFF]$/.test(output)) output = output.slice(0, -1);
        if (output)
          return {
            output,
            from,
            nextCursor: from + output.length,
            more: from + output.length < this.sequence,
            gap: false,
            earliest: 0,
          };
      }
    }
    return this.page(cursor, budget, tail);
  }

  page(cursor: number, budget: number, tail = false) {
    const earliest = this.sequence - this.buffer.size;
    const gap = cursor < earliest || cursor > this.sequence;
    let from = tail
      ? Math.max(earliest, this.sequence - budget)
      : gap
        ? earliest
        : cursor;
    if (
      from < this.sequence &&
      /[\uDC00-\uDFFF]/.test(this.buffer.read(from - earliest, 1))
    )
      from++;
    let output = this.buffer.read(from - earliest, budget);
    if (/[\uD800-\uDBFF]$/.test(output)) output = output.slice(0, -1);
    const nextCursor = from + output.length;
    return {
      output,
      from,
      nextCursor,
      more: nextCursor < this.sequence,
      gap,
      earliest,
    };
  }
}
