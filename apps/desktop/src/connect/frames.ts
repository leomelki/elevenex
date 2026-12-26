import { promisify } from "node:util";
import { deflateRaw, inflateRaw } from "node:zlib";
import type { HostChannel } from "./channel";

// V2 record type and stream ID are authenticated inside each AEAD record.
// Only the relay routing prefix is visible on the host leg.
export const Frame = {
  request: 1,
  cancel: 2,
  ping: 3,
  pong: 4,
  part: 5,
  end: 6,
  compressedEnd: 7,
  error: 8,
  watch: 9,
  credit: 10,
  received: 11,
  bridge: 12,
  bridgeCompressed: 13,
} as const;
const header = 5;
const tag = 16;
export const chunkSize = 16 * 1024;
export const maxRequest = 128 * 1024 - header - tag;
const maxReply = 4 * 1024 * 1024;
const compress = promisify(deflateRaw);
const decompress = promisify(inflateRaw);

export function encode(
  channel: HostChannel,
  kind: number,
  id: number,
  body?: Buffer,
): Buffer {
  const data = Buffer.allocUnsafe(header + (body?.length ?? 0));
  data[0] = kind;
  data.writeUInt32BE(id, 1);
  body?.copy(data, header);
  return channel.encrypt(data);
}
export function decode(channel: HostChannel, data: Buffer) {
  if (data.length < header + tag || data.length > 128 * 1024)
    throw Error("Invalid record size");
  const plain = channel.decrypt(data);
  return {
    kind: plain.readUInt8(0),
    id: plain.readUInt32BE(1),
    body: plain.subarray(header),
  };
}

// Independent dictionaries: prompts, authentication and prior responses never
// share compressor state. Incompressible and small replies stay uncompressed.
export async function packBridge(bytes: Buffer) {
  // Binary backend data only. Control records, forwarded ports and all
  // client requests (including HTTP credentials) remain uncompressed.
  if (bytes[0] === 0 && bytes.length >= 4096) {
    const packed = await compress(bytes, { level: 1 });
    if (packed.length < bytes.length * 0.9) return { kind: Frame.bridgeCompressed, data: packed };
  }
  return { kind: Frame.bridge, data: bytes };
}

export async function unpackBridge(bytes: Buffer) {
  // One Wire data header plus its bounded binary packet.
  return decompress(bytes, { maxOutputLength: 9 + 64 * 1024 });
}

export async function encodeReply(value: unknown) {
  const raw = Buffer.from(JSON.stringify(value));
  if (raw.length > maxReply) throw Error("Oversized response");
  if (raw.length >= 2048) {
    const packed = await compress(raw, { level: 1 });
    if (packed.length < raw.length * 0.9)
      return { data: packed, end: Frame.compressedEnd };
  }
  return { data: raw, end: Frame.end };
}

export class Reply {
  private readonly parts: Buffer[] = [];
  private size = 0;
  private complete = false;
  add(body: Buffer, kind: number): Promise<unknown> | undefined {
    if (
      this.complete ||
      !body.length ||
      body.length > chunkSize ||
      this.size + body.length > maxReply
    )
      throw Error("Invalid response size");
    this.size += body.length;
    this.parts.push(body);
    if (kind === Frame.part) {
      if (body.length !== chunkSize) throw Error("Short intermediate record");
      return;
    }
    if (kind !== Frame.end && kind !== Frame.compressedEnd)
      throw Error("Invalid response type");
    this.complete = true;
    return this.finish(kind === Frame.compressedEnd);
  }
  private async finish(compressed: boolean): Promise<unknown> {
    const data =
      this.parts.length === 1
        ? this.parts[0]!
        : Buffer.concat(this.parts, this.size);
    const raw = compressed
      ? await decompress(data, { maxOutputLength: maxReply })
      : data;
    return JSON.parse(raw.toString());
  }
}
