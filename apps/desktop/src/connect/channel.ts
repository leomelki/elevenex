import {
  createCipheriv,
  createDecipheriv,
  createECDH,
  createHash,
  hkdfSync,
} from "node:crypto";

export function hostToken(secret: string): string {
  return createHash("sha256")
    .update("11x-host-v1:" + secret)
    .digest("base64url");
}

function nonce(counter: number): Buffer {
  const iv = Buffer.alloc(12);
  iv.writeUInt32BE(counter, 8);
  return iv;
}

/** One ephemeral handshake. Never re-key this instance on a relay message. */
export class HostChannel {
  constructor(private readonly role: "host" | "desktop" = "host") {}
  private exchange = createECDH("prime256v1");
  readonly hello = this.exchange.generateKeys("base64");
  private reader?: ArrayBuffer;
  private writer?: ArrayBuffer;
  private incoming = 0;
  private outgoing = 0;

  accept(peer: string, secret: string, version: 1 | 2 = 1): void {
    if (this.reader || !/^B[A-Za-z0-9+/]{86}=$/.test(peer))
      throw Error("Bad handshake");
    const shared = this.exchange.computeSecret(peer, "base64");
    const [host, peerKey] =
      this.role === "host" ? [this.hello, peer] : [peer, this.hello];
    const key = (role: string) =>
      hkdfSync(
        "sha256",
        secret,
        shared,
        "11x-v" + version + ":" + host + ":" + peerKey + ":" + role,
        32,
      );
    this.reader = key(this.role === "host" ? "browser" : "host");
    this.writer = key(this.role === "host" ? "host" : "browser");
  }
  open(frame: string): unknown {
    if (
      !this.reader ||
      frame.length > (this.role === "host" ? 131072 : 6291456)
    )
      throw Error("Bad frame");
    return JSON.parse(this.decrypt(Buffer.from(frame, "base64")).toString());
  }
  decrypt(data: Buffer): Buffer {
    if (!this.reader || data.length < 16)
      throw Error("Invalid encrypted record");
    const decipher = createDecipheriv(
      "aes-256-gcm",
      this.reader,
      nonce(this.incoming++),
    );
    decipher.setAuthTag(data.subarray(-16));
    return Buffer.concat([
      decipher.update(data.subarray(0, -16)),
      decipher.final(),
    ]);
  }
  seal(value: unknown): string {
    return this.encrypt(Buffer.from(JSON.stringify(value))).toString("base64");
  }
  encrypt(bytes: Buffer): Buffer {
    if (!this.writer) throw Error("No handshake");
    const cipher = createCipheriv(
      "aes-256-gcm",
      this.writer,
      nonce(this.outgoing++),
    );
    return Buffer.concat([
      cipher.update(bytes),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
  }
}
