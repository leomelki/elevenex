import type { BackendResult, ElevenexBridge, TaskArtefact, TaskBrowserState, TaskBrowserTab, TaskReviewFile, TaskTerminal } from '@elevenex/shared';
import { StartTabFixture } from './task-browser-demo.component';
import { reviewFile, reviewList } from './task-review-fixture';

const ok = <T>(value: T): BackendResult<T> => ({ ok: true, value });
const absent = (message: string): BackendResult<never> => ({ ok: false, error: { code: 'http', status: 404, message } });
const checkouts = new Map([
  [21, { branch: 'fix/idempotent-retries-lead', paths: ['src/payments/retry.ts', 'src/payments/receipts.ts', 'tests/concurrent-retries.spec.ts'], before: 'return charge(request);', after: 'return chargeOnce(request.key, request);' }],
  [22, { branch: 'chore/remove-coupons-v1', paths: ['src/coupons/compat.ts', 'tests/mobile-coupons.spec.ts'], before: 'return couponV1(code);', after: 'return coupons.get(code);' }],
  [23, { branch: 'test/checkout-e2e', paths: ['tests/checkout/card.spec.ts', 'tests/checkout/challenge.spec.ts'], before: 'await form.submit();', after: 'await checkout.completeChallenge();' }],
]);

class LeadBrowser extends StartTabFixture {
  constructor(scopeId: string, taskId: number) {
    super();
    const url = taskId === 21 ? 'http://localhost:4310/checkout' : taskId === 23 ? 'http://localhost:4173/tests' : '';
    const tabs: TaskBrowserTab[] = url ? [{ id: 'preview-page-' + taskId, title: taskId === 21 ? 'Checkout' : 'Checkout test runner', url,
      by: 'you', driver: 'you', agentSessionId: null, generation: 1, loading: false, ready: true, canGoBack: false, error: null, errors: 0,
      width: 'full', theme: 'system', slowNetwork: false, waiting: false }] : [];
    this.state = { ...this.state, scopeId, taskId, active: tabs[0]?.id ?? null, tabs, ports: [] };
  }
  snapshot(): TaskBrowserState { return this.state; }
}

/** Reuse the production task adapters with small, addressable tool resources in the tools=1 preview. */
export function leadPanelToolsFixture(): Partial<ElevenexBridge> {
  const browsers = new Map<string, LeadBrowser>();
  const browser = (scope: string, id: number) => {
    const key = scope + ':' + id;
    let task = browsers.get(key);
    if (!task) { task = new LeadBrowser(scope, id); browsers.set(key, task); }
    return task;
  };
  const terminals = (id: number): TaskTerminal[] => {
    const task = checkouts.get(id);
    if (!task) return [];
    const serve = id === 21, failed = id === 22;
    return [{ id: id * 10, taskId: id, title: serve ? 'Checkout server' : id === 22 ? 'Mobile compatibility' : 'Browser tests',
      generation: 'run-' + id, sequence: 1, alive: serve, cwd: '/checkout', branch: task.branch, status: serve ? 'serving' : failed ? 'failed' : 'exited',
      command: serve ? 'pnpm dev' : failed ? 'pnpm test:mobile' : 'pnpm test:e2e', exitCode: serve ? null : failed ? 1 : 0,
      port: serve ? 4310 : null, canRerun: false,
      services: serve ? [{ port: 4310, host: 'localhost', protocol: 'http', path: '/checkout' }] : [] }];
  };
  const artefact: TaskArtefact = { taskId: 21, id: 'retry-results', revision: 1, format: 'text', title: 'Retry validation',
    folder: [], entry: false, publishedAt: '2026-12-07T09:00:00Z', bytes: 42, parts: [], sessionId: 211 };
  return {
    taskBrowserRead: async (scope, taskId) => ok(browser(scope, taskId).snapshot()),
    taskBrowserPreview: async (scopeId, taskId) => {
      const state = browser(scopeId, taskId).snapshot();
      return ok({ scopeId, taskId, active: state.active, tabs: state.tabs.map(({ id, title, url }) => ({ id, title, url })) });
    },
    taskBrowserCommand: (scope, taskId, input) => browser(scope, taskId).taskBrowserCommand(scope, taskId, input),
    taskBrowserHide: async () => undefined, taskBrowserDeactivate: async () => undefined, taskBrowserLayout: async () => undefined,
    taskTerminalList: async (_scope, taskId) => ok({ taskId, terminals: terminals(taskId), scripts: [], limit: 16 }),
    taskTerminalRead: async (_scope, input) => {
      const terminal = terminals(input.taskId).find(item => item.id === input.terminalId);
      if (!terminal) return absent('This terminal closed.');
      return ok({ terminal, generation: terminal.generation, from: input.after, next: 1, gap: false, more: false,
        data: input.after ? '' : terminal.command + '\r\n' + (terminal.port ? 'Listening on port 4310' : 'Exit ' + terminal.exitCode) + '\r\n' });
    },
    taskTerminalOpenPort: async (_scope, input) => input.taskId === 21 && input.port === 4310 ? ok({ accepted: true, url: 'http://localhost:4310/checkout' }) : absent('Server closed.'),
    taskAppsRead: async (_scope, taskId) => ok(taskId === 21 ? [{ taskId, runId: 'checkout-desktop', name: 'Checkout desktop', status: 'running', mode: 'native', startedAt: Date.parse(artefact.publishedAt) }] : []),
    taskArtefactList: async (_scope, taskId) => ok({ taskId, items: taskId === 21 ? [artefact] : [], next: null }),
    taskArtefactVersions: async (_scope, taskId, id) => ok({ taskId, items: taskId === 21 && id === artefact.id ? [artefact] : [], next: null }),
    taskArtefactOpen: async (_scope, address) => address.taskId === 21 && address.id === artefact.id
      ? ok({ artefact, payload: { kind: 'text', text: '200 concurrent retries · 1 charge per key.' } }) : absent('Artefact unavailable.'),
    taskReviewList: async (scope, input) => {
      const task = checkouts.get(input.taskId);
      if (!task) return reviewList(scope, input);
      const files: TaskReviewFile[] = task.paths.filter(path => path.includes(input.query ?? '')).map(path => ({ path, status: 'M', add: 1, del: 1 }));
      return ok({ taskId: input.taskId, comparison: input.comparison, revision: 'b'.repeat(64), branch: task.branch, base: 'origin/main',
        head: 'c'.repeat(40), files: files.slice(input.offset), total: files.length, lineTotals: { add: files.length, del: files.length }, offset: input.offset, nextOffset: null });
    },
    taskReviewFile: async (scope, input) => {
      const task = checkouts.get(input.taskId);
      if (!task) return reviewFile(scope, input);
      if (!task.paths.includes(input.path)) return absent('File unavailable.');
      return ok({ ...input, fileRevision: 'c'.repeat(64), nextOffset: null, lines: [{ id: 'old', kind: 'del', oldNumber: 14, text: task.before }, { id: 'new', kind: 'add', newNumber: 14, text: task.after }] });
    },
  };
}
