import { deviceRequest, accounts } from "./enrollment";
import WebSocket from "ws";
import { hostToken } from "./channel";
import { HostPeer } from "./peer";
import { LinkHealth, retryDelay } from "./health";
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
  let health: LinkHealth | undefined;
  function dial() {
    retry = undefined;
    if (stopped) return;
    const ws = (socket = new WebSocket(url, {
      headers: {
        Authorization: "Bearer " + hostToken(secret),
        "X-Elevenex-Connect": "2",
      },
      handshakeTimeout: 10000,
      maxPayload: 132000,
      perMessageDeflate: false,
    }));
    const clients = new Map<string, HostPeer>();
    let connected = 0;
    let bytesRead = () => 0;
    ws.once("upgrade", response => {
      const socket = response.socket;
      bytesRead = () => socket.bytesRead;
    });
    ws.once("open", () => {
      online = true;
      connected = Date.now();
      health = new LinkHealth(
        (id) => ws.ping(String(id)),
        () => ws.terminate(),
        bytesRead,
      );
      ws.on("pong", (data) => health?.received(Number(data.toString())));
    });
    let rejected = false;
    ws.on("unexpected-response", (_request, response) => {
      rejected = response.statusCode === 403;
      response.destroy();
      ws.terminate();
    });
    ws.on("error", () => ws.terminate());
    ws.once("close", async () => {
      online = false;
      health?.stop();
      health = undefined;
      for (const client of clients.values()) client.close();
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
      if (connected && Date.now() - connected > 15000) attempts = 0;
      if (!stopped) retry = setTimeout(dial, retryDelay(attempts++));
    });
    ws.on("message", (data, binary) => {
      if (stopped || !Buffer.isBuffer(data) || data[36] !== 46) return;
      const peer = data.subarray(0, 36).toString();
      if (!/^[a-f0-9-]{36}$/.test(peer)) return;
      const body = data.subarray(37);
      let client = clients.get(peer);
      const drop = (notify = true) => {
        if (!client || client !== clients.get(peer)) return;
        clients.delete(peer);
        client.close();
        if (notify && ws.readyState === WebSocket.OPEN) ws.send(peer + ".-");
      };
      if (!binary && body.length === 1 && body[0] === 45) {
        drop(false);
        return;
      }
      if (client) {
        void client.receive(body, binary).catch(() => drop());
        return;
      }
      if (binary || clients.size >= 8) return;
      const match = /^\+([\w-]{43})(?:\.(B[A-Za-z0-9+/]{86}=))?$/.exec(
        body.toString(),
      );
      if (!match) return;
      const prefix = Buffer.from(peer + ".");
      client = new HostPeer(
        endpoint,
        (value) =>
          new Promise<void>((resolve, reject) => {
            if (
              stopped ||
              ws.readyState !== WebSocket.OPEN ||
              client !== clients.get(peer) ||
              ws.bufferedAmount > 6 * 1024 * 1024
            ) {
              reject(Error("Peer unavailable"));
              return;
            }
            // Legacy replies are a single frame: let them drain before a
            // heartbeat that would otherwise be queued behind the transfer.
            if (typeof value === "string" && value.length >= 65536)
              health?.legacyTransfer();
            ws.send(
              typeof value === "string"
                ? peer + "." + value
                : Buffer.concat([prefix, value]),
              (error) => (error ? reject(error) : resolve()),
            );
          }),
        () => { if (!stopped) drop(); },
      );
      clients.set(peer, client);
      void client
        .start(secret, authority, match[1]!, match[2])
        .catch(() => drop());
    });
  }
  dial();
  return {
    online: () => online,
    networkChanged() {
      if (stopped) return;
      attempts = 0;
      if (health) health.probe();
      else if (socket?.readyState === WebSocket.CONNECTING) socket.terminate();
      else if (retry) {
        clearTimeout(retry);
        retry = undefined;
        dial();
      }
    },
    stop() {
      stopped = true;
      lifetime.abort();
      clearTimeout(retry);
      health?.stop();
      socket?.terminate();
    },
  };
}
