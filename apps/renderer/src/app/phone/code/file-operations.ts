import type { BackendResult } from '@elevenex/shared';
import { object } from '../../backend/http/workspace-values';
import type { PhoneEngine } from '../host/phone-engine';
import { accepted, childPath, encodeFile, fileStat, parentPath, revision, safePath, type Checkout, type Folder, type TextFile } from './code-read';
import type { FileOperation } from './code-session';

export type FileAction = FileOperation['action'];

export function performFileOperation(engine: PhoneEngine, checkout: Checkout, subject: TextFile | Folder,
  action: FileAction, destination: string, content: string): Promise<BackendResult<true | string>> {
  const identity = checkout.identity, path = '/' + subject.path;
  const invalid = (message: string): BackendResult<never> => ({ ok: false, error: { code: 'unavailable', message } });
  const creating = action === 'create' || action === 'mkdir';
  const folder = creating ? subject.path : parentPath(subject.path);
  if ((creating && subject.kind !== 'folder') || (action === 'copy' && subject.kind !== 'file') ||
      (subject.kind === 'file' && !!subject.readOnly) ||
      (action === 'delete' && subject.kind === 'folder' && (subject.entries.length || subject.next)) ||
      (action !== 'delete' && (destination === subject.path ||
        childPath(folder, destination.split('/').at(-1)!) !== destination)) ||
      (!creating && !safePath(subject.path))) {
    return Promise.resolve(invalid('Choose a valid name in this workspace.'));
  }
  switch (action) {
    case 'rename': return engine.request(checkout, { kind: 'code', operation: 'rename',
      body: { identity, path, target: '/' + destination } }, accepted);
    case 'delete': return engine.request(checkout, { kind: 'code', operation: 'delete',
      body: { identity, path, revision: subject.kind === 'file' ? subject.revision : null } }, accepted);
    case 'mkdir': return engine.request(checkout, { kind: 'code', operation: 'mkdir',
      body: { identity, path: '/' + destination } }, accepted);
    case 'copy': case 'create': {
      const encoded = action === 'create' ? '' : subject.kind === 'file' && encodeFile(subject, content);
      if (typeof encoded !== 'string') return Promise.resolve(invalid('Use valid UTF-8 text up to 512 KiB.'));
      return engine.request(checkout, { kind: 'code', operation: 'write',
        body: { identity, path: '/' + destination, content: encoded, revision: null } }, value => revision(object(value)['revision']));
    }
  }
}

/** Observe, never repeat, an uncertain rename, deletion, or creation. */
export async function inspectOperation(engine: PhoneEngine, target: Checkout, operation: FileOperation, signal: AbortSignal) {
  if (target.identity !== operation.identity) return { checked: false, message: 'The checkout changed. Verify the earlier operation on the computer.' };
  const observations: string[] = [];
  for (const path of operation.target ? [operation.path, operation.target] : [operation.path]) {
    const stat = await fileStat(engine, target, path, signal);
    if (!stat.ok && stat.error.reason !== 'missing') return { checked: false, message: stat.error.message };
    observations.push(path + (stat.ok ? stat.value.folder ? ' exists as a folder.' : ' exists as a file.' : ' was not found.'));
  }
  return { checked: true, message: observations.join(' ') };
}
