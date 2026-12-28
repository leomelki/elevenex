import { randomBytes } from 'node:crypto';
import { Duplex, type Readable, type Writable } from 'node:stream';
import { Pace } from './pace';

/** As in `apps/engine/crates/remote/src/frame.rs`, which describes them. */
const enum Kind { News, Order, Open, Opened, Data, End, Close, Credit, Arrived, Ping, Pong }
const HEAD = 9;
const LONGEST = 64 * 1024;
/** What the other side may send on a channel before any of it was used. */
const WINDOW = 512 * 1024;
const CHUNK = 16 * 1024;
/** A channel that sent less than this in the last moment goes before the others. */
const QUICK = 64 * 1024;
const MOMENT = 500;
const EXTRA = 32 * 1024;
const CHANNELS = 200;
/** What the other side has to be told about its own data waits for something to go along with. `outbox.rs` says why. */
const LINGER = 500;
const MUCH = 32 * 1024;

/**
 * The desktop's end of a connection to another machine, over SSH or Connect.
 * It carries many channels, each a stream of its own. What is small and what
 * somebody waits for passes what is large.
 */
export class Link {
  private readonly channels = new Map<number, Channel>();
  /** Channels with something to send, in the order of their turns. */
  private turns: Channel[] = [];
  private readonly pace = new Pace();
  private readonly pings = new Map<string, () => void>();
  private heard: Buffer[] = [];
  private heardBytes = 0;
  private sequence = 0;
  private isOpen = true;
  private legacyGreeting = false;
  private receivedTime = 0;
  private readonly owed = { arrived: 0, last: 0, used: new Map<number, number>() };
  private linger?: ReturnType<typeof setTimeout>;
  private ended!: () => void;
  readonly closed = new Promise<void>(resolve => { this.ended = resolve; });

  constructor(private readonly input: Readable, private readonly output: Writable, private readonly news: (news: unknown) => void) {
    input.on('data', this.receive).once('end', this.close).once('error', this.close).once('close', this.close).resume();
    output.on('drain', this.pump).once('error', this.close).once('close', this.close);
  }

  /** When something arrived last. */
  get receivedAt(): number { return this.receivedTime; }

  /** The earlier Node bridge sent a JSON line instead of a binary frame. */
  get receivedLegacyGreeting(): boolean { return this.legacyGreeting; }

  /** `engine`, `local 127.0.0.1:3000` or `web example.com:443`. Emits `connect` once it leads somewhere. */
  open(target: string): Duplex {
    if (!this.isOpen || this.channels.size >= CHANNELS) throw new Error('No more connections to this machine are possible.');
    const id = ++this.sequence;
    const channel = new Channel(this.pump, (kind, body) => this.send(kind, id, body), bytes => {
      const used = (this.owed.used.get(id) ?? 0) + bytes;
      this.owed.used.set(id, used);
      this.owe(used);
    }, () => {
      this.channels.delete(id);
      this.owed.used.delete(id);
      this.turns = this.turns.filter(other => other !== channel);
    }, () => { this.turns.push(channel); this.pump(); });
    this.channels.set(id, channel);
    this.send(Kind.Open, id, Buffer.from(target));
    return channel;
  }

  order(order: string): void { this.send(Kind.Order, 0, Buffer.from(JSON.stringify({ order }))); }

  /** Resolves when the other side answers. */
  ping(signal: AbortSignal): Promise<void> {
    const body = randomBytes(8), key = body.toString('hex');
    return new Promise((resolve, reject) => {
      const done = () => { this.pings.delete(key); signal.removeEventListener('abort', aborted); };
      const aborted = () => { done(); reject(signal.reason); };
      signal.addEventListener('abort', aborted, { once: true });
      void this.closed.then(() => { done(); reject(new Error('The connection was closed.')); });
      this.pings.set(key, () => { done(); resolve(); });
      if (signal.aborted) aborted(); else this.send(Kind.Ping, 0, body);
    });
  }

  readonly close = (): void => {
    if (!this.isOpen) return;
    this.isOpen = false;
    clearTimeout(this.linger);
    this.input.off('data', this.receive);
    this.output.off('drain', this.pump);
    this.heard = [];
    for (const channel of [...this.channels.values()]) channel.lost();
    this.ended();
  };

