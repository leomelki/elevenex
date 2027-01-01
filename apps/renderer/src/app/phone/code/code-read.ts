import { isTaskReviewPath, type BackendResult } from '@elevenex/shared';
import { invalidResponse } from '../../backend/http/transport';
import { count, list, nullable, object, required, text } from '../../backend/http/workspace-values';
import type { PhoneEngine, PhoneTarget } from '../host/phone-engine';

export interface FileWorkspace { readonly projectId: number; readonly repoId: number; readonly branchName: string }
export interface Checkout extends PhoneTarget {
  readonly identity: string;
  readonly branch?: string;
  readonly workspace?: FileWorkspace;
}
export interface FileEntry { readonly name: string; readonly path: string; readonly folder: boolean }
export interface Folder {
  readonly kind: 'folder';
  readonly path: string;
  readonly entries: readonly FileEntry[];
  readonly next: string | null;
}
export interface TextFile {
  readonly kind: 'file';
  readonly path: string;
  readonly revision: string;
  readonly content: string;
  readonly bom: boolean;
  readonly eol: '\n' | '\r\n' | '\r';
  readonly readOnly: string;
}
export type FileView = Folder | TextFile | {
  readonly kind: 'blocked' | 'sensitive'; readonly path: string; readonly message: string;
};

// Keep a complete, editable buffer. A clipped preview must never become a save baseline.
export const maxFileBytes = 512 * 1024;
const maximumBase64 = Math.ceil(maxFileBytes / 3) * 4;

export function safePath(path: string): boolean {
  return isTaskReviewPath(path) && path.length < 4096 && !/[\\:\p{Cc}\p{Bidi_Control}]/u.test(path) &&
    path.split('/').every(part => !/^\.git[ .]*$/i.test(part));
}

export function childPath(folder: string, name: string): string | undefined {
  const path = folder ? folder + '/' + name : name;
  return !name.includes('/') && name.trim() && safePath(path) ? path : undefined;
}

export function parentPath(path: string): string {
  return path.slice(0, Math.max(0, path.lastIndexOf('/')));
}

/** Include the engine's commit warnings. Don't reveal snippets or automatically open keys from links. */
export function sensitive(path: string): boolean {
  const name = path.split('/').at(-1) ?? '';
  return /^(?:\.env|credentials|secrets?|\.npmrc|\.netrc|\.pypirc)(?:\.|$)|^id_(?:rsa|dsa|ecdsa|ed25519)$|\.(?:pem|key|p12|pfx)$/i.test(name);
}

export function revision(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) throw invalidResponse();
  return value;
}

export function accepted(value: unknown): true {
  if (object(value)['accepted'] !== true) throw invalidResponse();
  return true;
}

export function checkout(engine: PhoneEngine, target: PhoneTarget, signal: AbortSignal): Promise<BackendResult<Checkout>> {
  return engine.request(target, { kind: 'code' }, value => {
    const raw = object(value), identity = required(raw['identity'], 64);
    if (raw['taskId'] !== target.taskId || !/^[\w-]+$/.test(identity)) throw invalidResponse();
    return { ...target, identity, branch: raw['branch'] === undefined ? undefined : text(raw['branch'], 256) };
  }, { signal });
}

export function fileStat(engine: PhoneEngine, target: Checkout, path: string, signal: AbortSignal) {
  return engine.request(target, { kind: 'code', operation: 'stat', body: { identity: target.identity, path: '/' + path } }, value => {
    const raw = object(value);
    if (raw['type'] !== 1 && raw['type'] !== 2 || raw['permissions'] !== undefined && raw['permissions'] !== 1) throw invalidResponse();
    return { folder: raw['type'] === 2, size: count(raw['size']), readOnly: raw['permissions'] === 1 };
  }, { signal });
}

function decodeFile(path: string, value: unknown, readOnly: boolean): FileView {
  const raw = object(value), digest = revision(raw['revision']);
  const encoded = text(raw['content'], maximumBase64);
  if (encoded.length % 4 || !/^[a-zA-Z0-9+/]*={0,2}$/.test(encoded)) throw invalidResponse();
  const bytes = atob(encoded);
  if (bytes.length > maxFileBytes) throw invalidResponse();
  const binary = { kind: 'blocked', path, message: 'Open binary or non-UTF-8 files on the computer.' } as const;
  if (bytes.includes('\0')) return binary;
  const data = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) data[i] = bytes.charCodeAt(i);
  let source: string;
  try { source = new TextDecoder('utf-8', { fatal: true }).decode(data); }
  catch { return binary; }
  // Native text controls always use LF. Preserve the file's actual bytes on the way out.
  const eol = source.includes('\r\n') ? '\r\n' : source.includes('\r') ? '\r' : '\n';
  const mixed = eol !== '\n' && /[\r\n]/.test(source.replaceAll(eol, ''));
  return {
    kind: 'file', path, content: source.replace(/\r\n?/g, '\n'), revision: digest,
    bom: data[0] === 239 && data[1] === 187 && data[2] === 191, eol,
    readOnly: readOnly ? 'The file is read-only on this computer.' :
      mixed ? 'This file mixes line endings. Edit it on the computer to keep them intact.' : '',
  };
}

export function encodeFile(file: Pick<TextFile, 'bom' | 'eol'>, content: string): string | null {
  if (content.length > maxFileBytes || /[\0\r\uD800-\uDFFF]/u.test(content)) return null;
  const data = new TextEncoder().encode((file.bom ? '\uFEFF' : '') + content.replaceAll('\n', file.eol));
  if (data.byteLength > maxFileBytes) return null;
  let bytes = '';
  for (let at = 0; at < data.length; at += 8192) bytes += String.fromCharCode(...data.subarray(at, at + 8192));
  return btoa(bytes);
}

export async function readCode(engine: PhoneEngine, target: Checkout, path: string, signal: AbortSignal,
  after?: string, reveal = false): Promise<BackendResult<FileView>> {
  const body = { identity: target.identity, path: '/' + path };
  if (path) {
    if (!safePath(path)) return { ok: false, error: { code: 'unavailable', message: 'This path can’t be opened on the phone.' } };
    const stat = await fileStat(engine, target, path, signal);
    if (!stat.ok) return stat;
    if (!stat.value.folder) {
      if (stat.value.size > maxFileBytes) return { ok: true, value: {
        kind: 'blocked', path, message: 'This file is larger than 512 KiB. Open it on the computer.',
      } };
      if (!reveal && sensitive(path)) return { ok: true, value: {
        kind: 'sensitive', path, message: 'This file may contain secrets. Only show it if your screen is private.',
      } };
      return engine.request(target, { kind: 'code', operation: 'read', body },
        value => decodeFile(path, value, stat.value.readOnly), { signal, limit: maximumBase64 + 1024 });
    }
  }
  return engine.request<Folder>(target, { kind: 'code', operation: 'directory', body: { ...body, after } }, value => {
    const raw = object(value), names = new Set<string>();
    const entries = list(raw['entries'], 200, item => {
      const row = object(item), name = required(row['name'], 4096);
      if (name.includes('/') || name === '.' || name === '..' || names.has(name) ||
          row['type'] !== 1 && row['type'] !== 2) throw invalidResponse();
      names.add(name);
      return { name, folder: row['type'] === 2, path: path ? path + '/' + name : name };
    });
    const next = nullable(raw['next'], 4096);
    if (next === '' || next === after) throw invalidResponse();
    return { kind: 'folder', entries, path, next };
  }, { signal, limit: 512 * 1024 });
}
