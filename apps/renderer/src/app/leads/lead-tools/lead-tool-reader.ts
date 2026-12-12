import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import type { BackendResult, ElevenexBridge, TaskArtefactAddress, TaskTerminal } from '@elevenex/shared';
import { ELEVENEX_BRIDGE } from '../../backend/backend-client.service';

export type LeadTool = 'changes' | 'code' | 'browser' | 'apps' | 'terminal' | 'artefacts';
export interface LeadToolResource {
  readonly tool: LeadTool;
  readonly path?: string;
  readonly terminalId?: number;
  readonly port?: number;
  readonly tabId?: string;
  readonly runId?: string;
  readonly artefact?: TaskArtefactAddress;
}
export interface LeadToolOpen extends LeadToolResource {
  readonly scopeId: string;
  readonly leadId: number;
  readonly taskId: number;
}
interface ResourceRow {
  readonly key: string;
  readonly icon: string;
  readonly title: string;
  readonly detail?: string;
  readonly tone?: 'danger' | 'running';
  readonly thumbnail?: string;
  readonly lines?: { readonly add: number; readonly del: number };
  readonly resource: LeadToolResource;
}
interface TaskResources {
  readonly rows: readonly ResourceRow[];
  readonly summary: string;
  readonly total?: number;
  readonly lines?: { readonly add: number; readonly del: number };
  readonly more?: boolean;
  readonly warning?: string;
}
export interface LeadToolWindow {
  readonly scopeId: string;
  readonly leadId: number;
  readonly tool: LeadTool;
  readonly taskIds: readonly number[];
  readonly appsAvailable: boolean;
}

// Each panel page covers six checkouts. Rows link into each tool's existing full paginator.
export const LEAD_TOOL_TASK_PAGE = 6;
const previewRows = 4;
const simultaneousTasks = 2;
const plural = (n: number, word: string) => n + ' ' + word + (n === 1 ? '' : 's');

function value<T>(reply: BackendResult<T>): T {
  if (!reply.ok) throw new Error(reply.error.message);
  return reply.value;
}
function terminalRow(terminal: TaskTerminal): ResourceRow {
  const failed = terminal.status === 'failed' || (terminal.exitCode !== null && terminal.exitCode !== 0);
  const detail = terminal.exitCode !== null ? 'Exit ' + terminal.exitCode : terminal.status.charAt(0).toUpperCase() + terminal.status.slice(1);
  return {
    key: 'terminal:' + terminal.id, icon: 'terminal', title: terminal.activityTitle || terminal.title,
    detail: [detail, terminal.command].filter(Boolean).join(' · '),
    tone: failed ? 'danger' : terminal.alive && terminal.status !== 'idle' ? 'running' : undefined,
    resource: { tool: 'terminal', terminalId: terminal.id },
  };
}
async function appRows(bridge: ElevenexBridge, scope: string, id: number): Promise<ResourceRow[]> {
  if (!bridge.taskAppsRead) throw new Error('This engine does not list task apps.');
  const runs = value(await bridge.taskAppsRead(scope, id));
  return runs.filter(run => run.taskId === id).map(run => ({
    key: 'app:' + run.runId, icon: 'window', title: run.name,
    detail: run.setupIssue ? 'Setup required' : run.status === 'requested' ? 'Awaiting launch' : run.status.charAt(0).toUpperCase() + run.status.slice(1),
    tone: run.status === 'failed' ? 'danger' : run.status === 'running' ? 'running' : undefined,
    resource: { tool: 'apps', runId: run.runId },
  }));
}
function summaryRows(rows: readonly ResourceRow[], noun: string, empty: string, more = false): TaskResources {
  return { rows: rows.slice(0, previewRows), total: rows.length, more: more || rows.length > previewRows,
    summary: more ? rows.length + '+ ' + noun + 's' : rows.length ? plural(rows.length, noun) : empty };
}

