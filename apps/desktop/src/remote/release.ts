import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** What desktops and engines say to each other: `PROTOCOL` in `apps/engine/crates/remote/src/lib.rs`. */
export const ENGINE_PROTOCOL = 1;

/** One engine for other computers, packed with gzip. */
export interface EngineFile {
  /** SHA-256 of the program and of the file it is packed in. */
  readonly digest: string;
  readonly packed: string;
  readonly bytes: number;
  /** When its source was committed, or in development when it was built, in seconds. */
  readonly built: number;
  /** Where the machine itself can fetch the file. */
  readonly url?: string;
  /** Where it is on this computer. */
  readonly path?: string;
}

/** The name of an engine's folder on every machine it is brought to. */
export function engineId(file: EngineFile): string {
  return `${ENGINE_PROTOCOL}-${file.built}-${file.digest.slice(0, 16)}`;
}

export function engineFile(value: unknown): EngineFile {
  const { digest, packed, bytes, built, url, path } = (value ?? {}) as Partial<Record<keyof EngineFile, unknown>>;
  const isDigest = (text: unknown): text is string => typeof text === 'string' && /^[a-f0-9]{64}$/.test(text);
  if (!isDigest(digest) || !isDigest(packed) || !Number.isSafeInteger(bytes) || Number(bytes) < 1 || Number(bytes) > 256 * 1024 * 1024 ||
      !Number.isSafeInteger(built) || Number(built) < 1 ||
      url !== undefined && (typeof url !== 'string' || !/^https:\/\/github\.com\/leomelki\/elevenex\/releases\/download\/[a-z0-9.-]+\/[a-z0-9.-]+$/.test(url)) ||
      path !== undefined && typeof path !== 'string') throw new Error('Invalid description of an engine');
  return { digest, packed, bytes: Number(bytes), built: Number(built), ...(url ? { url } : {}), ...(path ? { path } : {}) };
}

/** An engine for this kind of machine, or nothing if there is none. */
export type FindEngine = (target: string, signal: AbortSignal) => Promise<EngineFile | undefined>;

/** Written when the app is built, so an app and its engines always belong together. */
export function releasedEngines(directory: string): FindEngine {
  let known: Promise<Record<string, unknown>> | undefined;
  return async target => {
    known ??= readFile(join(directory, 'engines.json'), 'utf8').then(text => JSON.parse(text) as Record<string, unknown>).catch(() => ({}));
    const engines = await known;
    return Object.hasOwn(engines, target) ? engineFile(engines[target]) : undefined;
  };
}
