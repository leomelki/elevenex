import {
  isTaskAppId, isTaskArtefactId, type BackendResult, type TaskAppAction,
  type TaskTerminalCreate, type TaskTerminalOperation, type TaskTerminalShown,
  type WorkspaceThreadPage, type WorkspaceThreadQuery,
} from '@elevenex/shared';
import type { HttpClient } from '../../backend/http/client';
import { invalidResponse, requestBackendJson } from '../../backend/http/transport';
import { count, id } from '../../backend/http/workspace-values';
import type { PhoneDocument } from './connect-document';
import { scopeKey } from './phone-gateway';
import { threadPage, threadPath } from './thread-http';

export interface PhoneTarget { readonly scopeId: string; readonly taskId: number }
export type PhoneViewer =
  | ({ readonly kind: 'terminal'; readonly terminalId: number } & Partial<Pick<TaskTerminalShown, 'generation' | 'after'>>)
  | { readonly kind: 'app'; readonly runId: string }
  | { readonly kind: 'browser' };

type TerminalResource = { readonly kind: 'terminals' } & (
  | { readonly terminalId?: never; readonly body?: Omit<TaskTerminalCreate, 'taskId'> }
  | { readonly terminalId: number; readonly body: TaskTerminalOperation & { readonly generation: string } }
  | { readonly terminalId: number; readonly close: true }
  | { readonly terminalId: number; readonly part: 'context' | 'commands'; readonly generation: string; readonly after?: number }
  | { readonly terminalId: number; readonly part: 'service'; readonly port: number }
);

type AppResource = { readonly kind: 'apps' } & (
  | { readonly runId?: never }
  | { readonly runId: string; readonly body: { readonly type: TaskAppAction } }
  | { readonly runId: string; readonly output: true; readonly after?: number; readonly limit?: number }
);

interface FileQuery {
  readonly identity: string;
  readonly query: string;
  readonly limit?: number;
  readonly folder?: string;
  readonly includes?: readonly string[];
  readonly excludes?: readonly string[];
  readonly useIgnoreFiles?: boolean;
}

export type CodeResource = { readonly kind: 'code' } & (
  | { readonly operation?: never; readonly taskIncarnation?: string }
  | { readonly operation: 'stat' | 'read' | 'directory'; readonly body: { identity: string; path: string; after?: string } }
  | { readonly operation: 'write'; readonly body: { identity: string; path: string; revision: string | null; content: string } }
  | { readonly operation: 'mkdir'; readonly body: { identity: string; path: string } }
  | { readonly operation: 'rename'; readonly body: { identity: string; path: string; target: string } }
  | { readonly operation: 'delete'; readonly body: { identity: string; path: string; revision: string | null } }
  | { readonly operation: 'changes'; readonly body: { identity: string; after: number } }
  | { readonly operation: 'filenames'; readonly body: FileQuery }
  | { readonly operation: 'search'; readonly body: FileQuery & { regex?: boolean; caseSensitive?: boolean; word?: boolean } }
  | { readonly operation: 'search-page' | 'search-cancel'; readonly body: { identity: string; id: string } }
);

export type EngineResource =
  | CodeResource | TerminalResource | AppResource
  | { readonly kind: 'artefacts'; readonly id?: string; readonly revision?: number; readonly versions?: boolean; readonly after?: number }
  | { readonly kind: 'browser' };

function taskBase(task: number): string { return '/api/desktop-workspace/tasks/' + id(task); }

function appRun(runId: string): string {
  if (!isTaskAppId(runId)) throw invalidResponse();
  return '/' + runId;
}

function generation(value: string): string {
  if (!/^[a-f\d-]{36}$/.test(value)) throw invalidResponse();
  return value;
}

export function viewerPath(task: number, view: PhoneViewer): string {
  switch (view.kind) {
    case 'terminal': {
      const path = taskBase(task) + '/terminals/' + id(view.terminalId) + '/view';
      if (view.generation == null && view.after === undefined) return path;
      return path + '?after=' + count(view.after ?? 0) +
        (view.generation == null ? '' : '&generation=' + generation(view.generation));
    }
    case 'app': return taskBase(task) + '/apps' + appRun(view.runId) + '/view';
    case 'browser': return '/api/desktop-browser/runtime/tasks/' + id(task) + '/stream';
  }
}

function resourcePath(task: number, resource: EngineResource): string {
  const base = taskBase(task);
  switch (resource.kind) {
    case 'code': {
      const path = '/api/code-workspaces/' + task;
      if (resource.operation) return path + '/' + resource.operation;
      return resource.taskIncarnation ? path + '?taskIncarnation=' + encodeURIComponent(resource.taskIncarnation) : path;
    }
    case 'browser': return '/api/desktop-browser/runtime/tasks/' + task + '/initial';
    case 'terminals': {
      const path = base + '/terminals' + (resource.terminalId === undefined ? '' : '/' + id(resource.terminalId));
      if (!('part' in resource)) return path;
      if (resource.part === 'service') {
        if (resource.port > 65535) throw invalidResponse();
        return path + '/service?port=' + id(resource.port);
      }
      const suffix = resource.part === 'commands' ? '&after=' + count(resource.after ?? 0) : '';
      return path + '/' + resource.part + '?generation=' + generation(resource.generation) + suffix;
    }
    case 'apps': {
      const path = base + '/apps' + (resource.runId === undefined ? '' : appRun(resource.runId));
      if (!('output' in resource)) return path;
      // The host owns the page size. Older callers may still supply a limit.
      return path + '/output' + (resource.after === undefined ? '' : '?after=' + count(resource.after));
    }
    case 'artefacts': {
      if (resource.id !== undefined && !isTaskArtefactId(resource.id)) throw invalidResponse();
      const query = resource.revision !== undefined ? '?revision=' + id(resource.revision) :
        resource.after !== undefined ? '?after=' + id(resource.after) : '';
      return base + '/artefacts' + (resource.id ? '/' + resource.id : '') + (resource.versions ? '/versions' : '') + query;
    }
  }
}

