import { CODE_OPERATIONS, descriptor, reply, string, type CodeOperation } from '../code/validation';
import { integer, keys } from '../backend-client/terminal-validation';
import { invalid, forbidden } from './errors';
import type { NativeOperation } from './native';
import { uuid } from './routes';

const digest = (value: unknown) => {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) invalid();
  return value;
};

function place(value: unknown, root = false): void {
  const path = string(value);
  if (path === '/' && root) return;
  if (!path.startsWith('/') || /[\\:\p{Cc}]/u.test(path) ||
      path.slice(1).split('/').some(part => !part || part === '.' || part === '..' || /^\.git[ .]*$/i.test(part))) invalid();
}

function fileRequest(op: CodeOperation, body: Record<string, unknown>): void {
  digest(body['identity']);
  const only = (...names: string[]) => keys(body, ['identity', ...names]);
  switch (op) {
    case 'read': case 'mkdir': case 'stat':
      only('path'); place(body['path'], op === 'stat');
      return;
    case 'directory':
      only('path', 'after'); place(body['path'], true);
      if (body['after'] != null) string(body['after']);
      return;
    case 'write': {
      only('path', 'revision', 'content'); place(body['path']);
      if (body['revision'] !== null) digest(body['revision']);
      const content = string(body['content'], 12 * 1024 * 1024);
      if (content.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(content) ||
          Buffer.byteLength(content, 'base64') > 8 * 1024 * 1024) invalid();
      return;
    }
    case 'delete':
      only('path', 'revision'); place(body['path']);
      if (body['revision'] != null) digest(body['revision']);
      return;
    case 'rename':
      only('path', 'target'); place(body['path']); place(body['target']);
      return;
    case 'changes':
      only('after'); integer(body['after']);
      return;
    case 'search-page': case 'search-cancel':
      only('id'); uuid(body['id']);
      return;
    case 'filenames': case 'search': {
      const flags = op === 'search' ? ['regex', 'caseSensitive', 'word'] : [];
      only('query', 'limit', 'folder', 'includes', 'excludes', 'useIgnoreFiles', ...flags);
      string(body['query']);
      if (body['folder'] != null) place(body['folder'], true);
      if (body['limit'] !== undefined) integer(body['limit'], 1, op === 'search' ? 2000 : 200);
      for (const flag of ['useIgnoreFiles', ...flags]) {
        if (body[flag] !== undefined && typeof body[flag] !== 'boolean') invalid();
      }
      for (const key of ['includes', 'excludes']) {
        const patterns = body[key];
        if (patterns === undefined) continue;
        if (!Array.isArray(patterns) || patterns.length > 64) invalid();
        for (const pattern of patterns) string(pattern, 1024);
      }
    }
  }
}

/** No link grants, transfers, or routines of the embedded desktop workbench. */
export function fileOperation(task: number, method: string, operation: string | undefined, query: string,
  body: Record<string, unknown> | undefined): NativeOperation {
  const path = '/api/code-workspaces/' + task;
  if (method === 'GET' && !operation && (!query || /^\?taskIncarnation=[0-9a-f]{64}$/.test(query))) {
    return { path: path + query, method, parse: value => descriptor(value, task) };
  }
  const op = CODE_OPERATIONS.find(candidate => candidate === operation);
  if (!op || method !== 'POST' || query || !body) forbidden();
  fileRequest(op, body);
  return {
    path: path + '/' + op, method, body, limit: op === 'read' ? 12 * 1024 * 1024 : 512 * 1024,
    parse: value => reply(op, value),
  };
}