  private send(kind: Kind, channel: number, body: Buffer): void {
    if (!this.isOpen) return;
    this.write(kind, channel, body);
    this.settle();
  }

  private owe(bytes: number): void {
    if (bytes >= MUCH) this.settle();
    else this.linger ??= setTimeout(this.settle, LINGER);
  }

  private readonly settle = (): void => {
    clearTimeout(this.linger);
    this.linger = undefined;
    const { arrived, last, used } = this.owed;
    if (!this.isOpen) return;
    if (arrived) this.write(Kind.Arrived, 0, Buffer.concat([number(arrived), number(Math.round((performance.now() - last) * 1000))]));
    for (const [id, bytes] of used) this.write(Kind.Credit, id, number(bytes));
    this.owed.arrived = 0;
    used.clear();
  };

  private write(kind: Kind, channel: number, body: Buffer): void {
    const head = Buffer.allocUnsafe(HEAD);
    head.writeUInt8(kind, 0); head.writeUInt32BE(channel, 1); head.writeUInt32BE(body.length, 5);
    this.output.cork();
    this.output.write(head);
    if (body.length) this.output.write(body);
    process.nextTick(() => this.output.uncork());
  }

  private readonly pump = (): void => {
    while (this.isOpen && this.turns.length && !this.output.writableNeedDrain) {
      const now = performance.now();
      if (this.pace.runsOut(now)) this.send(Kind.Ping, 0, Buffer.alloc(0));
      const room = this.pace.room(now);
      const hurried = room > 0 || this.pace.flying < this.pace.window(now) + EXTRA;
      let at = hurried ? this.turns.findIndex(channel => channel.isQuick(now)) : -1;
      if (at < 0) { if (!room) return; at = 0; }
      const [channel] = this.turns.splice(at, 1);
      const piece = channel!.next(now);
      if (piece) this.pace.sent(piece.length, now);
      if (channel!.waits) this.turns.push(channel!);
    }
  };

  private readonly receive = (bytes: Buffer): void => {
    this.receivedTime = Date.now();
    this.heard.push(bytes);
    this.heardBytes += bytes.length;
    try {
      while (this.heardBytes >= HEAD) {
        const head = this.take(HEAD), length = head.readUInt32BE(5);
        if (length > LONGEST) {
          // The entire nine-byte prefix is available even across fragmented reads.
          this.legacyGreeting = head.toString('latin1') === '{"type":"';
          this.close();
          return;
        }
        if (this.heardBytes < length) { this.heard.unshift(head); this.heardBytes += HEAD; break; }
        const kind: number = head.readUInt8(0);
        if (kind === Kind.Data) { this.owed.arrived += length; this.owed.last = performance.now(); }
        this.handle(kind, head.readUInt32BE(1), this.take(length));
        if (!this.isOpen) return;
      }
    } catch { this.close(); return; }
    if (this.owed.arrived) this.owe(this.owed.arrived);
  };

  /** So many bytes from the front of what was heard, copied only if they came in parts. */
  private take(length: number): Buffer {
    this.heardBytes -= length;
    const first = this.heard[0];
    if (!length || !first) return Buffer.alloc(0);
    if (first.length >= length) {
      if (first.length === length) this.heard.shift(); else this.heard[0] = first.subarray(length);
      return first.subarray(0, length);
    }
    const parts: Buffer[] = [];
    let missing = length;
    while (missing) {
      const part = this.heard[0]!;
      const used = part.subarray(0, missing);
      parts.push(used);
      missing -= used.length;
      if (used.length === part.length) this.heard.shift(); else this.heard[0] = part.subarray(used.length);
    }
    return Buffer.concat(parts, length);
  }

