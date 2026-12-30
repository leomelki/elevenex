import type { Readable, Writable } from 'node:stream';

/**
 * Both directions of the pipes to the engine:
 *
 *   u32 length of what follows | u8 kind | rest
 *
 *   kind 0   JSON between the two programs
 *   kind 1   text of a viewer:   u32 viewer | UTF-8
 *   kind 2   binary of a viewer: u32 viewer | bytes
 *
 * Numbers are big-endian. The engine passes 1 and 2 on without looking inside.
 */
const CONTROL = 0, TEXT = 1, BINARY = 2;
/** A result with four pictures, or a page state. */
const LARGEST = 16 * 1024 * 1024;

export interface Received {
  control(message: Record<string, unknown>): void;
  text(viewer: number, text: string): void;
  /** The engine is gone. Nothing arrives after this. */
  end(): void;
}

export class Channel {
  constructor(input: Readable, private readonly output: Writable, received: Received) {
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      received.end();
    };
    const waiting: Buffer[] = [];
    let size = 0, wanted = 4;
    input.on('data', (chunk: Buffer) => {
      if (ended) return;
      waiting.push(chunk);
      size += chunk.length;
      if (size < wanted) return;
      let data = waiting.length === 1 ? chunk : Buffer.concat(waiting, size);
      wanted = 4;
      while (data.length >= 4) {
        const length = data.readUInt32BE();
        if (length < 1 || length > LARGEST) { input.destroy(); end(); return; }
        wanted = 4 + length;
        if (data.length < wanted) break;
        const kind = data[4], body = data.subarray(5, wanted);
        data = data.subarray(wanted);
        wanted = 4;
        if (kind === CONTROL) received.control(JSON.parse(body.toString('utf8')) as Record<string, unknown>);
        else if (kind === TEXT) received.text(body.readUInt32BE(), body.toString('utf8', 4));
      }
      waiting.length = 0;
      size = data.length;
      if (size) waiting.push(data);
    });
    input.once('end', end);
    input.once('close', end);
    input.once('error', end);
    output.once('error', end);
  }

  control(message: object): void {
    this.write(CONTROL, undefined, [Buffer.from(JSON.stringify(message))]);
  }
  /** Returns how many bytes the viewer will get. */
  text(viewer: number, text: string): number {
    return this.write(TEXT, viewer, [Buffer.from(text)]);
  }
  binary(viewer: number, parts: readonly Buffer[]): number {
    return this.write(BINARY, viewer, parts);
  }

  private write(kind: number, viewer: number | undefined, parts: readonly Buffer[]): number {
    const size = parts.reduce((total, part) => total + part.length, 0);
    const head = Buffer.allocUnsafe(viewer === undefined ? 5 : 9);
    head.writeUInt32BE(head.length - 4 + size);
    head[4] = kind;
    if (viewer !== undefined) head.writeUInt32BE(viewer, 5);
    if (!this.output.writable) return size;
    this.output.cork();
    this.output.write(head);
    for (const part of parts) this.output.write(part);
    this.output.uncork();
    return size;
  }
}
