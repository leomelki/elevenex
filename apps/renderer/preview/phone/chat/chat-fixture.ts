import type { SessionChatAction, SessionChatDelivery, SessionChatItem, SessionChatPage, SessionChatState, WorkspaceTaskPage } from '@elevenex/shared';
import { parseChatAction } from '@elevenex/shared/backend-http';
import { chatItem, chatState, workspaceSession } from '../../../src/app/testing/samples';
import { changes, revision } from '../phone-data';
import { PhoneFixture } from '../phone-fixture';

const target = { taskId: 11, sessionId: 101 };
const path = '/api/desktop-workspace/tasks/11/sessions/101/chat';
const newSession = workspaceSession(401, 11, { name: 'New chat', provider: 'codex' });
const feed = 'ff12dc03-6a53-4675-96cd-08444ee1dbfe';
export const providers = [
  { id: 'codex', label: 'Codex' }, { id: 'claude', label: 'Claude Code' },
  { id: 'antigravity', label: 'Antigravity' }, { id: 'pi', label: 'Pi' }, { id: 'opencode', label: 'OpenCode' },
];
const models = [
  { id: 'standard', label: 'Standard', reasoningEfforts: ['low', 'high'], supportsFastMode: true },
  { id: 'swift', label: 'Swift', reasoningEfforts: [], supportsFastMode: false },
];
export const running = { phase: 'running', canInterrupt: true, activePromptId: 'p1' } as const;

export function failure(status: number, message: string): Response {
  return Response.json({ code: 'trial', message }, { status });
}

export function savedActivity(): SessionChatItem[] {
  return [chatItem('p1', 'user', 'Check the retry delay.', {
    editable: true, completedTurn: { revision, endId: 'a1', total: 2, beforeReply: 2, failures: 0, counts: { run: 1 },
      reply: [chatItem('a1', 'assistant', 'Tests passed.')], changes: { files: changes, total: 2 } },
  })];
}

type ChatCommand = SessionChatAction & { deliveryId?: string };
type Reply = Response | Promise<Response>;

/** Replaces just one conversation on the unmodified in-memory phone host.
 * Every stream, mutation and response still crosses the portable HTTP codecs. */
export class ChatFixture {
  readonly base = new PhoneFixture();
  readonly commands: ChatCommand[] = [];
  readonly requests: { route: string; url: URL; signal?: AbortSignal | null }[] = [];
  readonly uploads: { name: string; offset: number; size: number }[] = [];
  readonly deliveries: string[] = [];
  delivery: SessionChatDelivery['status'] = 'accepted';
  respond?: (action: ChatCommand) => Reply | undefined;
  read?: (route: string, url: URL, init: RequestInit) => Reply | undefined;
  create?: () => Reply;
  creations = 0;
  uploadFailed = false;
  items: readonly SessionChatItem[] = [
    chatItem('p1', 'user', 'Check the retry delay.', { editable: true, turnChanges: { files: changes, total: 2 } }),
    chatItem('a1', 'assistant', 'See [retry](src/billing/retry.ts#L3C4).'),
  ];
  before: string | null = null;
  private sequence = 0;
  private publish?: (page: Partial<SessionChatPage>) => void;
  state = chatState({
    providers, models, model: 'standard', reasoning: 'low', permissionMode: 'default',
    permissionModes: ['default', 'acceptEdits', 'bypassPermissions'],
    presets: [{ id: 'daily', provider: 'codex', providerLabel: 'Codex', name: 'Daily',
      model: 'standard', modelLabel: 'Standard', fast: false, reasoning: 'high' }],
  });

  private packet(): SessionChatPage {
    return { ...target, reset: true, items: this.items, cursor: feed + ':' + ++this.sequence + ':0',
      before: this.before, next: null, events: [], state: this.state };
  }

  update(patch: Partial<SessionChatState>): void {
    this.state = { ...this.state, ...patch };
    this.publish?.({ reset: false, items: [] });
  }

