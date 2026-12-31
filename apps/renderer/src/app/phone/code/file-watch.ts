import { boolean, count, list, object, required } from '../../backend/http/workspace-values';
import type { PhoneEngine } from '../host/phone-engine';
import { parentPath, readCode, type Checkout } from './code-read';
import type { EditorDocument } from './editor-document';

/**
 * Only one foreground editor subscribes. The host coalesces changes by directory.
 * Re-read just the open file on a matching invalidation. The save revision is
 * authoritative even when a file is ignored or the watcher is unavailable.
 */
export function watchEditor(engine: PhoneEngine, target: Checkout, doc: EditorDocument, signal: AbortSignal,
  current: () => boolean, fail: (message: string) => void): void {
  let after = 0, timer: ReturnType<typeof setTimeout>;
  const path = doc.base().path, directory = '/' + parentPath(path);
  const poll = async () => {
    if (signal.aborted) return;
    if (!current()) { later(); return; }
    const result = await engine.request(target, { kind: 'code', operation: 'changes',
      body: { identity: target.identity, after } }, value => {
      const row = object(value);
      return { sequence: count(row['sequence']), reset: boolean(row['reset']),
        paths: list(row['paths'], 128, path => required(path, 4096)) };
    }, { signal, limit: 512 * 1024 });
    if (signal.aborted) return;
    if (!result.ok) {
      if (result.error.status === 409) fail(result.error.message);
      return;
    }
    const { sequence, reset, paths } = result.value;
    if (reset || paths.includes(directory)) {
      if (!current()) { later(); return; }
      const base = doc.base();
      const disk = await readCode(engine, target, path, signal, undefined, true);
      if (signal.aborted) return;
      if (!current() || base !== doc.base()) { later(); return; }
      if (!disk.ok || disk.value.kind !== 'file') {
        fail(disk.ok ? 'The file can no longer be edited.' : disk.error.message);
        return;
      }
      if (disk.value.revision !== base.revision || disk.value.readOnly !== base.readOnly) doc.reconcile(disk.value, true);
    }
    after = sequence;
    later();
  };
  const later = () => {
    if (!signal.aborted) timer = setTimeout(() => void poll().catch(() => undefined), 5000);
  };
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  later();
}
