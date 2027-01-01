import { Injectable } from '@angular/core';
import type { WorkspaceSession, WorkspaceTaskRow } from '@elevenex/shared';
import { archived, cards, changes, conversation, detail, projects, revision, startingTasks } from './phone-data';
import { workspaceSession, workspaceTask } from '../../src/app/testing/samples';
import { olderTasks, ThreadFixture } from './thread-fixture';

const json = (value: unknown, status = 200) => Response.json(value, { status });
const failure = (status: number, message: string, code = 'unavailable') => json({ code, message }, status);
const done = () => new Response(null, { status: 204 });
const feed = 'ff12dc03-6a53-4675-96cd-08444ee1dbfe';
type Send = (name: string, id: string, data: unknown) => void;

/** This is the preview's entire network. Every reply goes through the real HTTP and SSE decoders. */
@Injectable()
export class PhoneFixture {
  private scope = '';
  private paired = !new URLSearchParams(location.search).has('pair');
  readonly threads = new ThreadFixture();
  private tasks = startingTasks();
  private answered = false;
  private unavailable = false;
  private cursor = 0;
  private chatCursor = '';
  private readonly messages = new Map<number, string[]>();
  private readonly created = new Set<number>();
  private readonly leads = new Set<number>();
  private readonly events = new Map<string, Send>();
  private readonly receipts = new Set<string>();
  private confirm?: () => void;
  readonly sent: number[] = [];
  opens = 0;
  holdConfirmation = false;
  failReview = false;

  constructor() {
    if (new URLSearchParams(location.search).has('threads')) this.manyThreads();
  }

  manyThreads(): void { this.tasks = [...startingTasks(), ...olderTasks()]; }

  approvePreview(): void { this.confirm?.(); }

  expire(): void {
    this.scope = '';
    this.events.get('workspace')?.('change', 'preview:' + ++this.cursor, { projects: true });
  }

  update(sessionId: number, status: WorkspaceSession['status']): void {
    const row = this.session(sessionId);
    if (!row) throw new Error('Unknown preview session');
    const changed = { ...row, status, updatedAt: new Date().toISOString() };
    this.tasks = this.tasks.map(task => task.id !== row.taskId ? task : { ...task, sessions: {
      ...task.sessions, items: task.sessions.items.map(item => item.id === sessionId ? changed : item),
    } });
    this.events.get('workspace')?.('change', 'preview:' + ++this.cursor, { sessions: [changed] });
  }

  setOffline(value: boolean): void {
    this.unavailable = value;
    if (value) this.events.get('workspace')?.('change', 'preview:' + ++this.cursor, { reset: true });
  }

  private session(id: number) {
    return id === archived.id ? archived : this.tasks.flatMap(task => task.sessions.items).find(row => row.id === id);
  }