  rewrite(id: string, text: string): void {
    this.items = [chatItem(id, 'user', text, { editable: true })];
    this.state = { ...this.state, historyRewrite: 'fresh-' + id };
    this.publish?.({ reset: true });
  }

  append(id: string, text: string): void {
    this.items = this.items.map(item => item.id === id ? { ...item, text: item.text + text } : item);
    this.publish?.({ reset: false, items: [], events: [{ type: 'delta', id, text }] });
  }

  private events(init: RequestInit, empty = false): Response {
    const encoder = new TextEncoder();
    let after = new Headers(init.headers).get('Last-Event-ID');
    const stream = new ReadableStream<Uint8Array>({
      start: controller => {
        const push = (change: Partial<SessionChatPage>) => {
          const page = { ...this.packet(), ...change };
          controller.enqueue(encoder.encode('id: ' + page.cursor + '\nevent: chat\ndata: ' + JSON.stringify({ after, page }) + '\n\n'));
          after = page.cursor;
        };
        if (!empty) this.publish = push;
        init.signal?.addEventListener('abort', () => {
          if (this.publish === push) this.publish = undefined;
          try { controller.close(); } catch { /* The stream was already cancelled. */ }
        }, { once: true });
        push(empty ? { sessionId: newSession.id, before: null, items: [], state: chatState() } : {});
      },
    });
    return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
  }

  private command(body: Record<string, unknown>): Reply {
    const action = { ...parseChatAction(body), ...(typeof body['deliveryId'] === 'string' ? { deliveryId: body['deliveryId'] } : {}) };
    this.commands.push(action);
    const response = this.respond?.(action);
    if (response) return response;
    const queue = this.state.queue;
    switch (action.type) {
      case 'permission': this.update({ permission: null }); break;
      case 'answer': this.update({ question: null }); break;
      case 'provider': this.update({ provider: action.provider }); break;
      case 'reasoning': this.update({ reasoning: action.effort }); break;
      case 'model': {
        const model = this.state.models.find(row => row.id === action.model);
        this.update({ model: action.model, fast: !!model?.supportsFastMode && this.state.fast,
          reasoning: model?.reasoningEfforts.includes(this.state.reasoning ?? '') ? this.state.reasoning : null });
        break;
      }
      case 'fast': this.update({ fast: action.enabled }); break;
      case 'plan': this.update({ plan: action.enabled }); break;
      case 'permission-mode': this.update({ permissionMode: action.mode }); break;
      case 'preset': this.update({ reasoning: this.state.presets.find(row => row.id === action.id)?.reasoning ?? null }); break;
      case 'stop': this.update({ phase: 'idle', activePromptId: undefined, canInterrupt: false, queueHeld: 'stopped' }); break;
      case 'resume-queue': this.update({ ...running, queueHeld: undefined, queue: queue.slice(1) }); break;
      case 'send':
        if (action.queue) this.update({ queue: [...queue, { id: action.deliveryId!, text: action.text }] });
        else {
          const item = chatItem('sent-' + this.sequence, 'user', action.text);
          this.items = [...this.items, item];
          this.publish?.({ reset: false, items: [], events: [{ type: 'item', item }] });
        }
        break;
      case 'cancel-queued': case 'steer-queued': case 'send-again':
        this.update({ queue: queue.filter(row => row.id !== action.id),
          undelivered: this.state.undelivered?.filter(row => row.id !== action.id) }); break;
      case 'reorder-queue':
        this.update({ queue: action.ids.map(id => queue.find(row => row.id === id)!) }); break;
      case 'edit-prompt':
        this.items = [chatItem(action.itemId, 'user', action.text)];
        this.state = { ...this.state, historyRewrite: 'new-history' };
        break;
    }
    return Response.json({ accepted: true });
  }

