import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

export type ComponentKind = 'ffmpeg' | 'onnx';

const documentation = /^(?:(?:license|licence|notice|readme|changelog|thirdpartynotices)(?:[.-].*)?|.*\.(?:md|map|d\.ts))$/i;

/** Fingerprint executable inputs. The release checksum still covers the entire archive. */
export async function componentKey(root: string, kind: ComponentKind, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256');
  hash.update(`elevenex-component-v2:${kind}\0`);
  let files = 0;
  let bytes = 0;
  async function visit(relative: string): Promise<void> {
    signal?.throwIfAborted();
    const path = join(root, relative);
    const info = await lstat(path);
    if (++files > 4096) throw new Error('Runtime component has too many files');
    if (info.isDirectory()) {
      for (const name of (await readdir(path)).sort()) {
        if (!documentation.test(name)) await visit(`${relative}/${name}`);
      }
      return;
    }
    if (!info.isFile() || (bytes += info.size) > 1024 ** 3) throw new Error('Invalid runtime component entry');
    if (relative.endsWith('/package.json')) {
      if (info.size > 64 * 1024) throw new Error('Runtime package manifest is too large');
      // Whitespace is cosmetic. Preserve key order for conditional exports.
      const manifest: unknown = JSON.parse(await readFile(path, { encoding: 'utf8', signal }));
      hash.update(JSON.stringify([relative, manifest]));
      return;
    }
    hash.update(JSON.stringify([relative, info.size]));
    for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
  }
  if (kind === 'ffmpeg') await visit(process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  else {
    const modules = await lstat(join(root, 'node_modules'));
    if (!modules.isDirectory()) throw new Error('Invalid ONNX Runtime package directory');
    await visit('node_modules/onnxruntime-common');
    await visit('node_modules/onnxruntime-node');
  }
  return hash.digest('hex');
}
