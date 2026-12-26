import { connect, type Socket } from "node:net";
import { randomUUID } from "node:crypto";
import { SocketChannels, type WireMessage } from "../remote/wire";
import { BrowserDestinations } from "../remote/browser-destination";
import { needsDesktopViewerAccess } from "../remote/desktop-viewer-routes";
import type { BackendEndpoint } from "../backend-client/transport";
import { backendOperationUrl } from "../backend-client/transport";
import { RelayBridge } from "./bridge";

// The desktop loopback backend requires a local credential where the SSH
// runtime uses a private socket. Never send that credential over the relay
// or inject it into forwarded apps, browser traffic, or arbitrary URLs.
function authorize(bytes: Buffer, target: BackendEndpoint) {
  const end = bytes.indexOf("\r\n");
  if (end < 0 || end > 16384) throw Error("Invalid desktop request");
  const line = bytes.toString("latin1", 0, end);
  const key = target.headers["X-Elevenex-Code-Access"];
  if (!key || !/^[a-f0-9]{64}$/.test(key)) return bytes;
  if (!needsDesktopViewerAccess(line) &&
      !/^(?:GET|POST|DELETE|PATCH) \/api\/(?:code-workspaces|desktop-workspace\/tasks\/[1-9]\d*\/(?:artefacts|terminals))(?:[/?][^ ]*)? HTTP\/1\.[01]$/.test(line) &&
      !/^GET \/desktop-terminal\/v1\?[^ ]+ HTTP\/1\.1$/.test(line)) return bytes;
  return Buffer.concat([bytes.subarray(0, end), Buffer.from("\r\nX-Elevenex-Code-Access: " + key), bytes.subarray(end)]);
}

/** Only constructed after the authority has confirmed an enrolled desktop.
 * Port zero always resolves locally to the specific backend we authenticated. */
export class HostBridge extends RelayBridge {
  readonly instance = randomUUID();
  constructor(endpoint: () => BackendEndpoint | null, target: BackendEndpoint,
              send: (bytes: Buffer) => Promise<void>, drop: () => void) {
    super(send, drop);
    const port = Number(backendOperationUrl(target, "/api/info").port);
    if (!port) throw Error("Missing desktop endpoint");
    const channels = new SocketChannels(this.wire, true);
    const destinations = new BrowserDestinations();
    const probes = new Set<Socket>();
    this.wire.once("closed", () => {
      destinations.close();
      for (const socket of probes) socket.destroy();
    });
    this.wire.on("message", (frame: WireMessage) => {
      const current = endpoint();
      if (current?.url !== target.url || current.version !== target.version ||
          current.headers["X-Elevenex-Code-Access"] !== target.headers["X-Elevenex-Code-Access"]) {
        this.wire.close();
        return;
      }
      switch (frame.type) {
        case "ping":
          this.wire.send({ type: "pong", id: frame.id, ready: true, instance: this.instance });
          break;
        case "open":
          if (frame.port === 0) {
            channels.accept(frame.id, port, "", "127.0.0.1", undefined, true, bytes => authorize(bytes, target));
          } else channels.accept(frame.id, frame.port, "", frame.host);
          break;
        case "browser-open":
          channels.acceptBrowser(frame.id, frame.host, frame.port, (host, port) => destinations.resolve(host, port));
          break;
        case "probe": {
          if (!frame.port || probes.size >= 32) throw Error("Invalid service probe");
          const socket = connect(frame.port, frame.host ?? "127.0.0.1");
          probes.add(socket);
          const finish = (available: boolean) => {
            if (!probes.delete(socket)) return;
            socket.destroy();
            try { this.wire.send({ type: "probed", id: frame.id, available }); }
            catch { this.wire.close(); }
          };
          socket.once("connect", () => finish(true));
          socket.once("error", () => finish(false));
          socket.setTimeout(3000, () => finish(false));
          break;
        }
      }
    });
  }
}