async function browserResources(bridge: ElevenexBridge, context: LeadToolWindow, taskId: number, signal: AbortSignal): Promise<TaskResources> {
  const { scopeId } = context;
  const pages: ResourceRow[] = [], services: ResourceRow[] = [];
  const failures: string[] = [];
  if (bridge.taskBrowserPreview) {
    try {
      const browser = value(await bridge.taskBrowserPreview(scopeId, taskId));
      if (browser.taskId === taskId && browser.scopeId === scopeId) {
        for (const tab of browser.tabs) pages.push({ key: 'tab:' + tab.id, title: tab.title, icon: 'globe', detail: tab.url,
          thumbnail: tab.id === browser.active ? browser.thumbnail : undefined, resource: { tool: 'browser', tabId: tab.id } });
        pages.sort((a, b) => Number(b.resource.tabId === browser.active) - Number(a.resource.tabId === browser.active));
      }
    } catch { failures.push('browser tabs'); }
  }
  signal.throwIfAborted();
  try {
    const list = value(await bridge.taskTerminalList(scopeId, taskId)), ports = new Set<number>();
    for (const terminal of list.terminals) {
      if (list.taskId !== taskId || terminal.taskId !== taskId || !terminal.alive) continue;
      const found = terminal.services ?? (terminal.port ? [{ port: terminal.port, protocol: terminal.protocol ?? 'http', host: 'localhost', path: '/' }] : []);
      for (const service of found) {
        if (ports.has(service.port)) continue;
        ports.add(service.port);
        const host = service.host.includes(':') && !service.host.startsWith('[') ? '[' + service.host + ']' : service.host;
        services.push({ key: 'port:' + service.port, title: service.protocol + '://' + host + ':' + service.port + service.path,
          icon: 'plug', detail: 'Dev server · ' + terminal.title, tone: 'running', resource: { tool: 'browser', terminalId: terminal.id, port: service.port } });
      }
    }
  } catch { failures.push('dev servers'); }
  signal.throwIfAborted();
  let apps: ResourceRow[] = [];
  if (context.appsAvailable) {
    try { apps = (await appRows(bridge, scopeId, taskId)).filter(row => row.tone === 'running'); }
    catch { failures.push('apps'); }
  }
  const rows = [...pages, ...services, ...apps];
  // Keep the combined list usable when one checkout has many sessions or ports.
  return { rows: rows.slice(0, 12), total: rows.length, more: rows.length > 12,
    summary: [pages.length && plural(pages.length, 'tab'), services.length && plural(services.length, 'server'), apps.length && plural(apps.length, 'app')].filter(Boolean).join(' · ') || (failures.length ? '' : 'No previews open'),
    warning: failures.length ? 'Could not load ' + failures.join(', ') + '.' : undefined };
}

async function readTask(bridge: ElevenexBridge, context: LeadToolWindow, taskId: number, signal: AbortSignal): Promise<TaskResources> {
  const scope = context.scopeId;
  switch (context.tool) {
    case 'changes': {
      if (!bridge.taskReviewList) throw new Error('This engine does not support repository comparisons.');
      const requestId = crypto.randomUUID();
      const cancel = () => { void bridge.taskReviewCancel?.(scope, requestId).catch(() => undefined); };
      signal.addEventListener('abort', cancel, { once: true });
      try {
        const page = value(await bridge.taskReviewList(scope, { taskId, comparison: 'branch', requestId, offset: 0 }));
        if (page.taskId !== taskId || page.comparison !== 'branch' || page.offset !== 0) throw new Error('The task comparison changed. Refresh these files.');
        return { total: page.guard?.count ?? page.total, lines: page.guard ? undefined : page.lineTotals,
          summary: page.guard ? plural(page.guard.count, 'file') + ' · large comparison' : page.total ? plural(page.total, 'file') : 'No branch changes',
          more: !page.guard && page.total > previewRows,
          rows: page.files.slice(0, previewRows).map(file => ({ key: file.path, icon: 'file', title: file.path, lines: file, resource: { tool: 'changes', path: file.path } })) };
      } finally { signal.removeEventListener('abort', cancel); }
    }
    case 'browser': return browserResources(bridge, context, taskId, signal);
    case 'apps': return summaryRows(await appRows(bridge, scope, taskId), 'app', 'No apps yet');
    case 'terminal': {
      const list = value(await bridge.taskTerminalList(scope, taskId));
      if (list.taskId !== taskId) throw new Error('The terminal list changed. Refresh this task.');
      return summaryRows(list.terminals.filter(item => item.taskId === taskId).map(terminalRow), 'terminal', 'No terminals open');
    }
    case 'artefacts': {
      const page = value(await bridge.taskArtefactList(scope, taskId));
      if (page.taskId !== taskId) throw new Error('The artefact list changed. Refresh this task.');
      return summaryRows(page.items.filter(item => item.taskId === taskId).map(item => ({ key: item.id, icon: item.format === 'image' ? 'eye' : 'layers', title: item.title,
        detail: [item.format === 'html' ? 'Page' : item.format.charAt(0).toUpperCase() + item.format.slice(1), item.versionLabel ?? (item.version ? 'v' + item.version : '')].filter(Boolean).join(' · '),
        resource: { tool: 'artefacts', artefact: { taskId, id: item.id, revision: item.revision } },
      })), 'artefact', 'No artefacts saved', page.next !== null);
    }
    case 'code': return { rows: [], summary: '' };
  }
}

