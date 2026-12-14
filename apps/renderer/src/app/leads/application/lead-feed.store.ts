import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import type { LeadMessage, LeadMessagePage, LeadMessageView, LeadSendMessageInput } from '@elevenex/shared';
import { ELEVENEX_BRIDGE } from '../../backend/backend-client.service';
import { WorkspaceStore } from '../../workspace/workspace.store';
import { callLead, outcomeUnknown } from './leads-client';
import { LeadsStore, type LeadDestination } from './leads.store';

export interface FeedTarget {
  readonly leadId: number;
  readonly view: LeadMessageView;
  readonly rootId?: number;
}

export interface LocalMessage {
  readonly input: LeadSendMessageInput;
  readonly resendOf?: number;
  readonly status: 'Sending' | 'Failed' | 'Unconfirmed';
  readonly error?: string;
}

function address(target: FeedTarget): string {
  return [target.leadId, target.view === 'side' ? 'side' : 'main', target.rootId ?? 'new'].join('/');
}

function matches(target: FeedTarget, message: LeadMessage): boolean {
  return message.leadId === target.leadId && message.side === (target.view === 'side') &&
    message.rootId === (target.rootId ?? null);
}

/** Ordinary history jumps carry just the message ID. A reply link additionally
 * has to point back to the exact post the person selected, in the same lane. */
function linkedMessage(message: LeadMessage, destination?: LeadDestination): boolean {
  if (destination?.sourceMessageId !== undefined)
    return message.author === 'lead' && !message.side && message.response?.sourceMessageId === destination.sourceMessageId;
  if (destination?.resultMessageId !== undefined)
    return message.author === 'user' && !message.side && message.response?.resultMessageId === destination.resultMessageId;
  return true;
}

function pendingDelivery(message: LeadMessage): boolean {
  return message.author === 'user' && !message.side && !!message.delivery &&
    message.delivery !== 'completed' && message.delivery !== 'failed';
}

/** CSS pixels relative to the pane, never the outer window or document. */
export interface FeedPosition {
  anchor?: { readonly id: number; readonly offset: number; readonly before?: number; readonly count: number; readonly live?: boolean };
  selection?: { readonly start: number; readonly end: number; readonly scroll: number };
  focus?: 'editor' | 'viewport' | 'reply' | 'message';
  focusId?: number;
}

interface FeedVisit {
  readonly list: FeedTarget;
  readonly listPosition: FeedPosition;
  readonly thread?: FeedTarget;
  readonly threadPosition?: FeedPosition;
}

/** A window belongs to a single mounted list. Changing lanes invalidates outstanding reads. */
export class FeedWindow {
  readonly page = signal<LeadMessagePage | null>(null);
  readonly pageScope = signal<string | null>(null);
  readonly error = signal('');
  readonly loading = signal(false);
  readonly checking = signal<number | null>(null);
  readonly older = signal(false);
  readonly historical = signal(false);
  readonly liveIds = signal<ReadonlySet<number>>(new Set());
  refreshPending = false;
  latestPending = false;
  seen = 0;
  marking = false;
  constructor(readonly target: FeedTarget, readonly position: FeedPosition = {}, public jump?: number,
    readonly destination?: LeadDestination) {}
}

const pageSize = 32;
const windowLimit = 100;
const maxOutbox = 32;

/** The machine owns unsent writing even when another task replaces the Lead view.
 * Durable messages live on the engine. A transport lease is never a draft key. */
@Injectable()
export class LeadFeedStore {
  private readonly bridge = inject(ELEVENEX_BRIDGE);
  private readonly workspace = inject(WorkspaceStore);
  private readonly leads = inject(LeadsStore);
  readonly available = !!(this.bridge.leadMessages && this.bridge.leadSendMessage && this.bridge.leadMarkRead);
  readonly list = signal<FeedWindow | null>(null);
  readonly thread = signal<FeedWindow | null>(null);
  readonly summary = signal<LeadMessagePage | null>(null);
  private readonly drafts = signal<ReadonlyMap<string, string>>(new Map());
  private readonly outbox = signal<readonly LocalMessage[]>([]);
  readonly issues = computed(() => this.outbox().filter(item =>
    item.input.leadId === this.leads.selectedLead()?.id && item.status !== 'Sending'));
  readonly full = computed(() => this.outbox().length >= maxOutbox);
  readonly active = signal(false);
  private epoch = this.workspace.navigationEpoch();
  private issued = 0;
  private applied = 0;
  private readonly visits = new Map<number, FeedVisit>();
  private destinations = new WeakMap<LeadDestination, FeedVisit>();
  private destination?: LeadDestination;

