import type { ConnectOperation } from "@elevenex/shared";
import { RelayBridge } from "./bridge";
import { Writable } from "node:stream";
import { ChatWatch } from "./watch";
import WebSocket from "ws";
import { HostChannel } from "./channel";
import { decode, encode, Frame, maxRequest, Reply, unpackBridge } from "./frames";
import { LinkHealth } from "./health";

export class RemoteRejected extends Error {}

type Pending = {
  reply: Reply;
  finish: (error?: Error, value?: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
};

/** Keep one listener for the entire socket lifetime. Each ID has an independent
 * cancellation boundary. Replies can be interleaved but nonces stay ordered. */
export class DesktopSession {
  private counter = 0;
  private watch?: ChatWatch;
  private readonly pending = new Map<number, Pending>();
  private readonly health: LinkHealth;
  private closed = false;
  private bridge?: RelayBridge;
  private incoming?: Writable;

  constructor(
    private readonly ws: WebSocket,
    private readonly channel: HostChannel,
    readonly multiplex: boolean,
    private readonly onClose: () => void,
    bytesRead: () => number,
    readonly greeting?: unknown,
  ) {
    this.health = new LinkHealth(
      (id) => {
        if (this.multiplex) this.write(Frame.ping, id);
        else ws.ping(String(id));
      },
      () => this.close(),
      bytesRead,
    );
    ws.on("message", (data, binary) => {
      try {
        if (!Buffer.isBuffer(data)) throw Error();
        this.message(data, binary);
      } catch {
        this.close();
      }
    });
    ws.on("pong", (data) => {
      if (!this.multiplex) this.health.received(Number(data.toString()));
    });
    ws.once("close", () => this.close());
  }
  get available() {
    return !this.closed && this.ws.readyState === WebSocket.OPEN;
  }
  probe() {
    this.health.probe();
  }
  private write(kind: number, id: number, body?: Buffer) {
    if (!this.available) throw Error("Connection interrupted");
    this.ws.send(encode(this.channel, kind, id, body));
  }
  openBridge() {
    if (!this.available || !this.multiplex || this.bridge) throw Error("Bridge unavailable");
    this.bridge = new RelayBridge(bytes => new Promise<void>((resolve, reject) => {
      if (!this.available) return reject(Error("Connection closed"));
      this.ws.send(encode(this.channel, Frame.bridge, 0, bytes), error => error ? reject(error) : resolve());
    }), () => this.close());
    // RemoteConnection now probes /api/info and tolerates a delayed reply
    // while bytes are flowing. Avoid a competing idle ping timeout.
    this.health.stop();
    const bridge = this.bridge;
    this.incoming = new Writable({
      objectMode: true, highWaterMark: 8,
      write: (packet: { compressed: boolean; body: Buffer }, _encoding, done) => {
        if (!packet.compressed) { bridge.receive(packet.body); done(); return; }
        void unpackBridge(packet.body).then(
          bytes => { if (!this.closed) bridge.receive(bytes); done(); },
          () => { this.close(); done(); },
        );
      },
    });
    this.incoming.on("drain", () => { if (this.available) this.ws.resume(); });
    return bridge.wire;
  }
  private message(data: Buffer, binary: boolean) {
    if (this.closed) return;
    if (!this.multiplex) {
      if (binary) throw Error();
      const reply = this.channel.open(data.toString());
      const request = this.pending.get(this.counter);
      if (!request || !reply || typeof reply !== "object") throw Error();
      this.health.received();
      if ("value" in reply) request.finish(undefined, reply.value);
      else request.finish(new RemoteRejected("Remote operation failed"));
      return;
    }
    if (!binary) throw Error();
    const { kind, id, body } = decode(this.channel, data);
    if ((kind === Frame.bridge || kind === Frame.bridgeCompressed) && !id && this.incoming) {
      // Preserve wire order through async inflation, backpressuring only
      // this desktop's connection while the decoder catches up.
      if (!this.incoming.write({ compressed: kind === Frame.bridgeCompressed, body })) this.ws.pause();
      return;
    }
    if (kind === Frame.pong) {
      this.health.received(id);
      return;
    }
    if (id > this.counter) throw Error();
    this.health.received();
    if (kind === Frame.part) this.write(Frame.received, id);
    if (this.watch?.id === id) {
      if (kind === Frame.error) this.stopWatching();
      else this.watch.push(kind, body);
      return;
    }
    const request = this.pending.get(id);
    if (!request) return; // A cancelled read can already be in flight.
    if (kind === Frame.error) {
      request.finish(new RemoteRejected("Remote operation failed"));
      return;
    }
    request.timer.refresh();
    const result = request.reply.add(body, kind);
    if (result)
      void result.then(
        (value) => request.finish(undefined, value),
        () => this.close(),
      );
  }
  stopWatching() {
    const watch = this.watch;
    if (!watch) return;
    this.watch = undefined;
    watch.close();
    if (this.available) {
      try {
        this.write(Frame.cancel, watch.id);
      } catch {
        this.close();
      }
    }
    this.health.activity(this.pending.size > 0);
  }
  private async observe(
    input: Extract<ConnectOperation, { op: "chat" }>,
    body: Buffer,
    signal: AbortSignal,
  ) {
    if (this.watch?.active) throw new RemoteRejected("Already observing");
    if (!this.watch?.matches(input)) {
      this.stopWatching();
      const id = ++this.counter;
      this.watch = new ChatWatch(
        id,
        input,
        () => this.write(Frame.credit, id),
        () => this.close(),
      );
      this.write(Frame.watch, id, body);
    }
    const watch = this.watch;
    this.health.activity(true);
    try {
      return await watch.next(signal);
    } catch (error) {
      if (this.watch === watch) this.stopWatching();
      throw error;
    } finally {
      if (!this.watch?.active) this.health.activity(this.pending.size > 0);
    }
  }
  request(input: ConnectOperation, signal: AbortSignal): Promise<unknown> {
    signal.throwIfAborted();
    if (!this.available) throw Error("Channel unavailable");
    const body = Buffer.from(JSON.stringify(input));
    if (body.length > maxRequest) throw new RemoteRejected("Request too large");
    if (this.multiplex && input.op === "chat" && input.after && !input.before)
      return this.observe(input, body, signal);
    if (this.pending.size) throw new RemoteRejected("Channel busy");
    const id = ++this.counter;
    return new Promise((resolve, reject) => {
      const finish = (error?: Error, value?: unknown) => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        this.health.activity(!!this.watch?.active);
        if (error) reject(error);
        else resolve(value);
      };
      const cancel = () => {
        finish(Error("Cancelled"));
        if (!this.multiplex) {
          this.close();
          return;
        }
        try {
          this.write(Frame.cancel, id);
        } catch {
          this.close();
        }
      };
      // Pongs prove connectivity but must not mask a dead backend. Only
      // response fragments extend the deadline for a large transfer.
      const timer = setTimeout(() => this.close(), 30000);
      this.pending.set(id, { reply: new Reply(), finish, timer });
      signal.addEventListener("abort", cancel, { once: true });
      this.health.activity(true);
      try {
        if (this.multiplex) this.write(Frame.request, id, body);
        else this.ws.send(this.channel.seal(input));
      } catch {
        this.close();
      }
    });
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.health.stop();
    this.incoming?.destroy();
    this.bridge?.wire.close();
    this.stopWatching();
    for (const request of this.pending.values())
      request.finish(Error("Connection interrupted"));
    this.ws.terminate();
    this.onClose();
  }
}
