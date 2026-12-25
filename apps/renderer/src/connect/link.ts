const utf8 = new TextEncoder();
function decode(value: string) {
  return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
}
function encode(value: ArrayBuffer) {
  return btoa(String.fromCharCode(...new Uint8Array(value)));
}
export async function channelKey(secret: string) {
  if (typeof secret !== "string" || !/^[-\w]{43}$/.test(secret))
    throw Error("Invalid channel");
  return crypto.subtle.importKey("raw", utf8.encode(secret), "HKDF", false, [
    "deriveKey",
  ]);
}

function nonce(n: number) {
  const iv = new Uint8Array(12);
  new DataView(iv.buffer).setUint32(8, n);
  return iv;
}

export async function browserChannel(key: CryptoKey, hello: string) {
  const params = { name: "ECDH", namedCurve: "P-256" };
  const peer = await crypto.subtle.importKey(
    "raw",
    decode(hello),
    params,
    false,
    [],
  );
  const pair = await crypto.subtle.generateKey(params, false, ["deriveBits"]);
  const reply = encode(await crypto.subtle.exportKey("raw", pair.publicKey));
  const salt = await crypto.subtle.deriveBits(
    { name: "ECDH", public: peer },
    pair.privateKey,
    256,
  );
  const derive = (role: string, usage: KeyUsage) =>
    crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt,
        info: utf8.encode("11x-v1:" + hello + ":" + reply + ":" + role),
      },
      key,
      { name: "AES-GCM", length: 256 },
      false,
      [usage],
    );
  const [writer, reader] = await Promise.all([
    derive("browser", "encrypt"),
    derive("host", "decrypt"),
  ]);
  let sent = 0,
    received = 0;
  return {
    reply,
    async seal(value: unknown) {
      const bytes = utf8.encode(JSON.stringify(value));
      if (bytes.length > 95000 || sent >= 2 ** 32)
        throw Error("Request too large");
      return encode(
        await crypto.subtle.encrypt(
          { name: "AES-GCM", iv: nonce(sent++) },
          writer,
          bytes,
        ),
      );
    },
    async open(frame: string) {
      if (received >= 2 ** 32) throw Error("Expired");
      const bytes = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: nonce(received++) },
        reader,
        decode(frame),
      );
      return JSON.parse(new TextDecoder().decode(bytes));
    },
  };
}

/** One ordered request at a time. Only the view may choose to retry a read. */
export class Link {
  private socket?: WebSocket;
  private channel?: Awaited<ReturnType<typeof browserChannel>>;
  private pending?: (error: Error) => void;
  private readonly id: string;
  private readonly authorize: (
    id: string,
    signal: AbortSignal,
  ) => Promise<{ key: string; ticket: string }>;
  private controller?: AbortController;
  constructor(
    id: string,
    authorize: (
      id: string,
      signal: AbortSignal,
    ) => Promise<{ key: string; ticket: string }>,
  ) {
    this.id = id;
    this.authorize = authorize;
  }
  observer() {
    return new Link(this.id, this.authorize);
  }
  close() {
    this.controller?.abort();
    this.pending?.(Error("Connection interrupted."));
    this.socket?.close();
    this.socket = undefined;
    this.channel = undefined;
  }
  private receive(socket: WebSocket) {
    return new Promise<string>((resolve, reject) => {
      this.pending = reject;
      socket.onclose = socket.onerror = () =>
        reject(Error("Machine unavailable."));
      socket.onmessage = (event) =>
        typeof event.data === "string" && event.data.length < 6291456
          ? resolve(event.data)
          : reject(Error("Invalid message"));
    });
  }
  async request(input: unknown): Promise<unknown> {
    const timer = setTimeout(() => this.close(), 25000);
    try {
      if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
        const controller = (this.controller = new AbortController());
        const grant = await this.authorize(this.id, controller.signal);
        const key = await channelKey(grant.key);
        controller.signal.throwIfAborted();
        const ws = (this.socket = new WebSocket(
          "wss://stream.elevenex.app/join",
          "join." + grant.ticket,
        ));
        const channel = await browserChannel(key, await this.receive(ws));
        if (ws !== this.socket || ws.readyState !== WebSocket.OPEN)
          throw Error("Offline");
        ws.send(channel.reply);
        const proof = await channel.open(await this.receive(ws));
        if (proof.ready !== true || this.socket !== ws)
          throw Error("Handshake failed");
        this.channel = channel;
      }
      const channel = this.channel,
        ws = this.socket;
      if (!channel) throw Error("Offline");
      const frame = await channel.seal(input);
      if (ws.readyState !== WebSocket.OPEN) throw Error("Offline");
      ws.send(frame);
      const result = await channel.open(await this.receive(ws));
      if (result.error) throw Error(result.error);
      return result.value;
    } catch (error) {
      this.close();
      throw error;
    } finally {
      clearTimeout(timer);
      this.pending = undefined;
    }
  }
}