  constructor() {
    effect(() => {
      const epoch = this.workspace.navigationEpoch();
      if (epoch === this.epoch) return;
      this.epoch = epoch;
      this.drafts.set(new Map());
      this.outbox.set([]);
      this.detach();
      this.visits.clear();
      this.destinations = new WeakMap();
    });
    for (const pane of [this.list, this.thread]) effect(() => {
      if (!this.active() || !this.leads.scopeId()) return;
      this.workspace.leadsRevision();
      const current = pane();
      if (current) untracked(() => void this.load(current));
    });
  }

  /** A navigation request is consumed once. Going Back restores where the person
   * moved after the jump, rather than replaying the original navigation. */
  enter(leadId: number, destination?: LeadDestination): void {
    if (this.list()?.target.leadId === leadId && this.destination === destination) return;
    this.remember();
    this.destination = destination;
    const visit = destination ? this.destinations.get(destination) : this.visits.get(leadId);
    const rootId = destination?.rootId;
    const list: FeedTarget = visit?.list ?? { leadId, view: !rootId && destination?.messageId ? 'main' : destination?.view ?? 'main' };
    const thread = visit?.thread ?? (!visit && rootId ? { leadId, view: 'main' as const, rootId } : undefined);
    const jump = visit ? undefined : destination?.messageId;
    if (leadId !== this.list()?.target.leadId) this.summary.set(null);
    this.list.set(new FeedWindow(list, { ...visit?.listPosition }, !thread ? jump : undefined, destination));
    this.thread.set(thread ? new FeedWindow(thread, { ...visit?.threadPosition }, jump, destination) : null);
  }

  private remember(): void {
    const list = this.list(), thread = this.thread();
    if (!list) return;
    const visit: FeedVisit = {
      list: list.target, listPosition: { ...list.position },
      thread: thread?.target, threadPosition: { ...thread?.position },
    };
    if (this.destination) {
      this.destinations.set(this.destination, visit);
      // A linked result can belong to the same Lead as the draft left behind.
      if (this.visits.has(list.target.leadId)) return;
    }
    this.visits.delete(list.target.leadId);
    this.visits.set(list.target.leadId, visit);
    if (this.visits.size > 64) this.visits.delete(this.visits.keys().next().value!);
  }

  focus(window: FeedWindow, focus: FeedPosition['focus'], id?: number): void {
    if (!this.current(window)) return;
    const other = window === this.list() ? this.thread() : this.list();
    if (other) other.position.focus = undefined;
    window.position.focus = focus;
    window.position.focusId = id;
  }

  open(target: FeedTarget): void {
    if (target.rootId !== undefined) {
      this.thread.set(new FeedWindow(target));
    } else {
      this.thread.set(null);
      if (target.leadId !== this.list()?.target.leadId) this.summary.set(null);
      this.list.set(new FeedWindow(target));
    }
  }

  detach(): void {
    this.remember();
    this.destination = undefined;
    this.active.set(false);
    this.list.set(null);
    this.thread.set(null);
    this.summary.set(null);
  }

  private current(window: FeedWindow): boolean {
    return window === this.list() || window === this.thread();
  }