  private handle(kind: Kind, id: number, body: Buffer): void {
    // A channel may have been closed here a moment ago.
    const channel = this.channels.get(id);
    switch (kind) {
      case Kind.News: this.news(JSON.parse(body.toString('utf8'))); return;
      case Kind.Opened: channel?.emit('connect'); return;
      case Kind.Data: channel?.receive(body); return;
      case Kind.End: channel?.receive(null); return;
      case Kind.Close: channel?.lost(); return;
      case Kind.Credit: channel?.credit(body.readUInt32BE(0)); return;
      case Kind.Arrived: this.pace.confirmed(body.readUInt32BE(0), body.length >= 8 ? body.readUInt32BE(4) / 1000 : 0, performance.now()); this.pump(); return;
      case Kind.Ping: this.send(Kind.Pong, 0, body); return;
      case Kind.Pong: this.pings.get(body.toString('hex'))?.(); return;
      default: throw new Error('Unknown frame');
    }
  }
}

function number(value: number): Buffer {
  const body = Buffer.allocUnsafe(4);
  body.writeUInt32BE(value);
  return body;
}

class Channel extends Duplex {
  private readonly arrived: (Buffer | null)[] = [];
  private held = 0;
  private wanted = false;
  private outgoing?: { bytes: Buffer; readonly done: () => void };
  private finishing?: () => void;
  private allowed = WINDOW;
  private queued = false;
  private lately = { bytes: 0, since: 0 };
  private over = false;

  constructor(private readonly pump: () => void, private readonly say: (kind: Kind, body: Buffer) => void,
    private readonly used: (bytes: number) => void, private readonly forget: () => void, private readonly enqueue: () => void) {
    super({ allowHalfOpen: true, highWaterMark: CHUNK });
  }

  /** Something can be sent now. */
  get waits(): boolean { return this.queued = !this.over && (!!this.outgoing && this.allowed > 0 || !!this.finishing); }

  isQuick(now: number): boolean {
    this.lately = { bytes: this.lately.bytes * 0.5 ** ((now - this.lately.since) / MOMENT), since: now };
    return this.lately.bytes < QUICK;
  }

  /** Send the next piece, or that there are no more. */
  next(now: number): Buffer | undefined {
    const outgoing = this.outgoing;
    if (outgoing) {
      const piece = outgoing.bytes.subarray(0, Math.min(CHUNK, this.allowed));
      outgoing.bytes = outgoing.bytes.subarray(piece.length);
      this.allowed -= piece.length;
      this.isQuick(now);
      this.lately.bytes += piece.length;
      this.say(Kind.Data, piece);
      if (!outgoing.bytes.length) { this.outgoing = undefined; outgoing.done(); }
      return piece;
    }
    const finishing = this.finishing;
    this.finishing = undefined;
    if (finishing) { this.say(Kind.End, Buffer.alloc(0)); finishing(); }
    return undefined;
  }

  credit(bytes: number): void {
    this.allowed += bytes;
    if (this.allowed > WINDOW) throw new Error('More was used than was sent');
    this.queue();
  }

  /** `null` is the end. */
  receive(bytes: Buffer | null): void {
    this.held += bytes?.length ?? 0;
    if (this.held > WINDOW) throw new Error('More arrived than was asked for');
    this.arrived.push(bytes);
    if (this.wanted) this._read();
  }

  /** The other side closed it, or is gone. */
  lost(): void {
    this.over = true;
    this.forget();
    this.destroy(new Error('The connection was closed.'));
  }

  private queue(): void {
    if (!this.queued && this.waits) this.enqueue();
  }

  override _read(): void {
    this.wanted = true;
    while (this.wanted && this.arrived.length) {
      const bytes = this.arrived.shift()!;
      this.wanted = this.push(bytes);
      if (!bytes) return;
      this.held -= bytes.length;
      if (!this.over) this.used(bytes.length);
    }
  }

  override _write(bytes: Buffer, _encoding: BufferEncoding, done: () => void): void {
    if (!bytes.length) { done(); return; }
    this.outgoing = { bytes, done };
    this.queue();
  }

  override _final(done: () => void): void {
    this.finishing = done;
    this.queue();
  }

  override _destroy(error: Error | null, done: (error: Error | null) => void): void {
    if (!this.over) {
      this.over = true;
      // Both ends came: the other side has forgotten it as well.
      if (!this.readableEnded || !this.writableFinished) this.say(Kind.Close, Buffer.alloc(0));
      this.forget();
      this.pump();
    }
    done(error);
  }
}