  private stream(key: string, signal: AbortSignal | undefined | null, initial?: (send: Send) => void): Response {
    const encoder = new TextEncoder();
    let release: () => void;
    const body = new ReadableStream<Uint8Array>({
      start: controller => {
        const send: Send = (name, id, data) => controller.enqueue(encoder.encode('id: ' + id + '\nevent: ' + name + '\ndata: ' + JSON.stringify(data) + '\n\n'));
        const heartbeat = setInterval(() => controller.enqueue(encoder.encode(': live\n\n')), 10_000);
        release = () => {
          clearInterval(heartbeat);
          if (this.events.get(key) === send) this.events.delete(key);
          signal?.removeEventListener('abort', close);
        };
        const close = () => { release(); controller.close(); };
        this.events.set(key, send);
        signal?.addEventListener('abort', close, { once: true });
        initial?.(send);
      },
      cancel: () => release(),
    });
    return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    if (typeof input !== 'string' || init?.cache !== 'no-store' || init.redirect !== 'error' ||
        init.credentials !== 'same-origin' || headers.get('X-Elevenex-Phone') !== '1') throw new Error('Expected the phone transport');
    const url = new URL(input, location.origin);
    const path = url.pathname, query = url.searchParams;
    if (path.endsWith('/close')) return done();
    if (this.unavailable) return failure(503, 'Computer unavailable');
    if (path === '/phone/pair') {
      if (this.holdConfirmation) await new Promise<void>(resolve => {
        this.confirm = resolve;
        init.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      init.signal?.throwIfAborted();
      this.paired = true;
      return done();
    }
    if (path === '/phone/logout') { this.paired = false; return done(); }
    if (!this.paired) return failure(401, 'Pair this phone');
    if (path === '/phone/open') {
      this.scope = 'preview-' + ++this.opens;
      return json({ scope: { id: this.scope, environment: { kind: 'local' } }, machineId: 'phone-preview', name: 'Studio Mac' });
    }
    if (!this.scope || !path.startsWith('/phone/' + this.scope + '/api/')) return failure(409, 'Open again', 'stale-scope');
    const route = path.slice(('/phone/' + this.scope + '/api').length).replace(/^\/desktop-workspace/, '');
    if (route === '/events') return this.stream('workspace', init.signal);
    if (route === '/threads') return this.threads.read(this.tasks, query, init.signal);
    if (route === '/projects') {
      const orbit = { running: 1 + Number(this.session(3002)?.status === 'running'),
        attention: Number(!this.answered) + Number(this.session(3001)?.status === 'attention') };
      return json({
        items: projects, earlier: false, nextCursor: null, changes: 'preview:' + this.cursor,
        activity: { attention: orbit.attention, running: 2 + orbit.running, projects: { '1': { running: 1, attention: 0 },
          '2': orbit, '3': { running: 1, attention: 0 } } },
      });
    }
    if (route.startsWith('/projects/')) {
      const project = projects.find(p => p.id === Number(route.split('/')[2]));
      return project ? json({ project, repositories: { items: [
        { id: project.id, projectId: project.id, name: project.name, path: '~/code/' + project.name, defaultBase: 'main' },
      ], nextCursor: null } }) : failure(404, 'Project not found');
    }
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : {};
    if (route === '/tasks' && init.method === 'POST') {
      const taskId = this.tasks.length + 11, sessionId = taskId + 90;
      const project = projects.find(p => p.id === body.repoId);
      if (!project) return failure(404, 'Repository not found');
      const updatedAt = new Date().toISOString();
      const task: WorkspaceTaskRow = {
        ...workspaceTask(taskId, { name: body.name, projectId: project.id, projectName: project.name, updatedAt,
          branchName: 'work/' + taskId, repoId: project.id, repoName: project.name.toLowerCase() }),
        sessions: { items: [workspaceSession(sessionId, taskId, { name: body.name, updatedAt, provider: 'codex', status: 'done' })],
          archived: false, nextCursor: null },
      };
      this.tasks = [task, ...this.tasks];
      this.created.add(sessionId);
      this.events.get('workspace')?.('change', 'preview:' + ++this.cursor, { tasks: [task], sessions: task.sessions.items });
      return json(task);
    }
    if (route === '/tasks') {
      const project = Number(query.get('projectId')), anchor = Number(query.get('task'));
      const rows = this.tasks.filter(t => !project || t.projectId === project);
      const limit = Number(query.get('limit')) || 20;
      const first = Math.max(0, Math.min(rows.length - limit, rows.findIndex(task => task.id === anchor)));
      const includeArchived = Number(query.get('session')) === archived.id;
      const items = query.get('state') === 'finished' ? [] : rows.slice(first, first + limit).map(task => !includeArchived || task.id !== archived.taskId ? task :
        { ...task, sessions: { ...task.sessions, items: [...task.sessions.items, archived] } });
      return json({ items, earlier: false, nextCursor: null, changes: 'preview:' + this.cursor, state: query.get('state') || 'active' });
    }
    if (route === '/task-search') {
      const q = query.get('query')?.toLowerCase() || '';
      return json(query.get('state') === 'finished' ? [] : this.tasks.filter(task => (task.name + ' ' + task.branchName).toLowerCase().includes(q)).slice(0, 24));
    }
    if (route === '/leads') {
      if (init.method === 'POST') {
        if (body.command.action === 'start') {
          this.leads.add(body.command.session);
          this.messages.set(body.command.session, [body.command.brief]);
        }
        if (body.command.action === 'decide' || body.command.action === 'undo') {
          this.answered = body.command.action === 'decide';
          this.update(102, this.answered ? 'done' : 'attention');
          this.events.get('workspace')?.('change', 'preview:' + ++this.cursor, { projects: true });
        }
        return json({ task: body.task, session: body.task + 90, revision: 2, child: null, prompt: null, delivery: null });
      }
      return json({ items: cards(this.answered), more: false, running: [103, 104, 105], started: {}, optionalLeadLimits: true });
    }
    if (route.startsWith('/leads/')) {
      const card = cards(this.answered).find(row => row.task === Number(route.split('/')[2]));
      return card ? json(detail(card)) : failure(404, 'Goal not found');
    }
    const [, resource, task, sub, item, chat, method, delivery] = route.split('/');
    const taskId = Number(task), sessionId = Number(item), row = this.tasks.find(t => t.id === taskId);
    if (resource === 'code-workspaces') {
      if (!sub) return json({ taskId, identity: 'fixture' });
      if (sub === 'stat') return json({ type: 1, size: 90 });
      if (sub === 'directory') return json({ entries: [{ type: 1, name: 'retry.ts' }, { type: 1, name: 'retry.test.ts' }], next: null });
      if (sub === 'read') return json({ content: btoa('export async function pay(id) {\n  const key = requestKey(id);\n  return retryNetwork(() => charge(id, key));\n}\n'), revision });
    }
    if (resource === 'desktop-browser') return json({ taskId: Number(item), tabs: [{ id: 'tab-1', title: 'Checkout preview', url: 'http://localhost:3000' }],
      active: 'tab-1', privacy: 'content-withheld' });
    if (!row) return failure(404, 'This task does not exist.');
    if (!sub) return json(row);
    if (sub === 'sessions' && !item) {
      const items = query.get('view') === 'archived' ? [archived].filter(s => s.taskId === taskId) :
        row.sessions.items.filter(session => (session.parentSessionId ?? 0) === Number(query.get('parent')));
      return json({ items: items.slice(-Number(query.get('limit'))), nextCursor: null });
    }
    if (chat === 'chat') {
      const session = this.session(sessionId);
      if (!session || session.taskId !== taskId) return failure(404, 'No matching conversation');
      if (method === 'delivery') return json({ taskId, sessionId, deliveryId: delivery, status: this.receipts.has(delivery!) ? 'accepted' : null });
      const packet = () => conversation(session, this.messages.get(sessionId) ?? [], feed + ':' + ++this.cursor + ':0',
        this.created.has(sessionId), this.leads.has(sessionId));
      const channel = 'chat-' + sessionId;
      if (init.method === 'POST') {
        if (body.type === 'send') {
          this.sent.push(sessionId);
          this.receipts.add(body.deliveryId);
          this.messages.set(sessionId, [...this.messages.get(sessionId) ?? [], body.text]);
          const send = this.events.get(channel);
          if (send) {
            const page = packet();
            send('chat', page.cursor, { after: this.chatCursor, page });
            this.chatCursor = page.cursor;
          }
        }
        return json({ accepted: true });
      }
      if (method === 'events') return this.stream(channel, init.signal, send => {
        const page = packet();
        send('chat', page.cursor, { after: headers.get('Last-Event-ID'), page });
        this.chatCursor = page.cursor;
      });
      return json(packet());
    }
    if (sub === 'review') {
      if (this.failReview) return failure(409, 'The working tree changed. Reload the review.', 'revision-changed');
      const base = { taskId, comparison: query.get('comparison'), revision, offset: 0, nextOffset: null };
      if (item === 'files') return json({ ...base, branch: row.branchName, base: 'main', head: 'a'.repeat(40),
        files: changes, total: changes.length, lineTotals: { add: 18, del: 4 } });
      return json({ ...base, path: query.get('path'), fileRevision: revision, lines: [
        { id: '1', kind: 'context', oldNumber: 1, newNumber: 1, text: 'async function pay(id) {' },
        { id: '2', kind: 'del', oldNumber: 2, text: '  return charge(id)' },
        { id: '3', kind: 'add', newNumber: 2, text: '  const key = requestKey(id)' },
        { id: '4', kind: 'add', newNumber: 3, text: '  return retryNetwork(' },
        { id: '5', kind: 'add', newNumber: 4, text: '    () => charge(id, key),' },
        { id: '6', kind: 'add', newNumber: 5, text: '    { delay: 2000 })' },
        { id: '7', kind: 'context', oldNumber: 3, newNumber: 6, text: '}' },
      ] });
    }
    if (sub === 'git') return json({ taskId, branch: row.branchName, upstream: 'origin/main', ahead: 1, behind: 0,
      files: 2, additions: 18, deletions: 4, conflicted: false, changesRevision: revision });
    if (sub === 'terminals') return json({ terminals: [], limit: 8, scripts: [{ name: 'test', command: 'pnpm test' }] });
    if (sub === 'apps') return json({ apps: [] });
    if (sub === 'artefacts') {
      const content = 'Keep one payment key across retries.';
      const artefact = { id: 'retry-strategy', taskId, title: 'Retry strategy', revision: 2, format: 'markdown',
        bytes: new TextEncoder().encode(content).length, parts: [], folder: [], entry: true, sessionId: row.sessions.items[0]?.id ?? null,
        publishedAt: '2026-12-29T02:03:04.000Z' };
      return item && chat !== 'versions' ? json({ artefact, content }) :
        json({ items: [artefact], next: null, taskId });
    }
    return failure(404, 'This preview resource is unavailable.');
  };
}