  async load(window: FeedWindow, older = false, latest = false): Promise<void> {
    const scope = this.leads.scopeId(), target = window.target, previous = window.page();
    if (!scope || !this.active() || !this.current(window) || (older && !previous?.nextBefore)) return;
    if (window.loading()) {
      if (!older) window.refreshPending = true;
      if (latest) window.latestPending = true;
      return;
    }
    if (latest) {
      window.jump = undefined;
      window.position.anchor = undefined;
    }
    const anchor = !previous && !latest ? window.position.anchor : undefined;
    // Keep a pending receipt live in a restored history window. Refresh up to
    // the same tail instead of losing the post or jumping to today's messages.
    const pinned = !older && !latest && window.historical() && target.view === 'main' && previous &&
      (previous.messages.some(pendingDelivery) || (previous.root && pendingDelivery(previous.root)));
    const tail = pinned ? previous.messages.at(-1)?.id : undefined;
    const jump = !previous && !latest ? window.jump : undefined;
    if (jump !== undefined && (!Number.isSafeInteger(jump) || jump < 1 || jump >= Number.MAX_SAFE_INTEGER)) {
      window.error.set('This message is unavailable.');
      return;
    }
    // Posts and replies use an exclusive ID cursor. A saved tail also brings
    // back the messages *below* an old reading position so it can line up.
    let before = older ? previous?.nextBefore : anchor?.live ? undefined : anchor?.before;
    if (tail && tail < Number.MAX_SAFE_INTEGER) before = tail + 1;
    window.loading.set(true);
    window.older.set(older);
    window.error.set('');
    const order = ++this.issued;
    const read = (cursor?: number) => callLead(this.bridge, 'leadMessages', scope, {
      leadId: target.leadId, view: target.view, ...(target.rootId ? { rootId: target.rootId } : {}),
      ...(cursor ? { before: cursor } : {}), limit: older ? pageSize : Math.max(pageSize, previous?.messages.length ?? anchor?.count ?? 0),
    });
    // Returning from Activity must not freeze a live request just because its
    // status controls were above the bottom edge. Keep its saved offset and
    // fall back to history only when newer posts displaced the anchor.
    let result = await read(before);
    const seek = jump ?? (anchor?.live ? anchor.id : undefined);
    const fallback = jump === undefined ? anchor?.before : jump + 1;
    if (seek !== undefined && fallback && result.ok && !result.value.messages.some(message => message.id === seek) &&
        this.current(window) && this.active() && this.leads.scopeId() === scope) {
      before = fallback;
      result = await read(before);
    }
    window.loading.set(false);
    window.older.set(false);
    if (!this.current(window)) return;
    if (this.active() && this.leads.scopeId() === scope) {
      if (!result.ok) window.error.set(result.error.message);
      else {
        const page = result.value;
        const validRoot = target.rootId === undefined ? !page.root :
          page.root?.id === target.rootId && matches({ leadId: target.leadId, view: target.view }, page.root);
        if (!validRoot || !page.messages.every(message => matches(target, message))) {
          window.error.set('These messages belong to another conversation.');
        } else if (jump !== undefined && !page.messages.some(message => message.id === jump && linkedMessage(message, window.destination))) {
          window.error.set('This message is unavailable.');
        } else {
          const known = new Set(previous?.messages.map(item => item.id));
          const messages = older && previous ? [...page.messages.filter(item => !known.has(item.id)), ...previous.messages] : page.messages;
          // Paging beyond the bounded window pauses follow until the reader returns to Latest.
          const historical = window.historical() && !latest;
          const position = window.position.anchor;
          // A refresh may have pushed the reader's row outside the live page.
          if (!older && !latest && previous && position && !messages.some(item => item.id === position.id)) {
            window.historical.set(true);
          } else if (older || !historical || pinned) {
            const last = previous?.messages.at(-1)?.id;
            window.liveIds.set(new Set(last && !older && !latest ? messages.filter(item => item.id > last).map(item => item.id) : []));
            window.pageScope.set(scope);
            window.page.set({ ...page, messages: messages.slice(0, windowLimit) });
            window.historical.set(historical || messages.length > windowLimit || (!!before && !older));
          }
          if (order > this.applied) { this.applied = order; this.summary.set(page); }
          this.reconcile(page.messages);
        }
      }
    }
    this.resumeRefresh(window);
  }

