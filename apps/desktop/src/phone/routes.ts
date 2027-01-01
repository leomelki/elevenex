import type { IncomingMessage } from 'node:http';
import { isSessionChatDeliveryId } from '@elevenex/shared';
import { forbidden, invalid } from './errors';

export interface Address {
  readonly path: string;
  readonly query: string;
}
export function uuid(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value)) invalid();
  return value;
}
export function decimal(value: string | undefined, min = 1): number {
  if (!value || !/^(?:0|[1-9]\d{0,15})$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < min) invalid();
  return Number(value);
}

/** Match the wire spelling, before a URL parser can fold '..', escapes or slashes. */
export function address(raw: string | undefined): Address {
  if (!raw || raw.length > 64 * 1024 || /[^\x21-\x7e]|[#\\]/.test(raw)) invalid();
  const question = raw.indexOf('?');
  const path = question < 0 ? raw : raw.slice(0, question);
  const query = raw.slice(path.length);
  if (!path.startsWith('/') || path.includes('//') || path.includes('%') || path.length > 4096 ||
      /(?:^|\/)\.{1,2}(?:\/|$)/.test(path) || query === '?' || /%(?![0-9a-f]{2})/i.test(query)) invalid();
  return { path, query };
}

export function sameOrigin(req: IncomingMessage, origin: string, socket = false): void {
  const headers = req.headers;
  // Browser GETs may omit Origin. Their non-simple header requires a preflight
  // from any other origin. WebSockets always send Origin, but cannot set it.
  if (headers.host !== new URL(origin).host || req.rawHeaders.length > 160 ||
      (headers.origin !== undefined || req.method !== 'GET' && req.method !== 'HEAD' || socket) && headers.origin !== origin ||
      headers['sec-fetch-site'] !== undefined && headers['sec-fetch-site'] !== 'same-origin' &&
        (headers['sec-fetch-site'] !== 'none' || socket || req.method !== 'GET') ||
      Object.keys(req.headersDistinct).some(key => req.headersDistinct[key]?.length !== 1) ||
      Object.keys(headers).some(key => key.startsWith('x-elevenex-') && key !== 'x-elevenex-phone') ||
      headers.authorization !== undefined || headers['proxy-authorization'] !== undefined ||
      headers['content-encoding'] !== undefined || headers['transfer-encoding'] !== undefined ||
      headers.expect !== undefined || headers.trailer !== undefined) forbidden();
}

export function documentRoute({ path, query }: Address): Address & { scope: string } {
  const match = /^\/phone\/([a-f0-9-]{36})(\/(?:close|api\/[\w-]+(?:\/[\w-]+)*))$/.exec(path);
  if (!match?.[2]) forbidden();
  return { scope: uuid(match[1]), path: match[2], query };
}

// Public, workspace and review operations from the server route table.
// Query keys are checked here. The engine owns value bounds, authorization,
// resource relationships and mutation semantics.
const chat = 'tasks/:id/sessions/:id/chat';
const reads = new Map<string, string>([
  ['projects', 'limit cursor project'], ['projects/:id', ''], ['projects/name-availability', 'name'],
  ['tasks', 'limit cursor projectId state task session'], ['tasks/:id', ''],
  ['task-search', 'query projectId state'], ['task-requests', 'repoId requestId'],
  ['threads', 'view query limit cursor ids'],
  ['tasks/:id/sessions', 'limit cursor view parent'], ['tasks/:id/close-preview', ''],
  ['tasks/:id/git', ''], ['events', 'task'], ['branches', 'repoId query limit includeRemote'],
  ['folders', 'query limit'], ['leads', 'before task project keep'], ['leads/:id', ''],
  ['tasks/:id/review/files', 'comparison offset revision query exact'],
  ['tasks/:id/review/file', 'comparison offset revision path fileRevision forceFileLoad edge skip count'],
  [chat, 'before following known'], [chat + '/events', 'known'],
  [chat + '/turn-work', 'turnId revision offset'], [chat + '/tool-details', 'itemId revision turnId resultId resultRevision'],
  [chat + '/agent', 'agentId before'], [chat + '/catalog', 'provider refresh'], [chat + '/slash', 'provider'],
  [chat + '/prompt-edit', 'itemId'], [chat + '/content', 'itemId part offset revision total'],
  [chat + '/media', 'itemId mediaId'], [chat + '/delivery/:delivery', ''],
  [chat + '/changes', 'turnId offset lineOffset path query source revision'],
]);
const writes = new Set([
  'projects', 'projects/:id/repositories', 'projects/:id/archive', 'projects/:id/restore', 'projects/:id/delete',
  'tasks', 'tasks/:id/finish', 'tasks/:id/keep-open', 'tasks/:id/retry', 'tasks/:id/reopen',
  'tasks/:id/git', 'tasks/:id/commit-preview', 'leads', 'sessions',
  'tasks/:id/sessions/:id/parent', 'tasks/:id/sessions/:id/archive', 'tasks/:id/sessions/:id/restore',
  'tasks/:id/sessions/:id/delete', chat, chat + '/attachments',
]);

export function portable(method: string, { path, query }: Address): boolean {
  if (path === '/api/info') return method === 'GET' && !query;
  const base = '/api/desktop-workspace/';
  if (!path.startsWith(base)) return false;
  const route = path.slice(base.length).split('/').map((part, i, parts) => {
    if (parts[i - 1] === 'delivery' && isSessionChatDeliveryId(part)) return ':delivery';
    if (['projects', 'tasks', 'sessions', 'leads'].includes(parts[i - 1] ?? '') && /^\d+$/.test(part)) {
      decimal(part);
      return ':id';
    }
    return part;
  }).join('/');
  if (method === 'POST') return !query && writes.has(route);
  if (method === 'PATCH') return !query && ['projects/:id', 'tasks/:id', 'tasks/:id/stage'].includes(route);
  const fields = reads.get(route);
  if (method !== 'GET' || fields === undefined) return false;
  if (!query) return true;
  const allowed = new Set(fields.split(' '));
  const pairs = query.slice(1).split('&');
  for (const pair of pairs) {
    const key = pair.slice(0, pair.indexOf('='));
    if (!key || !pair.includes('=') || !allowed.delete(key)) invalid();
    if (route === 'threads' && key === 'view' && !/^view=(all|running|attention|unread|archived)$/.test(pair)) invalid();
    if (route === 'threads' && key === 'ids') {
      if (pairs.length !== 2 || !pairs.includes('view=all')) invalid();
      const ids = pair.slice(4).split('.', 9);
      if (ids.length > 8 || new Set(ids.map(part => decimal(part))).size !== ids.length) invalid();
    }
  }
  return true;
}
