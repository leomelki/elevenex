import { randomUUID } from 'node:crypto';
import type { BackendResult } from '@elevenex/shared';
import type { BackendClient } from '../backend-client/client';
import { invalidResponse, requestBackendJson } from '../backend-client/transport';
import { fileReadReply, object, reply, string } from './validation';

interface LinkLease {
  readonly windowId: number;
  readonly scopeId: string;
  readonly taskId: number;
  readonly generation: string;
}
interface ExternalGrant {
  readonly name: string;
  readonly path: string;
  /** The engine's token for this place. It forgets it when it restarts. */
  readonly grant: string;
  readonly type: 1 | 2;
}
type FileOperation = 'stat' | 'read' | 'directory';
type ResolvedLink = (ExternalGrant & { readonly kind: 'external' } |
  { readonly kind: 'workspace'; readonly path: string; readonly type: 1 | 2 }) &
  { readonly line: number; readonly column: number };
const isPosition = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 10_000_000;

export interface LinkedPreview {
  current(): boolean;
  relativePath(path: string): string | undefined;
  read(path: string, signal: AbortSignal): Promise<BackendResult<Buffer<ArrayBuffer>>>;
}

/** Outside paths stay in main. The workbench receives opaque, read-only grants
 * for exactly the file or folder selected through the shell. */
export class CodeLinks {
  private readonly grants = new Map<string, ExternalGrant>();
  constructor(private readonly client: BackendClient, private readonly signal: AbortSignal) {}
  clear(): void { this.grants.clear(); }
  resolve(lease: LinkLease, path: string, literalFile = false) {
    return this.client.execute(lease.windowId, lease.scopeId, null, false, async (endpoint, signal): Promise<ResolvedLink> => {
      const raw = object(await requestBackendJson(endpoint, {
        path: '/api/code-workspaces/' + lease.taskId + (literalFile ? '/link-resolve-file' : '/link-resolve'), method: 'POST',
        body: { identity: lease.generation, path }, limit: 32 * 1024,
      }, signal));
      const resolved = string(raw['path']), line = raw['line'], column = raw['column'], type = raw['type'];
      if ((type !== 1 && (literalFile || type !== 2)) || !isPosition(line) || !isPosition(column)) throw invalidResponse();
      if (raw['kind'] === 'workspace' && /^\/(?!\/)/.test(resolved) && !resolved.split('/').some(p => p === '.' || p === '..' || p.toLowerCase() === '.git'))
        return { kind: 'workspace', path: resolved, type, line, column };
      const name = string(raw['name']), grant = string(raw['grant'], 64);
      if (raw['kind'] !== 'external' || !name || name.includes('/') || name === '.' || name === '..' ||
          !/^(\/|[a-z]:[\\/])/i.test(resolved) || !/^[a-f0-9]{64}$/.test(grant)) throw invalidResponse();
      return { kind: 'external', path: resolved, name, grant, type, line, column };
    }, 30_000, this.signal);
  }
  grant(resource: ExternalGrant): string {
    for (const [id, existing] of this.grants) {
      if (existing.path === resource.path && existing.type === resource.type) {
        this.grants.delete(id); this.grants.set(id, resource); return id;
      }
    }
    const id = randomUUID();
    if (this.grants.size >= 32) {
      const oldest = this.grants.keys().next().value;
      if (oldest) this.grants.delete(oldest);
    }
    this.grants.set(id, resource);
    return id;
  }
  preview(lease: LinkLease, id: unknown): LinkedPreview | undefined {
    if (typeof id !== 'string') return;
    const grant = this.grants.get(id);
    if (!grant) return;
    const root = '/' + grant.name;
    // The preview URL uses the virtual link path so relative URLs resolve
    // normally. A single-file grant has no authority over sibling assets.
    return {
      current: () => this.grants.get(id)?.path === grant.path,
      relativePath: path => grant.type === 1
        ? path === root ? '/' : undefined
        : path.startsWith(root + '/') ? path.slice(root.length) : undefined,
      read: (path, signal) => this.request(lease, id, 'read', path, undefined, signal,
        value => Buffer.from(fileReadReply(value).content, 'base64'), 10_000),
    };
  }
  async read(lease: LinkLease, operation: FileOperation, input: Record<string, unknown>, request: Request, headers: Record<string, string>, current: () => boolean): Promise<Response> {
    const id = input['id'];
    const grant = typeof id === 'string' ? this.grants.get(id) : undefined;
    const path = input['path'], after = input['after'];
    if (typeof id !== 'string' || !grant || typeof path !== 'string' || path.length > 4096 || !path.startsWith('/') ||
        grant.type === 1 && path !== '/' || after !== undefined && (typeof after !== 'string' || after.length > 4096))
      return new Response(null, { status: 404, headers });
    const result = await this.request(lease, id, operation, path, after, request.signal, value => reply(operation, value), 30_000);
    if (!current() || this.grants.get(id)?.path !== grant.path) return new Response(null, { status: 409, headers });
    if (result.ok) return Response.json(result.value, { headers });
    const { code, reason, message, status } = result.error;
    return Response.json({ error: reason ?? code, ...(reason ? { message } : {}) }, { status: status ?? 503, headers });
  }

  private async request<T>(lease: LinkLease, id: string, operation: FileOperation, path: string, after: string | undefined,
    ownerSignal: AbortSignal, decode: (value: unknown) => T, timeout: number): Promise<BackendResult<T>> {
    const ask = () => this.client.execute(lease.windowId, lease.scopeId, null, false, async (endpoint, signal) =>
      decode(await requestBackendJson(endpoint, {
        path: '/api/code-workspaces/' + lease.taskId + '/link-' + operation, method: 'POST',
        body: { identity: lease.generation, grant: this.grants.get(id)?.grant, path, after },
        limit: operation === 'read' ? 12 * 1024 * 1024 : 256 * 1024,
      }, signal)), timeout, AbortSignal.any([this.signal, ownerSignal]));
    const answer = await ask(), known = this.grants.get(id);
    if (answer.ok || answer.error.reason !== 'link-expired' || !known) return answer;
    // The engine was restarted. The person opened exactly this place before.
    const again = await this.resolve(lease, known.path, known.type === 1);
    if (!again.ok || again.value.kind !== 'external' || again.value.path !== known.path || again.value.type !== known.type) return answer;
    if (this.grants.has(id)) this.grants.set(id, again.value);
    return ask();
  }
}