interface TaskLoad { readonly data?: TaskResources; readonly error?: string; readonly loading: boolean }

/** One mounted overview owns its visible metadata, bounded readers, and cancellable Git reads. */
@Injectable()
export class LeadToolReader {
  private readonly bridge = inject(ELEVENEX_BRIDGE);
  private readonly results = signal<ReadonlyMap<number, TaskLoad>>(new Map());
  readonly groups = this.results.asReadonly();
  readonly loading = computed(() => [...this.groups().values()].some(group => group.loading));
  private context: LeadToolWindow | null = null;
  private readonly active = new Map<number, AbortController>();
  private waiting = new Set<number>();
  private running = 0;

  constructor() { inject(DestroyRef).onDestroy(() => this.show(null)); }

  show(next: LeadToolWindow | null): void {
    const before = this.context;
    const changed = before?.leadId !== next?.leadId || before?.tool !== next?.tool ||
      before?.scopeId !== next?.scopeId || before?.appsAvailable !== next?.appsAvailable;
    this.context = next;
    const wanted = new Set(next?.taskIds.slice(0, LEAD_TOOL_TASK_PAGE) ?? []);
    for (const [id, controller] of this.active) if (changed || !wanted.has(id)) { controller.abort(); this.active.delete(id); }
    const keep = changed ? new Map<number, TaskLoad>() : new Map([...this.groups()].filter(([id]) => wanted.has(id)));
    this.waiting = new Set([...wanted].filter(id => !keep.has(id) || keep.get(id)?.loading && !this.active.has(id)));
    for (const id of this.waiting) keep.set(id, { loading: true });
    this.results.set(keep);
    this.pump();
  }

  refresh(id?: number): void {
    const next = new Map(this.groups());
    for (const [taskId, previous] of next) if ((id === undefined || taskId === id) && !previous.loading) {
      next.set(taskId, { ...previous, loading: true }); this.waiting.add(taskId);
    }
    this.results.set(next);
    this.pump();
  }

  private pump(): void {
    const context = this.context;
    if (!context) return;
    while (this.running < simultaneousTasks && this.waiting.size) {
      const taskId = this.waiting.values().next().value!;
      this.waiting.delete(taskId);
      const controller = new AbortController();
      this.active.set(taskId, controller);
      this.running++;
      const settle = (result: TaskLoad) => {
        if (!controller.signal.aborted && this.active.get(taskId) === controller) this.results.update(groups => new Map(groups).set(taskId, result));
      };
      void readTask(this.bridge, context, taskId, controller.signal).then(data => settle({ data, loading: false }),
        error => settle({ loading: false, error: error instanceof Error ? error.message : 'Could not load this task.' }))
        .finally(() => {
          if (this.active.get(taskId) === controller) this.active.delete(taskId);
          this.running--; this.pump();
        });
    }
  }
}
