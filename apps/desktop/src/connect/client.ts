import WebSocket from "ws";
import { HostChannel } from "./channel";
import { accounts, deviceRequest } from "./enrollment";

/** Each connection carries one ordered request at a time. Never replay a send. */
export class DesktopLink {
  private socket?: WebSocket;
  private channel?: HostChannel;
  private readonly lifetime = new AbortController();
  private busy = false;
  constructor(
    private readonly credential: string,
    private readonly target: string,
    private readonly origin = accounts,
    private readonly address = "wss://stream.elevenex.app/join",
  ) {}

  private receive(ws: WebSocket, signal: AbortSignal) {
    return new Promise<string>((resolve, reject) => {
      const clear = () => {
        ws.off("message", message);
        ws.off("close", fail);
        signal.removeEventListener("abort", fail);
      };
      const fail = () => {
        clear();
        reject(Error("Connection interrupted"));
      };
      const message = (data: WebSocket.RawData, binary: boolean) => {
        if (binary) return fail();
        clear();
        resolve(data.toString());
      };
      if (signal.aborted || ws.readyState >= WebSocket.CLOSING) return fail();
      ws.once("message", message);
      ws.once("close", fail);
      signal.addEventListener("abort", fail, { once: true });
    });
  }
  private async connect(signal: AbortSignal) {
    const grant = await deviceRequest(
      "join",
      { id: this.target },
      signal,
      this.credential,
      this.origin,
    );
    if (
      !("key" in grant) ||
      typeof grant.key !== "string" ||
      !/^[-\w]{43}$/.test(grant.key) ||
      !("ticket" in grant) ||
      typeof grant.ticket !== "string" ||
      !/^[-\w]{43}$/.test(grant.ticket)
    )
      throw Error("Invalid authorization");
    signal.throwIfAborted();
    const ws = (this.socket = new WebSocket(
      this.address,
      "join." + grant.ticket,
      {
        maxPayload: 6 * 1024 * 1024,
        perMessageDeflate: false,
        handshakeTimeout: 10000,
      },
    ));
    ws.on("error", () => ws.terminate());
    const channel = new HostChannel("desktop");
    channel.accept(await this.receive(ws, signal), grant.key);
    ws.send(channel.hello);
    const proof = channel.open(await this.receive(ws, signal));
    if (
      !proof ||
      typeof proof !== "object" ||
      !("ready" in proof) ||
      proof.ready !== true
    )
      throw Error("Invalid host confirmation");
    this.channel = channel;
  }
  async request(input: unknown): Promise<unknown> {
    if (this.busy || this.lifetime.signal.aborted)
      throw Error("Channel unavailable");
    this.busy = true;
    const signal = AbortSignal.any([
      this.lifetime.signal,
      AbortSignal.timeout(30000),
    ]);
    try {
      if (this.socket?.readyState !== WebSocket.OPEN)
        await this.connect(signal);
      const ws = this.socket,
        channel = this.channel;
      signal.throwIfAborted();
      if (!ws || !channel || ws.readyState !== WebSocket.OPEN)
        throw Error("Machine offline");
      ws.send(channel.seal(input));
      const reply = channel.open(await this.receive(ws, signal));
      if (!reply || typeof reply !== "object" || !("value" in reply))
        throw Error("Remote operation failed");
      return reply.value;
    } catch (error) {
      this.disconnect();
      throw error;
    } finally {
      this.busy = false;
    }
  }
  private disconnect() {
    this.socket?.terminate();
    this.socket = undefined;
    this.channel = undefined;
  }
  close() {
    this.lifetime.abort();
    this.disconnect();
  }
}