  /**
   * Check one durable public receipt, including in an anchored history page.
   * A normal refresh may only see the newest posts. Never substitute a nearby
   * row, replace the reading window, mark messages read or dispatch a prompt.
   */
  async checkDelivery(window: FeedWindow, message: LeadMessage): Promise<'unchanged' | 'changed' | 'unavailable' | null> {
    const scope = this.leads.scopeId(), { leadId, rootId, id } = message;
    const page = window.page();
    const current = () => this.active() && this.current(window) && this.leads.scopeId() === scope &&
      this.leads.selectedLead()?.id === leadId && window.target.leadId === leadId;
    if (!scope || !page || window.pageScope() !== scope || !current() || window.loading() || message.side || message.author !== 'user' ||
        window.target.view === 'side' || !Number.isSafeInteger(id + 1) ||
        !pendingDelivery(message)) return null;
    const isRoot = page.root === message && window.target.rootId === id && rootId === null;
    if (!isRoot && (!page.messages.includes(message) || !matches(window.target, message))) return null;
    window.loading.set(true);
    window.checking.set(id);
    try {
      const result = await callLead(this.bridge, 'leadMessages', scope, {
        leadId, view: 'main', ...(rootId !== null ? { rootId } : {}), before: id + 1, limit: 1, checkMessageId: id,
      });
      if (!current()) return null;
      if (!result.ok) return 'unavailable';
      const { messages, root } = result.value;
      const receipt = messages[0];
      if (messages.length !== 1 || !receipt || !receipt.delivery || receipt.id !== id || receipt.leadId !== leadId ||
          receipt.side || receipt.author !== 'user' || receipt.rootId !== rootId ||
          (message.requestId && message.requestId !== receipt.requestId) ||
          (rootId === null ? !!root : !root || root.id !== rootId || root.side || root.leadId !== leadId || root.rootId !== null))
        return 'unavailable';
      const currentPage = window.page();
      if (!currentPage || !(isRoot ? currentPage.root === message : currentPage.messages.includes(message))) return null;
      const checked = { ...message, delivery: receipt.delivery, error: receipt.error, progress: receipt.progress, response: receipt.response };
      window.page.set(isRoot ? { ...currentPage, root: checked } : {
        ...currentPage, messages: currentPage.messages.map(item => item === message ? checked : item),
      });
      if (receipt.delivery === 'completed' && !window.historical()) window.refreshPending = true;
      return message.delivery === checked.delivery && message.progress?.reason === checked.progress?.reason &&
        message.progress?.phase === checked.progress?.phase &&
        message.progress?.milestone === checked.progress?.milestone && message.progress?.updatedAt === checked.progress?.updatedAt
        ? 'unchanged' : 'changed';
    } finally {
      window.checking.set(null);
      window.loading.set(false);
      this.resumeRefresh(window);
    }
  }

  private resumeRefresh(window: FeedWindow): void {
    if (window.refreshPending) {
      const returnToLatest = window.latestPending;
      window.refreshPending = false;
      window.latestPending = false;
      void this.load(window, false, returnToLatest);
    }
  }

  /** A later follow-up can change the thread preview. Only use the published
   * result ID, then verify its source on the destination page before display. */
  openResult(window: FeedWindow, source: LeadMessage): void {
    const scope = this.leads.scopeId(), page = window.page(), link = source.response;
    if (!scope || scope !== window.pageScope() || !this.active() || !this.current(window) || !page ||
        window.target.view === 'side' || source.side || source.author !== 'user' ||
        source.leadId !== this.leads.selectedLead()?.id || source.leadId !== window.target.leadId ||
        source.delivery !== 'completed' || link?.sourceMessageId !== source.id || !link.resultMessageId) return;
    const root = page.root === source && source.rootId === null && window.target.rootId === source.id;
    if (!root && (!page.messages.includes(source) || !matches(window.target, source))) return;
    this.leads.open('lead', { leadId: source.leadId, destination: {
      rootId: source.rootId ?? undefined, messageId: link.resultMessageId, sourceMessageId: source.id,
    } });
  }

  draft(target: FeedTarget): string { return this.drafts().get(address(target)) ?? ''; }
  edit(target: FeedTarget, text: string): void {
    const next = new Map(this.drafts()), key = address(target);
    if (text) next.set(key, text); else next.delete(key);
    this.drafts.set(next);
  }
  pending(target: FeedTarget): readonly LocalMessage[] {
    return this.outbox().filter(({ input }) => input.leadId === target.leadId &&
      input.rootId === target.rootId && !!input.side === (target.view === 'side'));
  }
  replyStatus(message: LeadMessage): string {
    const target: FeedTarget = { leadId: message.leadId, rootId: message.id, view: message.side ? 'side' : 'main' };
    return this.pending(target)[0]?.status ?? (this.draft(target) ? 'Draft' : '');
  }
  private reconcile(messages: readonly LeadMessage[]): void {
    const remaining = this.outbox().filter(({ input }) => !messages.some(message =>
      message.author === 'user' && message.requestId === input.requestId && message.leadId === input.leadId &&
      message.rootId === (input.rootId ?? null) && message.side === !!input.side));
    if (remaining.length !== this.outbox().length) this.outbox.set(remaining);
  }

  canSend(window: FeedWindow): boolean {
    return this.current(window) && this.active() && !!this.leads.scopeId() &&
      (!!window.page() || (window.jump === undefined && !window.error())) &&
      this.leads.selectedLead()?.id === window.target.leadId && this.leads.selectedLead()?.state !== 'closed' &&
      (window.target.rootId !== undefined || window.target.view !== 'threads') &&
      (window.target.view !== 'side' || this.summary()?.sideAvailable === true);
  }

