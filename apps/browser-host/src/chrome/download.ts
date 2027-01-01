import { createHash } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import { z } from 'zod';

export const workflowLimit = 32 * 1024 * 1024;
export const workflowChunk = 48 * 1024;

const target = z.object({
  tabId: z.string().uuid(), requestId: z.string().uuid(),
  generation: z.number().int().positive().safe(),
}).strict();
export const downloadRequest = z.union([
  target.extend({ part: z.object({ kind: z.literal('inspect') }).strict() }),
  target.extend({
    token: z.string().uuid(),
    part: z.object({ kind: z.literal('read'), offset: z.number().int().min(0).max(workflowLimit - 1) }).strict(),
  }),
]);
export type DownloadRequest = z.infer<typeof downloadRequest>;
export type DownloadReceipt =
  | { kind: 'inspect'; token: string; name: string; origin: string | null; size: number }
  | { kind: 'read'; token: string; offset: number; size: number; data: string };

export function downloadOrigin(address: string): string | null {
  if (!/^https?:\/\//i.test(address)) return null;
  try {
    const url = new URL(address);
    if (url.origin.length <= 2048) return url.origin;
  } catch { /* No trustworthy network origin. */ }
  return null;
}

/** Use one basename for both review and saving. Never truncate away a suffix. */
export function downloadName(suggestion: string): string {
  const name = suggestion.split(/[/\\]/u).at(-1)!
    .replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}:<>"|?*∕⁄／＼]/gu, '_')
    .replace(/\s+/gu, ' ').replace(/^[. ]+|[. ]+$/gu, '');
  if (!name || name.length > 200 || /^(con|prn|aux|nul|com[1-9]|lpt[1-9]) *(\.|$)/iu.test(name)) return 'download';
  return name;
}

export async function readChunk(file: FileHandle, size: number, offset: number, scratch?: Buffer): Promise<Buffer> {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > size || size > workflowLimit) throw new Error('Download exceeds bounds');
  const length = Math.min(workflowChunk, size - offset);
  const buffer = scratch ? scratch.subarray(0, length) : Buffer.alloc(length);
  const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
  if (bytesRead !== length) throw new Error('Incomplete download');
  return buffer;
}

const digest = (data: Buffer) => createHash('sha256').update(data).digest();

/** Pin each chunk before advertising completion. An open handle alone allows
 * in-place rewrites. Keep at most 683 digests instead of a second 32 MiB copy. */
export interface CompletedDownload {
  readonly origin: string | null;
  readonly size: number;
  check(): Promise<void>;
  read(offset: number): Promise<Buffer>;
}

export async function completedDownload(file: FileHandle, origin: string | null): Promise<CompletedDownload> {
  const initial = await file.stat({ bigint: true });
  if (!initial.isFile() || initial.size > workflowLimit) throw new Error('Download exceeds bounds');
  const size = Number(initial.size), chunks: Buffer[] = [];
  const check = async () => {
    const now = await file.stat({ bigint: true });
    if (now.size !== initial.size || now.mtimeNs !== initial.mtimeNs || now.ctimeNs !== initial.ctimeNs)
      throw new Error('Download changed');
  };
  const scratch = Buffer.alloc(Math.min(workflowChunk, size));
  for (let offset = 0; offset < size; offset += workflowChunk)
    chunks.push(digest(await readChunk(file, size, offset, scratch)));
  await check();
  return {
    origin, size, check,
    async read(offset: number) {
      const buffer = await readChunk(file, size, offset);
      await check();
      const expected = chunks[offset / workflowChunk];
      if (size && (!expected || !digest(buffer).equals(expected))) throw new Error('Download changed');
      return buffer;
    },
  };
}
