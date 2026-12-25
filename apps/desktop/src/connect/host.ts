import { deviceRequest, accounts } from "./enrollment";
import WebSocket from "ws";
import { HostChannel, hostToken } from "./channel";
import { executeRemote } from "./operations";
import type { BackendEndpoint } from "../backend-client/transport";

export function connectHost(
  secret: string,
  endpoint: () => BackendEndpoint | null,
  url = "wss://stream.elevenex.app/host",
  authority = accounts,
  revoked?: () => void,
) {
  let stopped = false,
    attempts = 0,
    online = false;
  const lifetime = new AbortController();
  let socket: WebSocket | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  function dial() {
    if (stopped) return;
    const ws = (socket = new WebSocket(url, {
      headers: { Authorization: "Bearer " + hostToken(secret) },
      handshakeTimeout: 10000,
      maxPayload: 132000,
      perMessageDeflate: false,
    }));
    const clients = new Map<
      string,
      {
        channel: HostChannel;
        abort: AbortController;
        key?: string;
        busy: boolean;
      }
    >();
    let lastPing = Date.now();
    const watchdog = setInterval(() => {
      if (Date.now() - lastPing > 50000) ws.terminate();
    }, 10000);
    ws.on("ping", () => {
      lastPing = Date.now();
    });
    ws.on("open", () => {
      online = true;
      attempts = 0;
    });
    let rejected = false;
    ws.on("unexpected-response", (_request, response) => {
      rejected = response.statusCode === 403;
      response.destroy();
      ws.terminate();
    });
    ws.on("error", () => ws.terminate());
    ws.on("close", async () => {
      online = false;
      clearInterval(watchdog);
      for (const client of clients.values()) client.abort.abort();
      clients.clear();
      if (rejected && !stopped) {
        const result = await deviceRequest(
          "directory",
          {},
          lifetime.signal,
          secret,
          authority,
        ).catch(() => null);
        if (!stopped && result && "revoked" in result) {
          stopped = true;
          revoked?.();
          return;
        }
      }
      if (!stopped)
        retry = setTimeout(
          dial,
          Math.min(15000, 800 * 2 ** attempts++) * (0.75 + Math.random() / 2),
        );
    });
    ws.on("message", async (data) => {
      if (stopped) return;
      const frame = data.toString(),
        peer = frame.slice(0, 36),
        body = frame.slice(37);
      if (!/^[a-f0-9-]{36}$/.test(peer) || frame[36] !== ".") return;
      const send = (value: string) => {
        if (
          ws.readyState !== WebSocket.OPEN ||
          ws.bufferedAmount > 6 * 1024 * 1024
        )
          return ws.terminate();
        ws.send(peer + "." + value);
      };
      const client = clients.get(peer);
      if (/^\+[\w-]{43}$/.test(body) && !client && clients.size < 8) {
        const channel = new HostChannel(),
          abort = new AbortController();
        const entry = { channel, abort, busy: true };
        clients.set(peer, entry);
        try {
          const answer = await deviceRequest(
            "redeem",
            { ticket: body.slice(1) },
            abort.signal,
            secret,
            authority,
          );
          if (
            !("key" in answer) ||
            typeof answer.key !== "string" ||
            !/^[-\w]{43}$/.test(answer.key)
          )
            throw Error();
          if (!stopped && clients.get(peer) === entry) {
            clients.set(peer, { channel, abort, busy: false, key: answer.key });
            send(channel.hello);
          }
        } catch {
          if (clients.get(peer) === entry) clients.delete(peer);
        }
        return;
      }
      if (!client) return;
      const { channel, abort } = client;
      try {
        if (body === "-" || client.busy) throw Error("Closed");
        if (client.key) {
          channel.accept(body, client.key);
          delete client.key;
          send(channel.seal({ ready: true }));
          return;
        }
        const request = channel.open(body);
        client.busy = true;
        const target = endpoint();
        const signal = AbortSignal.any([
          abort.signal,
          AbortSignal.timeout(20000),
        ]);
        const result = target
          ? await executeRemote(target, request, signal).then(
              (value) => ({ value }),
              () => ({ error: "Request failed" }),
            )
          : { error: "Open the local workspace on this machine first." };
        if (!abort.signal.aborted && !stopped) send(channel.seal(result));
        client.busy = false;
      } catch {
        abort.abort();
        clients.delete(peer);
      }
    });
  }
  dial();
  return {
    online: () => online,
    stop() {
      stopped = true;
      lifetime.abort();
      clearTimeout(retry);
      socket?.terminate();
    },
  };
}
