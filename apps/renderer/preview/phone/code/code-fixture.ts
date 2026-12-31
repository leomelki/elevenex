import type { WorkspaceCommitQuery, WorkspaceGitAction } from '@elevenex/shared';

export interface CodeTrial {
  readonly requests: string[];
  readonly git: WorkspaceGitAction[];
  readonly edits: { path: string; revision: string | null }[];
  readonly files: Map<string, string>;
  readonly folders: Set<string>;
  conflict: boolean;
  loseSave: boolean;
  loseCommit: boolean;
  previewChanged: boolean;
  empty: boolean;
  binary?: boolean;
  hold?: string;
  release?: () => void;
}

interface PreviewPhone {
  readonly connection: {
    readonly gateway: { request: typeof fetch };
    machine(): { machineId: string } | null;
  };
  codeTrial?: CodeTrial;
}

/** Isolated, in-memory wire responses for TestBed and the native capture runner.
 * Capture supplies its component after the gallery has paired. Keep this function self-contained. */
export function codeFixture(source: typeof fetch): { request: typeof fetch; trial: CodeTrial };
export function codeFixture(source: PreviewPhone): void;
export function codeFixture(source: typeof fetch | PreviewPhone) {
  if (typeof source !== 'function' && (source.connection.machine()?.machineId !== 'phone-preview' || !document.querySelector('ex-phone-demo'))) {
    throw new Error('Use the isolated phone preview only.');
  }
  const fallback = typeof source === 'function' ? source : source.connection.gateway.request;
  const initial = [
    'import { charge } from "./bank";', 'import { delay } from "./time";', '',
    'const attempts = 3;', 'const wait = 2_000;', '',
    'export async function pay(id: string) {', '  const key = requestKey(id);', '',
    '  for (let i = 0; i < attempts; i++) {', '    try {', '      return await charge(id, key);', '    } catch (error) {',
    '      if (isDeclined(error)) throw error;', '      await delay(wait);', '    }', '  }', '}',
    '', 'function requestKey(id: string) {', '  return "payment-" + id;', '}', '',
  ].join('\n');
  const files = new Map([
    ['/src/retry.ts', initial],
    ['/src/retry.test.ts', 'it("keeps the payment key", async () => {\n  await pay("one");\n});\n'],
    ['/README.md', '# Payments\n\nRetry only on network errors.\n'],
    ['/.env.local', 'PRIVATE_PREVIEW_VALUE=hidden\n'], ['/large.ts', ''], ['/logo.png', '\x00binary'],
    ['/locked.txt', 'Read only'], ['/src/empty.ts', ''],
  ]);
  const folders = new Set(['/', '/src', '/docs']);
  const trial: CodeTrial = { requests: [], git: [], edits: [], files, folders, conflict: false, loseSave: false,
    loseCommit: false, previewChanged: false, empty: false };
  const initialRevision = '2'.repeat(64);
  const checkout = { files, folders, versions: new Map<string, string>() };
  const maps = { files: new Map([['/src/retry.ts', 'const offline = true;']]), folders: new Set(['/', '/src']), versions: new Map<string, string>() };
  let version = 16, branch = 'fix/retries', committed = false;
  const changed = [
    { path: 'src/retry.ts', status: 'M', staged: true, add: 8, del: 2 },
    { path: 'src/retry.test.ts', status: 'A', staged: false, add: 6, del: 0 },
    { path: '.env.local', status: 'M', flag: 'secrets', staged: false, add: 1, del: 1 },
    { path: 'large.ts', status: 'M', large: true, staged: false, add: 0, del: 0 },
  ];
  const json = (value: unknown) => Response.json(value);
  const failure = (status: number, code: string, message: string) => Response.json({ code, message }, { status });
  const conflicts = () => failure(409, 'file-conflict', 'This file changed on disk.');
  const missing = () => failure(404, 'missing', 'File no longer exists.');
  const exists = () => failure(409, 'exists', 'An entry with that name already exists.');
  const accepted = () => json({ accepted: true });
  const encode = (text: string) => {
    const bytes = new TextEncoder().encode(text);
    let value = '';
    for (let i = 0; i < bytes.length; i += 8192) value += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return btoa(value);
  };
  const request: typeof fetch = async (input, init) => {
    if (typeof input !== 'string') throw new Error('Expected the phone origin.');
    const url = new URL(input, location.origin);
    const match = /^\/phone\/preview-\d+\/api\/(code-workspaces|desktop-workspace\/tasks)\/(11|12)(?:\/(.+))?$/.exec(url.pathname);
    if (!match) return fallback(input, init);
    const [, resource, task, action = ''] = match, taskId = Number(task), query = url.searchParams;
    if (resource !== 'code-workspaces' && !['git', 'commit-preview', 'review/files', 'review/file'].includes(action)) return fallback(input, init);
    if (init?.signal?.aborted) throw init.signal.reason;
    trial.requests.push(action);
    if (trial.hold === action) {
      trial.hold = undefined;
      const { signal } = init ?? {};
      await new Promise<void>(resolve => {
        trial.release = () => {
          signal?.removeEventListener('abort', done);
          trial.release = undefined;
          resolve();
        };
        const done = trial.release;
        signal?.addEventListener('abort', done, { once: true });
      });
      if (signal?.aborted) throw signal.reason;
    }
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
    const path: string = body.path;
    if (resource === 'code-workspaces') {
      const { files, folders, versions } = taskId === 11 ? checkout : maps;
      const identity = (taskId === 11 ? '1' : '5').repeat(64);
      if (!action) return json({ taskId, identity, storageIdentity: identity, name: taskId === 11 ? 'Checkout reliability' : 'Offline maps',
        branch: taskId === 11 ? branch : 'work/offline-maps' });
      if (body.identity !== identity || init?.method !== 'POST') return failure(409, 'workspace-changed', 'Open the checkout again.');
      const current = versions.get(path) ?? initialRevision;
      if (action === 'changes') return json({ sequence: version, reset: body.after !== version, paths: [] });
      if (action === 'stat') {
        if (!files.has(path) && !folders.has(path)) return missing();
        return json({ type: folders.has(path) ? 2 : 1, size: path === '/large.ts' ? 800_000 : files.get(path)?.length ?? 0,
          permissions: path === '/locked.txt' ? 1 : undefined, ctime: 1, mtime: 2 });
      }
      if (action === 'read') return files.has(path) ? json({ content: encode(files.get(path)!), revision: current }) : missing();
      if (action === 'directory') {
        if (!folders.has(path)) return missing();
        const entries = [...folders, ...files.keys()].filter(name => name !== '/' && (name.slice(0, name.lastIndexOf('/')) || '/') === path)
          .map(item => ({ name: item.split('/').at(-1), type: folders.has(item) ? 2 : 1 }));
        const start = Number(body.after ?? 0);
        return json({ entries: entries.slice(start, start + 200), next: start + 200 < entries.length ? String(start + 200) : null });
      }
      if (action === 'filenames' || action === 'search') {
        const options = [...files.keys()].filter(name => body.folder === '/' || name.startsWith(body.folder + '/'));
        const contains = (text: string) => text.toLowerCase().includes(body.query.toLowerCase());
        if (action === 'filenames') {
          const results = options.filter(contains);
          return json({ paths: results.slice(0, body.limit), limited: results.length > body.limit });
        }
        const rows = options.flatMap(path => files.get(path)!.split('\n').flatMap((text, line) => {
          if (!contains(text)) return [];
          const start = text.toLowerCase().indexOf(body.query.toLowerCase());
          return [{ path, text, line, start, end: start + body.query.length }];
        }));
        return json({ rows, id: crypto.randomUUID(), done: true, limited: false });
      }
      if (action === 'write') {
        trial.edits.push({ path, revision: body.revision });
        if (folders.has(path)) return exists();
        if (trial.conflict) {
          files.set(path, initial.replace('attempts = 3', 'attempts = 5'));
          versions.set(path, '3'.repeat(64));
          trial.conflict = false;
          return conflicts();
        }
        if (files.has(path) ? body.revision !== current : body.revision !== null) return conflicts();
        const value = new TextDecoder().decode(Uint8Array.from(atob(body.content), c => c.charCodeAt(0)));
        files.set(path, value);
        const revision = (++version).toString(16).padStart(64, '0');
        versions.set(path, revision);
        if (trial.loseSave) { trial.loseSave = false; return json({}); }
        return json({ revision });
      }
      if (action === 'mkdir') {
        if (folders.has(path) || files.has(path)) return exists();
        folders.add(path);
        return accepted();
      }
      if (action === 'rename') {
        if (folders.has(body.target) || files.has(body.target)) return exists();
        if (!folders.has(path) && !files.has(path)) return missing();
        for (const entry of [...folders, ...files.keys()]) {
          if (entry !== path && !entry.startsWith(path + '/')) continue;
          const next = body.target + entry.slice(path.length);
          if (folders.delete(entry)) folders.add(next);
          else {
            files.set(next, files.get(entry)!);
            files.delete(entry);
            versions.set(next, versions.get(entry) ?? initialRevision);
            versions.delete(entry);
          }
        }
        return accepted();
      }
      if (action === 'delete') {
        if (!folders.has(path) && !files.has(path)) return missing();
        if ([...folders, ...files.keys()].some(entry => entry.startsWith(path + '/'))) return conflicts();
        if (files.has(path) && body.revision !== current) return conflicts();
        files.delete(path); folders.delete(path); versions.delete(path);
        return accepted();
      }
      return failure(400, 'invalid', 'Unexpected file operation.');
    }
    const revision = trial.previewChanged ? 'a'.repeat(64) : 'b'.repeat(64);
    if (action === 'git') {
      if (init?.method === 'POST') {
        trial.git.push(body);
        if (body.type === 'sync' || body.type === 'push' || body.push) throw new Error('Remote writes are forbidden in previews.');
        if (body.type === 'rename-branch') branch = body.branchName;
        if (body.type === 'commit') {
          if (body.revision !== revision || !body.selection) return conflicts();
          committed = true;
          if (trial.loseCommit) { trial.loseCommit = false; return json({}); }
        }
      }
      return json({ taskId, branch, upstream: 'origin/fix/retries', ahead: committed ? 2 : 1, behind: 1, conflicted: false,
        additions: committed ? 0 : 15, deletions: committed ? 0 : 3, files: committed ? 0 : changed.length,
        changesRevision: committed ? 'd'.repeat(64) : 'c'.repeat(64) });
    }
    if (action === 'commit-preview') {
      const pick: WorkspaceCommitQuery = body;
      const items = changed.filter(row => row.path.includes(pick.query ?? ''));
      const chosen = changed.filter(item => (pick.includeUnstaged || item.staged) && !pick.excluded.includes(item.path) &&
        (!item.flag || pick.includedSecrets.includes(item.path)));
      const staged = chosen.filter(row => row.staged).length;
      return json({ taskId, revision, items, nextCursor: null, matches: items.length, total: changed.length,
        unstaged: 3, selected: { files: chosen.length, add: chosen.reduce((n, file) => n + file.add, 0),
          del: chosen.reduce((n, file) => n + file.del, 0), staged, unstaged: chosen.length - staged },
        running: ['Retry failed payments'], runningCount: 1 });
    }
    const comparison = query.get('comparison'), offset = Number(query.get('offset'));
    const base = { taskId, comparison, revision, offset, nextOffset: null };
    if (query.has('revision') && query.get('revision') !== revision) return failure(409, 'changes-moved', 'Refresh the review.');
    if (action === 'review/files') {
      const rows = trial.binary ? [{ path: 'logo.png', status: 'M', binary: true, add: 0, del: 0 }] : changed;
      const files = trial.empty ? [] : rows.filter(row => row.path.includes(query.get('query') ?? ''));
      const lineTotals = { add: files.reduce((total, file) => total + file.add, 0), del: files.reduce((total, file) => total + file.del, 0) };
      return json({ ...base, files, total: files.length, branch, head: 'a'.repeat(40), base: 'main', lineTotals });
    }
    const file = { ...base, path: query.get('path'), fileRevision: 'e'.repeat(64) };
    if (query.has('edge')) {
      const count = Number(query.get('count')), start = 6 - Number(query.get('skip')) - count;
      return json({ ...file, lines: Array.from({ length: count }, (_, i) => ({ kind: 'context', id: 'context:' + (i + start),
        oldNumber: i + start, newNumber: i + start, text: initial.split('\n')[i + start - 1] })) });
    }
    if (file.path === 'large.ts') return json({ ...file, lines: [{ id: String(offset), kind: 'add', newNumber: offset + 1,
      text: 'const batch = ' + (offset + 1) + ';' }], nextOffset: offset ? null : 1 });
    const lines = [
      { oldNumber: 6, newNumber: 6, kind: 'context', text: '' },
      { oldNumber: 7, newNumber: 7, kind: 'context', text: 'export async function pay(id: string) {' },
      { oldNumber: 8, kind: 'del', text: '  return charge(id);' },
      { newNumber: 8, kind: 'add', text: '  const key = requestKey(id);' },
      { newNumber: 9, kind: 'add', text: '  return retryNetwork(() =>' },
      { newNumber: 10, kind: 'add', text: '    charge(id, key)' },
      { newNumber: 11, kind: 'add', text: '  );' },
      { oldNumber: 9, newNumber: 12, kind: 'context', text: '}' },
    ];
    return json({ ...file, lines: lines.map((row, i) => ({ ...row, evidence: '@@ -6,4 +6,7 @@', id: String(i + 1) })),
      gaps: [{ row: 0, placement: 'first', count: 5 }] });
  };
  if (typeof source === 'function') return { request, trial };
  source.connection.gateway.request = request;
  source.codeTrial = trial;
  return;
}