  send(window: FeedWindow, text: string, onSideQuestion?: (message: LeadMessage) => void): boolean {
    if (!this.canSend(window) || this.full() || !text.trim() || text.length > 16000) return false;
    const { leadId, rootId, view } = window.target;
    const input = { leadId, requestId: crypto.randomUUID(), text: text.trim(),
      ...(rootId ? { rootId } : {}), ...(view === 'side' ? { side: true } : {}) };
    this.edit(window.target, '');
    void this.dispatch(input, message => {
      if (view === 'side' && !rootId && window === this.list() && !this.thread() && this.active() &&
          !this.draft(window.target) && this.pending(window.target).length === 0) onSideQuestion?.(message);
    });
    return true;
  }

  /** An engine failure is terminal. A deliberate resend is a new post in the same lane. */
  canResend(window: FeedWindow, message: LeadMessage): boolean {
    return message.author === 'user' && !message.response && message.delivery === 'failed' && message.text.length <= 16000 &&
      this.canSend(window) && !this.full() && matches(window.target, message) &&
      !!window.page()?.messages.includes(message) && !this.pending(window.target).some(item => item.resendOf === message.id);
  }

  resend(window: FeedWindow, message: LeadMessage): void {
    if (!this.canResend(window, message)) return;
    void this.dispatch({ leadId: message.leadId, requestId: crypto.randomUUID(), text: message.text,
      ...(message.rootId ? { rootId: message.rootId } : {}), ...(message.side ? { side: true } : {}) },
      undefined, message.id);
  }

  retry(window: FeedWindow, item: LocalMessage): void {
    if (item.status === 'Sending' || !this.canSend(window) || !this.pending(window.target).includes(item)) return;
    void this.dispatch(item.input, undefined, item.resendOf);
  }

  dismiss(item: LocalMessage): void {
    if (item.status !== 'Sending') this.outbox.update(items => items.filter(other => other !== item));
  }

  private async dispatch(input: LeadSendMessageInput, accepted?: (message: LeadMessage) => void, resendOf?: number): Promise<void> {
    const scope = this.leads.scopeId(), epoch = this.epoch;
    if (!scope) return;
    const local: LocalMessage = { input, status: 'Sending', resendOf };
    this.outbox.update(items => [...items.filter(item => item.input !== input), local]);
    const result = await callLead(this.bridge, 'leadSendMessage', scope, input);
    if (epoch !== this.workspace.navigationEpoch()) return;
    if (result.ok && scope === this.leads.scopeId() && result.value.requestId === input.requestId &&
      result.value.author === 'user' && result.value.leadId === input.leadId &&
      result.value.rootId === (input.rootId ?? null) && result.value.side === !!input.side) {
      const message = result.value;
      const window = input.rootId ? this.thread() : this.list();
      if (window && !window.historical() && matches(window.target, message)) {
        const page = window.page();
        if (page && !page.messages.some(other => other.id === message.id)) {
          window.page.set({ ...page, messages: [...page.messages, message].sort((a, b) => a.id - b.id).slice(-windowLimit) });
        }
      }
      this.outbox.update(items => items.filter(item => item !== local));
      accepted?.(message);
    } else {
      const unknown = result.ok || outcomeUnknown(result.error);
      this.outbox.update(items => items.map(item => item === local ? { input, resendOf,
        status: unknown ? 'Unconfirmed' : 'Failed',
        error: unknown ? 'Delivery could not be verified.' : result.error.message } : item));
    }
    if (this.list()?.target.leadId === input.leadId) this.refresh();
  }

  refresh(): void {
    const list = this.list(), thread = this.thread();
    if (list) void this.load(list);
    if (thread) void this.load(thread);
  }

  /** Called only by a visible, foreground pane showing the live edge. */
  async markRead(window: FeedWindow): Promise<void> {
    const scope = this.leads.scopeId(), { leadId, rootId, view } = window.target;
    const throughId = window.page()?.messages.at(-1)?.id;
    if (!scope || !throughId || !this.active() || !this.current(window) || window.marking || window.historical() ||
        window.jump !== undefined || window.position.anchor || (!rootId && view !== 'main') ||
        throughId <= window.seen || this.leads.selectedLead()?.id !== leadId || this.leads.selectedLead()?.state === 'closed') return;
    window.marking = true;
    const result = await callLead(this.bridge, 'leadMarkRead', scope, { leadId, ...(rootId ? { rootId } : {}), throughId });
    window.marking = false;
    if (!this.current(window) || this.leads.scopeId() !== scope || !result.ok) return;
    window.seen = throughId;
    if (rootId && window.page()?.root?.unreadCount) this.refresh();
  }
}