/** Non-portable tool routes. Feature owners supply the decoder, and never an arbitrary URL or credentials. */
export class PhoneEngine {
  private scope: string | null = null;
  private readonly views = new Set<WebSocket>();

  constructor(private readonly client: HttpClient, private readonly launch: PhoneDocument = { kind: 'browser' }) {}

  select(scope: string | null): void {
    if (this.scope === scope) return;
    this.scope = scope;
    for (const socket of this.views) socket.close();
    this.views.clear();
  }

  threads(scopeId: string, query: WorkspaceThreadQuery, signal: AbortSignal): Promise<BackendResult<WorkspaceThreadPage>> {
    return this.execute(scopeId, threadPath(query), 'GET', undefined, false, value => threadPage(value, query), { signal });
  }

  request<T>(target: PhoneTarget, resource: EngineResource, decode: (value: unknown) => T,
    options: { readonly limit?: number; readonly signal?: AbortSignal } = {}): Promise<BackendResult<T>> {
    const { scopeId, taskId } = target;
    const path = resourcePath(taskId, resource);
    const body = 'body' in resource ? resource.body : undefined;
    const method = resource.kind === 'terminals' && 'close' in resource && resource.close ? 'DELETE' : body ? 'POST' : 'GET';
    const writes = method !== 'GET' && (resource.kind !== 'code' || resource.operation === 'write' ||
      resource.operation === 'mkdir' || resource.operation === 'rename' || resource.operation === 'delete' ||
      resource.operation === 'search-cancel');
    return this.execute(scopeId, path, method, body, writes, decode, options);
  }

  private execute<T>(scopeId: string, path: string, method: 'GET' | 'POST' | 'DELETE', body: unknown,
    writes: boolean, decode: (value: unknown) => T, options: { readonly limit?: number; readonly signal?: AbortSignal }): Promise<BackendResult<T>> {
    const limit = Math.min(id(options.limit ?? 1024 * 1024), 16 * 1024 * 1024);
    const key = options.signal || writes ? crypto.randomUUID() : JSON.stringify([path, body, limit]);
    if (options.signal?.aborted || scopeId !== this.scope) {
      return Promise.resolve({ ok: false, error: { code: 'stale-scope', message: 'Reopen this tool.' } });
    }
    const cancel = () => this.client.cancel(scopeId, key);
    if (!writes) options.signal?.addEventListener('abort', cancel, { once: true });
    // Two consumers can share one bounded read and still expect different projections.
    return this.client.execute(scopeId, key, writes, (endpoint, signal) =>
      requestBackendJson(endpoint, { path, method, body, limit }, signal)
    ).then((reply): BackendResult<T> => {
      if (!reply.ok) return reply;
      try { return { ok: true, value: decode(reply.value) }; }
      catch {
        return { ok: false, error: writes
          ? { code: 'outcome-unknown', message: 'The result was not confirmed. Check this task before trying again.' }
          : invalidResponse().detail };
      }
    }).finally(() => options.signal?.removeEventListener('abort', cancel));
  }

  /** The caller supplies its view lifetime. Scope replacement always closes remaining viewers. */
  viewer(target: PhoneTarget, view: PhoneViewer, signal: AbortSignal): WebSocket {
    if (signal.aborted || target.scopeId !== this.scope || this.launch.kind === 'invalid' ||
        (this.launch.kind === 'browser' && location.protocol !== 'https:') || this.views.size >= 4) {
      throw new Error('Reopen the viewer on a connected machine.');
    }
    const path = '/phone/' + scopeKey(target.scopeId) + viewerPath(target.taskId, view);
    const protocol = this.launch.kind === 'connect' ? 'elevenex.' + this.launch.secret : undefined;
    const socket = this.launch.kind === 'connect'
      ? new WebSocket('ws://' + new URL(this.launch.origin).host + path, protocol)
      : new WebSocket('wss://' + location.host + path);
    if (protocol) {
      const block = (event: Event) => event.stopImmediatePropagation();
      socket.addEventListener('message', block);
      socket.addEventListener('open', event => {
        if (socket.protocol === protocol) socket.removeEventListener('message', block);
        else { block(event); socket.close(); }
      }, { once: true });
    }
    socket.binaryType = 'arraybuffer';
    this.views.add(socket);
    const close = () => socket.close();
    signal.addEventListener('abort', close, { once: true });
    socket.addEventListener('close', () => {
      signal.removeEventListener('abort', close);
      this.views.delete(socket);
    }, { once: true });
    return socket;
  }
}
