import type { BackendResult, TaskReviewFilePage, TaskReviewPage, WorkspaceGitSummary } from '@elevenex/shared';
import { invalidResponse } from '../../backend/http/transport';
import { count, list, nullable, object, required, text } from '../../backend/http/workspace-values';
import type { PhoneTarget } from '../host/phone-engine';
import type { CodeRoute } from '../navigation/phone-route';
import type { PhoneWorkspace } from '../phone-workspace';

type Folder = { readonly kind: 'folder'; readonly path: string; readonly next: string | null;
  readonly entries: readonly { readonly name: string; readonly path: string; readonly folder: boolean }[] };
type CodeData = Folder | { readonly kind: 'file'; readonly path: string; readonly content: string } |
  { readonly kind: 'git'; readonly status: WorkspaceGitSummary } |
  { readonly kind: 'diff'; readonly page: TaskReviewFilePage } |
  { readonly kind: 'changes'; readonly page: TaskReviewPage };

export async function readCode(hub: PhoneWorkspace, target: PhoneTarget, route: CodeRoute, signal: AbortSignal,
  after: string | undefined, window: ReviewWindow): Promise<BackendResult<CodeData>> {
  const { scopeId, taskId } = target;
  if (route.screen === 'git') {
    const result = await hub.api.workspaceGit(scopeId, taskId);
    return result.ok ? { ok: true, value: { kind: 'git', status: result.value } } : result;
  }
  if (route.screen === 'files') return readFile(hub, target, route.path, signal, after);
  const requestId = crypto.randomUUID(), comparison = route.comparison ?? 'uncommitted';
  const cancel = () => void hub.api.taskReviewCancel(scopeId, requestId);
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const { offset, exact, fileRevision } = window;
    let revision = route.revision ?? window.revision;
    if (!route.path || !revision) {
      const result = await hub.api.taskReviewList(scopeId, { taskId, requestId, revision, comparison, exact, offset: route.path ? 0 : offset });
      if (!result.ok) return result;
      if (!route.path) return { ok: true, value: { kind: 'changes', page: result.value } };
      revision = result.value.revision;
    }
    signal.throwIfAborted();
    const file = await hub.api.taskReviewFile(scopeId, { taskId, requestId, comparison, revision, fileRevision, path: route.path, offset });
    return file.ok ? { ok: true, value: { kind: 'diff', page: file.value } } : file;
  } finally { signal.removeEventListener('abort', cancel); }
}

export interface ReviewWindow {
  readonly offset: number;
  readonly revision?: string;
  readonly fileRevision?: string;
  readonly exact?: boolean;
}

async function readFile(hub: PhoneWorkspace, target: PhoneTarget, path: string | undefined, signal: AbortSignal,
  after?: string): Promise<BackendResult<CodeData>> {
  const engine = hub.connection.engine;
  const root = await engine.request(target, { kind: 'code' }, value => {
    const raw = object(value);
    if (raw['taskId'] !== target.taskId) throw invalidResponse();
    return required(raw['identity'], 1024);
  }, { signal });
  if (!root.ok) return root;
  const body = { identity: root.value, path: '/' + (path ?? '') };
  if (path) {
    const stat = await engine.request(target, { kind: 'code', operation: 'stat', body }, value => {
      const raw = object(value);
      return { type: count(raw['type']), size: count(raw['size']) };
    }, { signal });
    if (!stat.ok) return stat;
    if (stat.value.type === 1) {
      if (stat.value.size > 512 * 1024) return { ok: false, error: { code: 'unavailable', message: 'Open files larger than 512 KB on the computer.' } };
      return engine.request<CodeData>(target, { kind: 'code', operation: 'read', body }, value => {
        const bytes = atob(text(object(value)['content'], 700_000));
        if (bytes.includes('\0')) throw invalidResponse();
        return { kind: 'file', path, content: new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bytes, c => c.charCodeAt(0))) };
      }, { signal });
    }
  }
  return engine.request<CodeData>(target, { kind: 'code', operation: 'directory', body: { ...body, after } }, value => {
    const raw = object(value);
    const entries = list(raw['entries'], 200, item => {
      const row = object(item), name = text(row['name'], 1024);
      if (!name || name === '.' || name === '..' || /[\\/\0]/.test(name)) throw invalidResponse();
      return { name, folder: row['type'] === 2, path: path ? path + '/' + name : name };
    });
    return { kind: 'folder', entries, path: path ?? '/', next: nullable(raw['next'], 4096) };
  }, { signal });
}