  readonly fetch: typeof fetch = async (input, init = {}) => {
    const url = new URL(String(input), location.origin);
    if (!url.pathname.includes('/api/')) return this.base.fetch(input, init);
    const api = url.pathname.slice(url.pathname.indexOf('/api/'));
    if (api === '/api/desktop-workspace/sessions' && init.method === 'POST') {
      this.creations++;
      return this.create?.() ?? Response.json(newSession);
    }
    if (this.creations && api === '/api/desktop-workspace/tasks') {
      const reply = await this.base.fetch(input, init);
      if (!reply.ok) return reply;
      const page: WorkspaceTaskPage = await reply.json();
      return Response.json({ ...page, items: page.items.map(task => task.id === newSession.taskId
        ? { ...task, sessions: { ...task.sessions, items: [newSession, ...task.sessions.items] } } : task) });
    }
    if (this.creations && api === '/api/desktop-workspace/tasks/11/sessions/401/chat/events') return this.events(init, true);
    if (api === '/api/code-workspaces/11/filenames') return Response.json({ paths: ['/src/retry.ts'], limited: false });
    if (api !== path && !api.startsWith(path + '/')) return this.base.fetch(input, init);
    const route = api.slice(path.length + 1);
    this.requests.push({ route, url, signal: init.signal });
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : {};
    if (!route && init.method === 'POST') return this.command(body);
    const alternate = this.read?.(route, url, init);
    if (alternate) return alternate;
    if (route === 'events') return this.events(init);
    if (route === 'attachments') {
      const { id, name, size, offset, data } = body;
      this.uploads.push({ name, size, offset });
      if (this.uploadFailed) return failure(400, 'Upload was refused.');
      const next = offset + atob(data).length;
      return Response.json({ id, offset: next, path: next === size ? 'pending/' + name : null });
    }
    if (route.startsWith('delivery/')) {
      const deliveryId = route.slice('delivery/'.length);
      this.deliveries.push(deliveryId);
      return Response.json({ ...target, deliveryId, status: this.delivery });
    }
    const query = url.searchParams;
    if (route === 'catalog') return Response.json({ provider: query.get('provider'), label: 'Agent', models,
      model: 'standard', reasoning: 'high', fast: false, reasoningAvailable: true, fastAvailable: true, error: null });
    if (route === 'slash') return Response.json({ ...target, provider: query.get('provider'),
      items: [{ label: '/review', token: '$review', kind: 'skill', description: 'Review a patch.' }] });
    if (route === 'prompt-edit') return Response.json({ ...target, itemId: 'p1', text: 'Check the retry delay.',
      revision, laterPrompts: 2, keepsContext: true });
    if (route === 'agent') return Response.json({ agentId: query.get('agentId'), status: 'completed', prompt: 'Review this.',
      title: 'Reviewer', model: 'standard', context: null, availability: 'available', message: '',
      items: [chatItem('child-a', 'assistant', query.has('before') ? 'Started earlier.' : 'Looks good.')],
      before: query.has('before') ? null : 'cursor' });
    if (route === 'turn-work') return Response.json({ ...target, turnId: 'p1', revision, total: 2, offset: 0, nextOffset: null,
      timeline: [{ id: 'cmd', kind: 'call', toolName: 'Bash', toolKind: 'bash', label: 'pnpm test', resultId: 'output' }, null] });
    if (route === 'tool-details') return Response.json({ ...target, turnId: 'p1',
      item: { id: 'cmd', revision, record: chatItem('cmd', 'tool_use', '', {
        toolName: 'Bash', toolKind: 'bash', toolId: 'run', input: JSON.stringify({ command: 'pnpm test' }),
      }) },
      result: { id: 'output', revision, record: chatItem('output', 'tool_result', '34 tests passed', { toolId: 'run' }) },
    });
    if (route === 'changes') return Response.json({
      turnId: query.get('turnId'), revision, offset: 0, nextOffset: null, files: changes, total: 2,
      content: query.has('path') ? { path: query.get('path'), lines: [
        { id: 'ln1', kind: 'add', text: 'retryOnce()', newNumber: 2 },
      ], nextOffset: null } : null,
    });
    if (!route) return Response.json(this.packet());
    return failure(404, 'No such trial resource.');
  };
}
