import {
  isTaskAppId, isTaskArtefactId, TASK_APP_ACTIONS, taskAppPrinted, taskAppRun, taskAppRuns, taskTerminal, taskTerminalList,
} from '@elevenex/shared';
import { artefactDocument, artefactPage } from '../artefacts/validation';
import { flag, keys, object, operation, size, terminalsPath, text } from '../backend-client/terminal-validation';
import { invalidResponse } from '../backend-client/transport';
import { browserState } from './browser';
import { forbidden, invalid } from './errors';
import { fileOperation } from './files';
import { decimal, uuid, type Address } from './routes';

/** Built only from a named operation and validated resource identifiers. */
export interface NativeOperation {
  readonly path: string;
  readonly method: 'GET' | 'POST' | 'DELETE';
  readonly body?: object;
  readonly limit?: number;
  readonly createsTerminal?: boolean;
  parse(value: unknown): unknown;
}

function accepted(value: unknown) {
  if (object(value)['accepted'] !== true) throw invalidResponse();
  return { accepted: true };
}

function position(query: string, key: 'after' | 'revision', min = 1): number | undefined {
  if (!query) return undefined;
  const prefix = '?' + key + '=';
  if (!query.startsWith(prefix)) invalid();
  return decimal(query.slice(prefix.length), min);
}

function artefacts(taskId: number, id: string | undefined, action: string | undefined, query: string): NativeOperation {
  const base = '/api/desktop-workspace/tasks/' + taskId + '/artefacts';
  if (id && !isTaskArtefactId(id)) invalid();
  if (action && action !== 'versions') forbidden();
  if (!id || action) {
    position(query, 'after');
    return { path: base + (id ? '/' + id + '/versions' : '') + query, method: 'GET', limit: 512 * 1024,
      parse: value => artefactPage(value, taskId, id) };
  }
  const revision = position(query, 'revision');
  return { path: base + '/' + id + query, method: 'GET', limit: 8 * 1024 * 1024,
    parse(value) {
      const { artefact, payload } = artefactDocument(value, { taskId, id, revision });
      // Keep the engine's wire shape. Markup remains data, never a gateway page.
      return { artefact, content: object(value)['content'], ...(payload.kind === 'html' && payload.bundle ? { bundle: payload.bundle } : {}) };
    } };
}

function apps(taskId: number, id: string | undefined, action: string | undefined, method: string,
  query: string, body?: Record<string, unknown>): NativeOperation {
  const base = '/api/desktop-workspace/tasks/' + taskId + '/apps';
  if (method === 'GET' && !id && !query)
    return { path: base, method, limit: 4 * 1024 * 1024, parse: value => ({ apps: taskAppRuns(value, taskId) }) };
  if (!isTaskAppId(id)) forbidden();
  const path = base + '/' + id;
  if (method === 'GET' && action === 'output') {
    position(query, 'after', 0);
    return { path: path + '/output' + query, method, limit: 512 * 1024, parse: taskAppPrinted };
  }
  if (method !== 'POST' || query || action || !body) forbidden();
  keys(body, ['type']);
  const type = TASK_APP_ACTIONS.find(value => value === body['type']);
  if (!type) invalid();
  return { path, method, body: { type }, limit: 512 * 1024, parse: type === 'again' ? value => taskAppRun(value, taskId) : accepted };
}

function terminals(task: number, id: string | undefined, action: string | undefined, method: string,
  query: string, body: Record<string, unknown> | undefined, owner: string): NativeOperation {
  const terminal = id ? decimal(id) : undefined;
  const path = terminalsPath(task, terminal);
  const row = (value: unknown) => {
    const item = taskTerminal(value);
    if (item.taskId !== task || terminal && item.id !== terminal) throw invalidResponse();
    return item;
  };
  if (method === 'GET' && terminal && action === 'context' && query.startsWith('?generation=')) {
    const seen = uuid(query.slice('?generation='.length));
    return { path: path + '/context?generation=' + seen, method, limit: 64 * 1024,
      parse: value => ({ text: text(object(value)['text'], 64 * 1024) }) };
  }
  if (query || action) forbidden();
  if (!terminal && method === 'GET') return {
    path, method, limit: 4 * 1024 * 1024, parse(value) {
      const list = taskTerminalList(value);
      if (list.terminals.some(item => item.taskId !== task)) throw invalidResponse();
      return list;
    },
  };
  if (terminal && method === 'DELETE' && !body) return { path, method, parse: accepted };
  if (method !== 'POST' || !body) forbidden();
  if (!terminal) {
    keys(body, ['script', 'integration', 'size']);
    const script = body['script'] === undefined ? undefined : text(body['script'], 1024);
    if (script !== undefined && (!script || script.includes('\0'))) invalid();
    return { path, method, createsTerminal: true, parse: row, body: {
      owner, script, integration: body['integration'] === undefined ? undefined : flag(body['integration']),
      size: body['size'] === undefined ? undefined : size(body['size']),
    } };
  }
  const act = body['type'] === 'close' ? { type: 'close' } : operation(body);
  keys(body, ['generation', ...Object.keys(act)]);
  return { path, method, body: { ...act, generation: uuid(body['generation']) },
    parse: act.type === 'rerun' ? row : act.type === 'share' ? value => ({ handle: uuid(object(value)['handle']) }) : accepted };
}

export function nativeOperation({ path, query }: Address, method: string, body: Record<string, unknown> | undefined,
  scope: string, owner: string): NativeOperation {
  const code = /^\/api\/code-workspaces\/(\d+)(?:\/([a-z-]+))?$/.exec(path);
  if (code) return fileOperation(decimal(code[1]), method, code[2], query, body);
  const initial = /^\/api\/desktop-browser\/runtime\/tasks\/(\d+)\/initial$/.exec(path);
  if (initial && method === 'GET' && !query) {
    const task = decimal(initial[1]);
    return { path: '/api/desktop-browser/runtime/tasks/' + task + '/initial', method,
      limit: 6 * 1024 * 1024, parse: value => browserState(value, scope, task) };
  }
  const taskRoute = /^\/api\/desktop-workspace\/tasks\/(\d+)\/(artefacts|apps|terminals)(?:\/([\w-]+)(?:\/([a-z]+))?)?$/.exec(path);
  if (!taskRoute) forbidden();
  const task = decimal(taskRoute[1]);
  const [, , resource, id, action] = taskRoute;
  if (resource === 'artefacts' && method === 'GET') return artefacts(task, id, action, query);
  if (resource === 'apps') return apps(task, id, action, method, query, body);
  if (resource === 'terminals') return terminals(task, id, action, method, query, body, owner);
  return forbidden();
}
