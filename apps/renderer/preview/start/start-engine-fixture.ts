import type { BackendResult, FoundRepository, SessionChatCatalog, StartOptions, StartOptionsQuery, StartReceipt, StartRequest, WorkspaceProject, WorkspaceTask } from '@elevenex/shared';
import type { LeadFixture } from '../lead-fixture';
import { previewChatState, type SessionChatFixture } from '../session-chat-fixture';
import { previewSession, previewTask, type WorkspaceRowsFixture } from '../workspace-rows-fixture';

const ok = <T>(value: T): BackendResult<T> => ({ ok: true, value });
const hour = 3_600_000;
interface Projects { list(): readonly WorkspaceProject[]; add(name: string): WorkspaceProject }
export type StartReply = 'ready' | 'held' | 'lost' | 'refused' | 'older';

export const previewRepositories = (count: number): FoundRepository[] => [
  { path: '/preview/website', name: 'website', repoId: null, projectId: null, usedAt: Date.now() - hour },
  { path: '/preview/payments-api', name: 'payments-api', repoId: 1, projectId: 1, usedAt: Date.now() - 5 * hour },
  { path: '/preview/storefront', name: 'storefront', repoId: 2, projectId: 2, usedAt: Date.now() - 20 * hour },
  ...['design-tokens', 'mobile', 'docs', 'infrastructure', 'billing-worker', 'search', 'experiments/very-long-repository-name-that-does-not-fit'].map((name, index): FoundRepository =>
    ({ path: '/preview/code/' + name, name: name.split('/').pop()!, repoId: null, projectId: null, usedAt: Date.now() - (30 + index * 24) * hour })),
  ...Array.from({ length: Math.max(0, count - 10) }, (_, index): FoundRepository => ({ path: '/preview/archive/service-' + (index + 1), name: 'service-' + (index + 1), repoId: null, projectId: null, usedAt: null })),
].slice(0, count);

/** An engine that takes a first message: one receipt for each request, then the workspace, then the lead. */
export class StartEngineFixture {
  repositories: readonly FoundRepository[] = previewRepositories(10);
  searching = false;
  presets = previewChatState().presets;
  defaultPreset: string | null = 'deep';
  providers = [{ id: 'claude', label: 'Claude Code' }, { id: 'codex', label: 'Codex' }];
  reply: StartReply = 'ready';
  optionsDelay = 0;
  /** How long each step of a start takes. Without one it goes on when `next` is called. */
  pace: number | null = 350;
  /** What was asked for, in order. A repeated request is here twice and has one receipt. */
  readonly requests: StartRequest[] = [];
  readonly receipts = new Map<string, StartReceipt>();
  private readonly waiting = new Map<number, { readonly request: StartRequest; readonly receipt: StartReceipt; readonly files: Set<string>; step: number }>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private held: (() => void)[] = [];
  private searched: (() => void)[] = [];

  constructor(private readonly rows: WorkspaceRowsFixture, private readonly chat: SessionChatFixture, private readonly leads: LeadFixture, private readonly projects: Projects) {}

  async options(query: StartOptionsQuery): Promise<BackendResult<StartOptions>> {
    if (this.reply === 'older') return { ok: false, error: { code: 'http', status: 404, message: 'The selected resource no longer exists.' } };
    if (this.optionsDelay) await this.after(this.optionsDelay);
    if (query.wait && this.searching) await new Promise<void>(resolve => this.searched.push(resolve));
    const fallback = this.presets.find(row => row.id === this.defaultPreset)?.provider ?? this.providers[0]?.id;
    return ok({ repositories: this.repositories, searching: this.searching, providers: this.providers, presets: this.presets, defaultPreset: this.defaultPreset,
      catalog: this.catalog(query.provider ?? fallback) });
  }
  endSearch(repositories: readonly FoundRepository[]): void {
    this.repositories = repositories; this.searching = false;
    for (const done of this.searched.splice(0)) done();
  }

  async start(request: StartRequest): Promise<BackendResult<StartReceipt>> {
    this.requests.push(request);
    if (this.reply === 'older') return { ok: false, error: { code: 'transport', message: 'The engine could not be reached.' } };
    if (this.reply === 'held') await new Promise<void>(resolve => this.held.push(resolve));
    if (this.reply === 'refused') return { ok: false, error: { code: 'http', status: 422, message: 'This folder is not a repository any more.' } };
    const receipt = this.receipts.get(request.requestId) ?? this.begin(request);
    return this.reply === 'lost' ? { ok: false, error: { code: 'outcome-unknown', message: 'The reply was lost.' } } : ok(receipt);
  }
  release(): void { this.reply = 'ready'; for (const done of this.held.splice(0)) done(); }

