import { HostBridge } from "./host-bridge";
import { CreditWindow } from "./flow-control";
import {
  setImmediate as yieldTurn,
  setTimeout as delay,
} from "node:timers/promises";
import { requestBackendJson, type BackendEndpoint } from "../backend-client/transport";
import { HostChannel } from "./channel";
import { deviceRequest } from "./enrollment";
import { chunkSize, decode, encode, encodeReply, Frame, packBridge } from "./frames";
import { executeRemote } from "./operations";

type Write = (data: string | Buffer) => Promise<void>;

/** One authenticated peer on the host socket. The backend, keys, credits
 * and cancellation handles are never shared between client connections. */
export class HostPeer {
  private readonly channel = new HostChannel();
  private readonly lifetime = new AbortController();
  private readonly jobs = new Map<
    number,
    { controller: AbortController; chunks: CreditWindow }
  >();
  private readonly deadline: ReturnType<typeof setTimeout>;
  private bridge?: HostBridge;
  private key?: string;
  private version: 0 | 1 | 2 = 0;
  private latest = 0;
  private watch?: { id: number; credits: CreditWindow };
  constructor(
    private readonly endpoint: () => BackendEndpoint | null,
    private readonly write: Write,
    private readonly drop: () => void,
  ) {
    this.deadline = setTimeout(drop, 15000);
  }
  async start(
    secret: string,
    authority: string,
    ticket: string,
    hello?: string,
  ) {
    const answer = await deviceRequest(
      "redeem",
      { ticket },
      this.lifetime.signal,
      secret,
      authority,
    );
    if (this.lifetime.signal.aborted) return;
    if (
      !("key" in answer) ||
      typeof answer.key !== "string" ||
      !/^[-\w]{43}$/.test(answer.key)
    )
      throw Error("Invalid grant");
    if (hello) {
      this.channel.accept(hello, answer.key, 2);
      this.version = 2;
      clearTimeout(this.deadline);
      // A relay-controlled upgrade header alone is never authorization.
      const desktop = "desktop" in answer && answer.desktop === true;
      const target = desktop && this.endpoint();
      if (target) {
        this.bridge = new HostBridge(this.endpoint, target,
          async bytes => {
            const packet = await packBridge(bytes);
            this.lifetime.signal.throwIfAborted();
            await this.write(encode(this.channel, packet.kind, 0, packet.data));
          }, this.drop);
      }
      // Standalone hosts discover the installed engine once at handshake.
      let version: unknown = target && target.version;
      if (target && version === "local") {
        const info = await requestBackendJson(target, { path: "/api/info", limit: 4096 },
          AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(5000)]));
        version = info && typeof info === "object" && "backendSha" in info ? info.backendSha : null;
      }
      const bridge = this.bridge && typeof version === "string" && /^[a-f0-9]{40}$/.test(version)
        ? { instance: this.bridge.instance, version } : null;
      await this.write(
        "2." + this.channel.hello + "." + this.channel.seal({ ready: true, ...(desktop ? { bridge } : {}) }),
      );
    } else {
      this.key = answer.key;
      await this.write(this.channel.hello);
    }
  }
  close() {
    clearTimeout(this.deadline);
    this.lifetime.abort();
    this.bridge?.wire.close();
    for (const job of this.jobs.values()) job.controller.abort();
    this.jobs.clear();
  }
  async receive(frame: Buffer, binary: boolean) {
    if (this.lifetime.signal.aborted) return;
    if (this.key && !binary) {
      this.channel.accept(frame.toString(), this.key);
      this.key = undefined;
      this.version = 1;
      clearTimeout(this.deadline);
      return this.write(this.channel.seal({ ready: true }));
    }
    if (!this.version || binary !== (this.version === 2))
      throw Error("Unexpected record");
    if (!binary) return this.handle(0, this.channel.open(frame.toString()));
    const { kind, id, body } = decode(this.channel, frame);
    if (kind === Frame.bridge && !id && this.bridge) {
      this.bridge.receive(body);
      return;
    }
    if (kind === Frame.ping && !body.length)
      return this.write(encode(this.channel, Frame.pong, id));
    if (kind === Frame.cancel && !body.length) {
      if (this.watch?.id === id) this.watch = undefined;
      this.jobs.get(id)?.controller.abort();
      this.jobs.delete(id);
      return;
    }
    if (kind === Frame.received && !body.length) {
      this.jobs.get(id)?.chunks.grant();
      return;
    }
    if (kind === Frame.credit && !body.length) {
      if (this.watch?.id === id) this.watch.credits.grant();
      return;
    }
    if ((kind !== Frame.request && kind !== Frame.watch) || id <= this.latest)
      throw Error("Invalid request");
    this.latest = id;
    const input: unknown = JSON.parse(body.toString());
    if (kind === Frame.watch) {
      // A watch may repeat only a cursor read. Never allow mutation replay.
      if (
        this.watch ||
        !input ||
        typeof input !== "object" ||
        !("op" in input) ||
        input.op !== "chat" ||
        !("after" in input) ||
        typeof input.after !== "string" ||
        !input.after ||
        "before" in input
      )
        throw Error("Invalid watch");
      const credits = new CreditWindow(2);
      this.watch = { id, credits };
      await this.handle(id, input, credits);
    } else await this.handle(id, input);
  }
  private async handle(id: number, request: unknown, credits?: CreditWindow) {
    if (this.jobs.size >= 2 || this.jobs.has(id)) throw Error("Channel busy");
    const job = new AbortController();
    const chunks = new CreditWindow(4, 16);
    this.jobs.set(id, { controller: job, chunks });
    let next = request;
    try {
      do {
        if (credits) await credits.take(job.signal);
        job.signal.throwIfAborted();
        const target = this.endpoint();
        if (!target) throw Error("Unavailable");
        const signal = AbortSignal.any([
          job.signal,
          AbortSignal.timeout(20000),
        ]);
        const start = Date.now();
        // Compatibility viewers keep the original narrow authority. The
        // host's local desktop credential belongs only to the native bridge.
        const value = await executeRemote(
          { url: target.url, version: target.version, headers: {} },
          next,
          signal,
          this.version === 2,
        );
        if (job.signal.aborted) return;
        await this.sendReply(id, value, job.signal, chunks);
        if (!credits) return;
        if (
          !request ||
          typeof request !== "object" ||
          !value ||
          typeof value !== "object" ||
          !("cursor" in value) ||
          typeof value.cursor !== "string" ||
          !value.cursor
        )
          throw Error("Invalid chat cursor");
        // Cap bursty providers and archived sessions that return immediately.
        const unchanged =
          next &&
          typeof next === "object" &&
          "after" in next &&
          next.after === value.cursor;
        const remaining = (unchanged ? 1500 : 50) - (Date.now() - start);
        if (remaining > 0)
          await delay(remaining, undefined, { signal: job.signal });
        next = { ...request, after: value.cursor };
      } while (!job.signal.aborted);
    } catch {
      if (!job.signal.aborted)
        await this.write(
          this.version === 2
            ? encode(this.channel, Frame.error, id)
            : this.channel.seal({ error: "Request failed" }),
        );
    } finally {
      if (this.jobs.get(id)?.controller === job) this.jobs.delete(id);
      if (this.watch?.id === id) this.watch = undefined;
    }
  }
  private async sendReply(
    id: number,
    value: unknown,
    signal: AbortSignal,
    chunks: CreditWindow,
  ) {
    if (this.version === 1) return this.write(this.channel.seal({ value }));
    const { data, end } = await encodeReply(value);
    // Don't queue a whole transcript ahead of a prompt or another peer.
    for (
      let offset = 0;
      offset < data.length && !signal.aborted;
      offset += chunkSize
    ) {
      const more = offset + chunkSize < data.length;
      if (more) await chunks.take(signal);
      if (signal.aborted) return;
      await this.write(
        encode(
          this.channel,
          more ? Frame.part : end,
          id,
          data.subarray(offset, offset + chunkSize),
        ),
      );
      if (more) await yieldTurn();
    }
  }
}
