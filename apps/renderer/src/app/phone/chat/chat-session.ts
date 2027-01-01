import { DOCUMENT } from '@angular/common';
import { DestroyRef, Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import {
  isTaskReviewPath, parseTaskArtefactLink, type BackendResult, type SessionAgentReference, type SessionChatAction, type SessionChatState,
} from '@elevenex/shared';
import { SessionChatClient } from '../../backend/session-chat-client.service';
import { safeMarkdownTarget, taskAppLinkId, taskTerminalLinkId, type AgentWorkTarget, type ChatExchange, type MarkdownAsset } from '../../conversation';
import { SessionAgentTurnProjection } from '../../session-chat/session-agent-turns';
import { SessionChatAttachments } from '../../session-chat/session-chat-attachments';
import { SessionChatDrafts } from '../../session-chat/session-chat-drafts';
import { SessionChatMedia } from '../../session-chat/session-chat-media';
import { SessionChatStore, type ChatSelection } from '../../session-chat/session-chat.store';
import { WindowVisibilityService } from '../../shell/window-visibility.service';
import { parseRoute, routePath, type PhoneRoute, type ThreadRoute } from '../navigation/phone-route';
import { PhoneWorkspace } from '../phone-workspace';
import { DraftHandoff, sameWorkspace, type DraftDestination, type IncomingContext } from '../context/draft-context';
import { ChatForms, withReference, type StagedReference } from './chat-writing';

export type ChatDecision =
  | { kind: 'permission'; request: NonNullable<SessionChatState['permission']> }
  | { kind: 'question'; request: NonNullable<SessionChatState['question']> };

export type ChatPanel =
  | { kind: 'incoming'; context: IncomingContext; target: DraftDestination; route: ThreadRoute }
  | { kind: 'reference'; item: StagedReference }
  | { kind: 'settings'; modes?: boolean }
  | { kind: 'presets' | 'queue' | 'history' | 'agents' }
  | { kind: 'context'; tab?: 'commands' | 'mentions' | 'files'; start: number; end: number; draft: string }
  | { kind: 'decision'; decision: ChatDecision; target: ChatSelection; provider: string }
  | { kind: 'stop'; prompt?: string; target: ChatSelection }
  | { kind: 'turn' | 'work' | 'content' | 'changes' | 'fork'; id: string }
  | { kind: 'edit'; turn: ChatExchange }
  | { kind: 'media'; target: ChatSelection; asset: Exclude<MarkdownAsset, { kind: 'page' }>; path: string; caption: string }
  | { kind: 'native'; agentId: string };

export function permissionName(value: string | null | undefined, provider: string): string {
  switch (value) {
    case 'default': return 'Ask first';
    case 'acceptEdits': case 'accept-edits': return 'Auto-edit';
    case 'bypassPermissions': return provider === 'antigravity' ? 'Full access' : 'Full auto';
    case 'plan': return 'Plan';
    case 'dontAsk': return 'Deny requests';
    case 'auto': return 'Auto';
    default: return value || 'Default';
  }
}

export function fileRoute(taskId: number, value: string): PhoneRoute | null {
  const match = /^(.*?)(?:(?:#L|:)([1-9]\d{0,7})(?:(?:C|:)([1-9]\d{0,7}))?)?$/.exec(value);
  if (!match) return null;
  const path = match[1]!.replace(/^\.\//, '');
  if (!isTaskReviewPath(path)) return null;
  return { screen: 'files', taskId, path, line: match[2] ? Number(match[2]) : undefined,
    column: match[3] ? Number(match[3]) : undefined };
}

/** A single mounted thread. No selection is inferred from a reply or from the last open task. */
@Injectable()
export class ChatSession {
  readonly hub = inject(PhoneWorkspace);
  readonly chat = inject(SessionChatStore);
  readonly client = inject(SessionChatClient);
  readonly drafts = inject(SessionChatDrafts);
  private readonly forms = inject(ChatForms);
  readonly uploads = inject(SessionChatAttachments);
  readonly handoff = inject(DraftHandoff);
  readonly browserImages = computed(() => this.uploads.files().filter(item => this.handoff.images.has(item.file)));
  readonly media = inject(SessionChatMedia);
  private readonly visibility = inject(WindowVisibilityService);
  private readonly document = inject(DOCUMENT);
  private readonly destroy = inject(DestroyRef);
  private readonly path = this.hub.nav.key();
  private readonly agents = new SessionAgentTurnProjection();
  readonly panel = signal<ChatPanel | null>(null);
  readonly feedback = signal('');
  readonly copied = signal<string | null>(null);
  private copyVersion = 0;
  private noticeTimer?: ReturnType<typeof setTimeout>;
  private origin?: HTMLElement;
  private returnFocus = false;
  private caret?: number;

  readonly target = computed(() => {
    const row = this.hub.selection();
    return row && this.hub.nav.key() === this.path && this.chat.ownsSelection(row) ? row : null;
  });
  readonly writing = computed(() => {
    const target = this.target();
    return target ? this.forms.for(this.drafts.entry(target)) : null;
  });
  readonly reference = computed(() => this.writing()?.reference());
  readonly message = computed(() => withReference(this.chat.draft(), this.reference()?.text));
  readonly connected = computed(() => {
    const row = this.target();
    return row && row.scopeId === this.hub.scope() && !this.chat.offline() && !this.visibility.hidden() ? row : null;
  });
  readonly writable = computed(() => !!this.connected() && !!this.chat.state() && !this.chat.readOnly() &&
    !this.chat.confirmingLiveState() && !this.chat.loading() && !this.chat.historyLoading() &&
    !this.chat.busy() && !this.chat.delivery() && !this.chat.streamError());
  readonly blocked = computed(() => !this.hub.leads.known() || !!this.hub.leads.reserved());
  readonly agent = computed(() => {
    const state = this.chat.state();
    return state?.providers.find(item => item.id === state.provider)?.label || state?.provider ||
      this.hub.store.selectedSession()?.provider || 'Agent';
  });
  readonly turns = computed(() => this.agents.project(this.chat.exchanges(), this.chat.state(), this.target()?.taskId));
  readonly decision = computed<ChatDecision | null>(() => {
    const state = this.chat.state();
    if (state?.permission) return { kind: 'permission', request: state.permission };
    if (state?.question) return { kind: 'question', request: state.question };
    return null;
  });
  readonly waiting = computed(() => this.chat.queue().length + this.chat.undelivered().length + this.chat.retained().length +
    (this.writing()?.queue() && !this.chat.queue().length ? 1 : 0));
  readonly children = computed(() => this.chat.state()?.work.sessions ?? []);
  readonly pendingChild = computed(() => this.children().find(child => child.status === 'waiting'));
  readonly activePrompt = computed(() => {
    const state = this.chat.state();
    return state?.activePromptId ?? state?.dispatchingPrompts?.at(-1)?.id ??
      (!this.chat.historical() && !state?.awaitingPrompt ? this.chat.exchanges().at(-1)?.id : undefined);
  });
  readonly queue = computed(() => this.chat.running() || !!this.chat.state()?.queueHeld || !!this.chat.queue().length);

  constructor() {
    effect(() => {
      const current = this.target();
      untracked(() => this.uploads.open(current));
    });
    effect(() => {
      const selection = this.connected(), items = this.chat.presentedMediaItems();
      untracked(() => this.media.update(selection, items));
    });
    this.destroy.onDestroy(() => {
      clearTimeout(this.noticeTimer);
      this.origin = undefined;
    });
  }

  matches(target: ChatSelection): boolean {
    const active = this.connected();
    return !this.destroy.destroyed && !!active && active.scopeId === target.scopeId &&
      active.taskId === target.taskId && active.sessionId === target.sessionId;
  }

  canReference(target: DraftDestination): boolean {
    const row = this.hub.store.selectedSession();
    return !this.document.hidden && !this.hub.error() && this.matches(target) && sameWorkspace(this.hub, target) &&
      row?.taskId === target.taskId && row.id === target.sessionId && row.status !== 'archived' && !row.archivedAt &&
      this.writable() && !this.blocked() && !this.chat.draftRestoring() && !this.chat.draftError() &&
      !this.chat.historical() && !this.chat.waitingPending() && !this.hub.connection.device?.issue();
  }

  open(panel: ChatPanel): void {
    if (!this.target() || this.destroy.destroyed) return;
    if (!this.panel()) {
      const element = this.document.activeElement;
      this.origin = element instanceof HTMLElement ? element : undefined;
    }
    this.returnFocus = false;
    this.feedback.set('');
    this.panel.set(panel);
  }

  close(toComposer = false): void {
    this.returnFocus = toComposer;
    this.panel.set(null);
  }

  insert(context: Extract<ChatPanel, { kind: 'context' }>, text: string, start = context.start, end = context.end): boolean {
    if (this.panel() !== context || !this.writable() || this.chat.draft() !== context.draft) {
      this.notify('The draft changed. Reopen Add context.');
      return false;
    }
    const next = context.draft.slice(0, start) + text + context.draft.slice(end);
    if (next.length > 64_000) { this.notify('Shorten the message first.'); return false; }
    this.chat.setDraft(next);
    this.caret = start + text.length;
    this.close(true);
    return true;
  }

  restoreFocus(composer?: HTMLTextAreaElement): void {
    const field = !this.returnFocus && this.origin?.isConnected && !this.origin.matches(':disabled') ? this.origin : composer;
    this.origin = undefined;
    this.returnFocus = false;
    if (!this.destroy.destroyed && this.target()) {
      field?.focus({ preventScroll: true });
      if (this.caret !== undefined && composer) composer.setSelectionRange(this.caret, this.caret);
    }
    this.caret = undefined;
  }

  reviewStop(): void {
    const target = this.connected();
    if (target && this.chat.state()?.canInterrupt && this.writable()) {
      this.open({ kind: 'stop', prompt: this.activePrompt(), target });
    }
  }

  review(): void {
    const decision = this.decision(), target = this.connected(), provider = this.chat.state()?.provider;
    if (decision && target && provider) this.open({ kind: 'decision', decision, target, provider });
  }

  /** Pair an Angular resource's lifetime with the portable client's request group. */
  async read<T>(target: ChatSelection, signal: AbortSignal,
    load: (input: ChatSelection & { requestId: string }) => Promise<BackendResult<T>>): Promise<BackendResult<T>> {
    const stale = { ok: false, error: { code: 'stale-scope', message: 'Reopen this conversation.' } } as const;
    if (signal.aborted || !this.matches(target)) return stale;
    const requestId = crypto.randomUUID();
    const cancel = () => this.client.cancel(target.scopeId, requestId);
    signal.addEventListener('abort', cancel, { once: true });
    try {
      const result = await load({ ...target, requestId });
      return !signal.aborted && this.matches(target) ? result : stale;
    } finally { signal.removeEventListener('abort', cancel); }
  }

  async perform(action: Exclude<SessionChatAction, { type: 'send' | 'edit-prompt' }>): Promise<boolean> {
    const target = this.connected();
    if (!target || !this.writable() || this.destroy.destroyed) return false;
    const ok = await this.chat.perform(action);
    if (!this.matches(target)) return false;
    if (!ok && !this.chat.error()) this.notify('Check the conversation. The action was not confirmed.');
    return ok;
  }

  notify(message: string): void {
    if (this.destroy.destroyed) return;
    clearTimeout(this.noticeTimer);
    this.feedback.set(message);
    this.noticeTimer = setTimeout(() => {
      this.feedback.set('');
      this.copied.set(null);
    }, 3500);
  }

  async copy(text: string, label = 'Code'): Promise<void> {
    const target = this.target();
    if (!target || this.destroy.destroyed || !text) return;
    const version = ++this.copyVersion;
    const current = () => !this.destroy.destroyed && this.target() === target && version === this.copyVersion;
    try {
      await this.document.defaultView!.navigator.clipboard.writeText(text);
      if (!current()) return;
      this.copied.set(label === 'Code' ? text : null);
      this.notify(label === 'Link' ? 'Link copied. Open it in your browser.' : label + ' copied.');
    } catch {
      if (current()) this.notify('Clipboard unavailable. Select the text to copy it.');
    }
  }

  file(value: string): void {
    const target = this.target();
    if (target) this.go(fileRoute(target.taskId, value));
  }

  taskChanges(): void {
    const target = this.target();
    if (target) this.go({ screen: 'changes', taskId: target.taskId });
  }

  recordedFile(path: string, line?: number): void {
    const target = this.target();
    // A real filename can end in ":12" or "#L3". Never parse it as Markdown.
    if (target) this.go({ screen: 'files', taskId: target.taskId, path, line });
  }

  link(value: string): void {
    const target = this.target();
    if (!target) return;
    const taskId = target.taskId, document = parseTaskArtefactLink(value);
    const app = taskAppLinkId(value), run = taskTerminalLinkId(value);
    // Artefact links carry an explicit task and version. App and terminal IDs
    // are intentionally relative to the source conversation’s own task.
    if (document) this.go({ screen: 'artefacts', ...document });
    else if (run) this.go({ screen: 'terminal', taskId, runId: run });
    else if (app) this.go({ screen: 'apps', taskId, runId: app });
    else if (safeMarkdownTarget(value) === 'web') void this.copy(value, 'Link');
    else this.notify('This link is unavailable on the phone.');
  }

  private go(route: PhoneRoute | null): void {
    if (!route || !parseRoute(routePath(route))) {
      this.notify('This link doesn’t point to a file or tool in the workspace.');
      return;
    }
    this.hub.nav.open(route);
  }

  thread(ref: SessionAgentReference): void {
    const target = this.target(), origin = this.hub.nav.route();
    if (!target || origin.screen !== 'thread') return;
    const taskId = ref.taskId ?? target.taskId;
    if (taskId === target.taskId && ref.sessionId === target.sessionId) { this.close(); return; }
    this.hub.nav.thread({ taskId, sessionId: ref.sessionId }, origin.desk ? 'desk' : 'threads');
  }

  inspect(ref: AgentWorkTarget): void {
    if (ref.kind === 'session') this.thread(ref.session);
    else if (this.chat.state()?.nativeAgentInspection) this.open({ kind: 'native', agentId: ref.agentId });
  }
}