  private begin(request: StartRequest): StartReceipt {
    const path = request.paths?.[0], found = this.repositories.find(row => row.path === path);
    const project = this.projects.list().find(row => row.id === (request.projectId ?? found?.projectId)) ?? this.projects.add(found?.name ?? 'new-project');
    const id = Math.max(0, ...this.rows.tasks.map(row => row.id)) + 1, session = Math.max(0, ...this.rows.sessions.map(row => row.id)) + 1;
    const title = Array.from(request.text.split('\n')[0] || request.files?.[0]?.name || 'New work').slice(0, 60).join('');
    const receipt = { task: id, session, project: project.id, repo: project.id };
    this.receipts.set(request.requestId, receipt);
    this.rows.tasks = [previewTask(id, project.id, title, 'start-' + id, { projectName: project.name, repoName: found?.name ?? project.name, state: 'preparing', setupStep: 'queued', updatedAt: new Date().toISOString(),
      start: { requestId: request.requestId, text: request.text, state: 'waiting' } }), ...this.rows.tasks];
    this.rows.sessions = [...this.rows.sessions, previewSession(session, id, title, 'queued', { canDelete: true })];
    this.waiting.set(id, { request, receipt, files: new Set(request.files?.map(file => file.id)), step: 0 });
    this.schedule(id);
    return receipt;
  }
  /** The next step of a start: fetching, checking out, and the lead at work. */
  next(task = [...this.waiting.keys()].at(-1) ?? 0): void {
    const row = this.waiting.get(task);
    if (!row || row.step === 2 && row.files.size) return;
    row.step++;
    if (row.step === 1) this.rows.patchTask(task, { setupStep: 'fetching' });
    else if (row.step === 2) this.rows.patchTask(task, { setupStep: 'checkout' });
    else { void this.begun(task); return; }
    this.schedule(task);
  }
  fail(what: 'setup' | 'message', task = [...this.waiting.keys()].at(-1) ?? 0): void {
    const row = this.waiting.get(task);
    if (!row) return;
    if (what === 'setup') this.rows.patchTask(task, { state: 'failed', setupIssue: { code: 'other', message: 'The disk is full. Free some space on this machine.', canUseSnapshot: false } });
    else this.rows.patchTask(task, { state: 'ready', setupStep: undefined, start: { requestId: row.request.requestId, text: row.request.text, state: 'failed', message: 'Claude Code is signed out. Sign in, then send it again.' } });
    this.waiting.delete(task);
  }
  uploaded(file: string): void {
    for (const [task, row] of this.waiting) if (row.files.delete(file) && !row.files.size && row.step === 2) this.schedule(task);
  }
  private async begun(task: number): Promise<void> {
    const row = this.waiting.get(task);
    if (!row) return;
    this.waiting.delete(task);
    await this.leads.change('', { task, revision: 0, requestId: row.request.requestId, command: { action: 'start', session: row.receipt.session, brief: row.request.text || 'See the attached files.',
      limits: { parallel: null, assignments: null, integrate: true, builder: null, investigator: null, verifier: null } } });
    const at = new Date().toISOString(), state = previewChatState();
    this.chat.seed(row.receipt.session, { items: [{ id: 'first-' + task, kind: 'user', text: row.request.text || 'See the attached files.', timestamp: at, toolId: null, toolName: null, toolKind: null, input: '', error: false, truncated: false }],
      state: { ...state, providerLocked: true, phase: 'running', canInterrupt: true } });
    const patch: Partial<WorkspaceTask> = { state: 'ready', setupStep: undefined, start: undefined };
    this.rows.patchTask(task, patch);
  }
  /** The lead answers, so that the conversation goes on. */
  answer(text: string, task = [...this.receipts.values()].at(-1)?.task ?? 0): void {
    const session = [...this.receipts.values()].find(row => row.task === task)?.session;
    if (session) this.chat.appendAssistant(text, session);
  }
  private catalog(provider = 'claude'): SessionChatCatalog {
    const claude = provider === 'claude';
    return { provider, label: claude ? 'Claude Code' : 'Codex', model: claude ? 'sonnet' : 'gpt-6', reasoning: 'medium', fast: false, reasoningAvailable: true, fastAvailable: !claude, error: null,
      models: claude ? [{ id: 'sonnet', label: 'Claude Sonnet', reasoningEfforts: ['low', 'medium', 'high'], supportsFastMode: false }, { id: 'opus', label: 'Claude Opus', reasoningEfforts: ['low', 'medium', 'high', 'max'], supportsFastMode: false }]
        : [{ id: 'gpt-6', label: 'GPT-6', reasoningEfforts: ['low', 'medium', 'high', 'xhigh'], supportsFastMode: true }] };
  }
  private schedule(task: number): void { if (this.pace !== null) void this.after(this.pace).then(() => this.next(task)); }
  private after(time: number): Promise<void> {
    return new Promise(resolve => {
      const timer = setTimeout(() => { this.timers.delete(timer); resolve(); }, time);
      this.timers.add(timer);
    });
  }
  dispose(): void { for (const timer of this.timers) clearTimeout(timer); this.timers.clear(); this.held = []; this.searched = []; }
}
