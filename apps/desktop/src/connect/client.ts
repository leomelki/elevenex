import WebSocket from "ws";
import { setTimeout as delay } from "node:timers/promises";
import type { ConnectOperation } from "@elevenex/shared";
import { HostChannel } from "./channel";
import { accounts, deviceRequest } from "./enrollment";
import { retryDelay } from "./health";
import { DesktopSession, RemoteRejected } from "./session";

function receive(ws: WebSocket, signal: AbortSignal) {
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
      if (binary || !Buffer.isBuffer(data) || data.length > 1024) return fail();
      clear();
      resolve(data.toString());
    };
    if (signal.aborted || ws.readyState >= WebSocket.CLOSING) return fail();
    ws.once("message", message);
    ws.once("close", fail);
    signal.addEventListener("abort", fail, { once: true });
  });
}

/** One selected workspace owns each link. A new transport always uses a fresh
 * authorization and fresh keys. Callers resume using application cursors. */
export class DesktopLink {
  private modern = false;
  private readonly lifetime = new AbortController();
  private session?: DesktopSession;
  private dialing?: Promise<DesktopSession>;
  private retry?: ReturnType<typeof setTimeout>;
  private failures = 0;
  private keepWarm = false;
  private connected?: boolean;
  private changed?: (connected: boolean) => void;
  private attempt?: AbortController;
  constructor(
    private readonly credential: string,
    private readonly target: string,
    private readonly origin = accounts,
    private readonly address = "wss://stream.elevenex.app/join",
  ) {}

  get multiplexed() {
    return this.modern;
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
    const channel = new HostChannel("desktop");
    // Carry only the public ephemeral key on upgrade. V1 relays ignore it.
    const ws = new WebSocket(this.address, "join." + grant.ticket, {
      headers: { "X-Elevenex-Key": channel.hello },
      maxPayload: 6 * 1024 * 1024,
      perMessageDeflate: false,
      handshakeTimeout: 10000,
    });
    let bytesRead = () => 0;
    ws.once("upgrade", (response) => {
      const socket = response.socket;
      bytesRead = () => socket.bytesRead;
    });
    ws.on("error", () => ws.terminate());
    try {
      const hello = await receive(ws, signal);
      const v2 = hello.startsWith("2.");
      let proof: unknown;
      if (v2) {
        const [, peer, confirmation] = hello.split(".");
        if (!peer || !confirmation) throw Error("Missing host confirmation");
        channel.accept(peer, grant.key, 2);
        proof = channel.open(confirmation);
      } else {
        channel.accept(hello, grant.key);
        ws.send(channel.hello);
        proof = channel.open(await receive(ws, signal));
      }
      signal.throwIfAborted();
      if (
        ws.readyState !== WebSocket.OPEN ||
        !proof ||
        typeof proof !== "object" ||
        !("ready" in proof) ||
        proof.ready !== true
      )
        throw Error("Invalid host confirmation");
      const session: DesktopSession = new DesktopSession(
        ws,
        channel,
        v2,
        () => {
          if (this.session === session) {
            this.session = undefined;
            this.schedule();
          }
        },
        bytesRead,
        v2 && "bridge" in proof ? proof.bridge : undefined,
      );
      this.modern = v2;
      this.session = session;
      this.publish(true);
      return session;
    } catch (error) {
      ws.terminate();
      throw error;
    }
  }
  // RemoteConnection owns recovery for the native workspace. An interrupted
  // stream must never be attached to a subsequent handshake.
  async nativeSession(signal: AbortSignal) {
    signal.throwIfAborted();
    return this.connect(AbortSignal.any([signal, this.lifetime.signal]));
  }
  private publish(connected: boolean) {
    if (this.lifetime.signal.aborted || connected === this.connected) return;
    this.connected = connected;
    this.changed?.(connected);
  }
  private schedule() {
    this.publish(false);
    if (!this.keepWarm || this.lifetime.signal.aborted || this.retry) return;
    this.retry = setTimeout(() => {
      this.retry = undefined;
      this.warm();
    }, retryDelay(this.failures++));
  }
  private ready() {
    if (this.lifetime.signal.aborted)
      return Promise.reject<DesktopSession>(Error("Workspace closed"));
    if (this.session?.available) return Promise.resolve(this.session);
    if (this.dialing) return this.dialing;
    clearTimeout(this.retry);
    this.retry = undefined;
    this.attempt = new AbortController();
    const signal = AbortSignal.any([
      this.lifetime.signal,
      this.attempt.signal,
      // Surface a dead route quickly on the first attempt. Give a genuinely
      // slow handshake more time on subsequent attempts.
      AbortSignal.timeout(this.failures ? 15000 : 7500),
    ]);
    this.dialing = this.connect(signal)
      .catch((error) => {
        this.schedule();
        throw error;
      })
      .finally(() => {
        this.dialing = undefined;
        this.attempt = undefined;
      });
    return this.dialing;
  }
  warm(changed?: (connected: boolean) => void) {
    if (changed) this.changed = changed;
    this.keepWarm = true;
    void this.ready().catch(() => undefined);
  }
  cancelWait() {
    this.session?.stopWatching();
  }
  networkChanged() {
    if (this.lifetime.signal.aborted) return;
    this.failures = 0;
    if (this.session?.available) this.session.probe();
    else if (this.attempt) this.attempt.abort();
    else if (this.keepWarm) this.warm();
  }
  async request(
    input: ConnectOperation,
    signal = this.lifetime.signal,
  ): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      // The warm dialer owns failed handshakes. Only retry a read that
      // lost its already established session.
      const session = await this.ready();
      try {
        const reply = await session.request(input, signal);
        this.failures = 0;
        return reply;
      } catch (error) {
        // Replay only a read whose transport was interrupted.
        if (
          session.available ||
          input.op === "send" ||
          error instanceof RemoteRejected ||
          attempt ||
          signal.aborted ||
          this.lifetime.signal.aborted
        )
          throw error;
        await delay(retryDelay(0), undefined, {
          signal: AbortSignal.any([signal, this.lifetime.signal]),
        });
      }
    }
  }
  close() {
    this.keepWarm = false;
    this.changed = undefined;
    this.lifetime.abort();
    clearTimeout(this.retry);
    this.session?.close();
  }
}
