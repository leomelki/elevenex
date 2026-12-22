import { requiresQueuedCommand, elementMarker, elementMarkersIn, serializeBrowserElements, SESSION_CHAT_RETAINED_SEND_LIMIT } from '@elevenex/shared';
import {
  DestroyRef,
  Injector,
  afterNextRender,
  effect,
  untracked,
  Injectable,
  computed,
  inject,
  signal,
} from "@angular/core";
import type {
  SessionChatAction,
  SessionChatCommandReply,
  SessionChatItem,
  SessionChatPage,
  SessionChatState,
  SessionChatTarget,
} from "@elevenex/shared";
import { BackendClientService } from '../backend/backend-client.service';
import { sameBackendData } from '../backend/same-backend-data';
import { WindowVisibilityService } from '../shell/window-visibility.service';
import { ambiguousChatDelivery, checkChatDelivery, followChatDelivery } from './session-chat-delivery';
import { SessionChatOutbox } from './session-chat-outbox';
import { CHAT_TURN_TOO_LARGE, chatTailContext, completeChatTail, promptBefore, retainChatWindow } from './session-chat-tail';
import { SessionChatLoadingPolicy, SESSION_CHAT_SLOW_OPEN_MS } from './session-chat-loading';
import { SessionChatEarlierHistory, type EarlierChatRead } from './session-chat-earlier-history';
import { restoreChatOpening, type ChatOpeningBase } from './session-chat-conditional';
import { completedTurnRecords, SessionChatTurnWork, SessionChatWorkCache, type OpenTurnWork } from './session-chat-turn-work';
import { SessionChatToolCache, SessionChatToolDetails } from './session-chat-tool-details';
import { SessionChatClient } from "../backend/session-chat-client.service";
import { SessionChatMessageBodies } from './session-chat-message-bodies';
import type { ChatExchange, ChatHistoryRequest, ComposerSubmission, MessageSendOrigin, ConversationMention, QueuedMessage, WaitingMessage } from "../conversation";
import { SessionChatDrafts, SessionDraft, type StartingSession } from "./session-chat-drafts";
import {
  ChatTranscriptProjection,
  pendingPromptStart,
  withPendingPrompt,
  type PendingChatPrompt,
} from "./session-chat-transcript";
import { queuedDelivery, reconcileQueuedDeliveries, type QueuedDelivery } from './session-chat-queue-delivery';
import { isImageViewCall } from './session-chat-tools';
import { lastTurnPromptId, startsChatTurn } from './session-chat-turn-boundary';

interface PendingSubmission extends PendingChatPrompt {
  readonly sendOrigin?: MessageSendOrigin;
  readonly queue: boolean;
  readonly knownQueueIds: ReadonlySet<string>;
  readonly deliveryId: string;
}
interface TurnArrival {
  readonly renderId: string;
  readonly revealOnArrival?: boolean;
  readonly sendOrigin?: MessageSendOrigin;
}

function sameChatRows(left: readonly SessionChatItem[], right: readonly SessionChatItem[]): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let index = left.length - 1; index >= 0; index--)
    if (left[index] !== right[index]) return false;
  return true;
}

export interface ChatSelection extends SessionChatTarget {
  readonly scopeId: string;
}
/** One mounted conversation owns its reads, incremental window and mutation epochs. */
@Injectable()
export class SessionChatStore {
  private readonly client = inject(SessionChatClient);
  private readonly earlier = new SessionChatEarlierHistory(this.client);
  private warmOnResume = true;
  private readonly hydratedItems = new WeakMap<SessionChatItem, SessionChatItem>();
  private readonly injector = inject(Injector);
  readonly tools = new SessionChatToolDetails(this.client, inject(SessionChatToolCache), () => { void this.refresh(); });
  readonly work = new SessionChatTurnWork(this.client, inject(SessionChatWorkCache), {
    prepare: (items, ids, signal, turnId) => this.tools.prepare(items, ids, signal, turnId),
    afterReveal: release => { afterNextRender(release, { injector: this.injector }); },
  });
  private readonly transcript = new ChatTranscriptProjection();
  private readonly drafts = inject(SessionChatDrafts);
  private readonly historyCache = this.drafts.history;
  private readonly bodies = new SessionChatMessageBodies(this.client, this.historyCache.bodies);
  private readonly loadingPolicy = inject(SessionChatLoadingPolicy);
  readonly progressiveLoading = this.loadingPolicy.progressive;
  private readonly backend = inject(BackendClientService);
  private readonly visibility = inject(WindowVisibilityService);
  readonly outbox = inject(SessionChatOutbox, { optional: true });
  private readonly active = signal(true);
  setActive(active: boolean): void { this.active.set(active); }
  private readonly selectedScope = signal<string | null>(null);
  readonly offline = computed(() => !!this.selectedScope() && this.backend.state().scope?.id !== this.selectedScope());
  readonly waiting = computed(() => { const target = this.selectedTarget(); return this.outbox?.items().filter(item => `${item.target.taskId}/${item.target.sessionId}` === target) ?? []; });
  readonly waitingMessages = computed<readonly WaitingMessage[]>(() => this.waiting()
    .filter(item => item.status === 'waiting' || item.status === 'sending')
    .map(item => ({
      id: item.id, text: item.label, kind: item.action.type === 'send' ? 'message' : 'action',
      state: item.status === 'sending' ? 'sending' : 'waiting',
      editable: item.action.type === 'send' && item.status === 'waiting', removable: item.status === 'waiting',
    })));
  readonly waitingPending = computed(() => this.waiting().some(item => item.status === 'waiting' || item.status === 'sending'));
  readonly waitingResidual = computed(() => this.waiting().filter(item =>
    item.status === 'unknown' && item.action.type === 'send' && !this.outbox?.checking().has(item.id)));
  private selection: ChatSelection | null = null;
  private readonly selectedTarget = signal<string>('');
  private entry = new SessionDraft();
  private readonly activeEntry = signal(this.entry);
  private epoch = 0;
  private readEpoch = 0;
  private cursor: string | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private slowOpenTimer: ReturnType<typeof setTimeout> | undefined;
  private request: string | undefined;
  private requestMode: 'window' | 'progressive' | undefined;
  private streamAvailable = false;
  private stream?: { readonly first: Promise<boolean>; close(): void };
  private disposed = false;
  private seenRequest: string | undefined;
  // Preserve unchanged inputs when a page or a stream update crosses IPC.
  readonly state = signal<SessionChatState | null>(null, { equal: sameBackendData });
  readonly items = signal<readonly SessionChatItem[]>([], { equal: sameChatRows });
  readonly leadingPrompt = signal<SessionChatItem | null>(null);
  private readonly trailingContext = signal<readonly SessionChatItem[]>([]);
  readonly fresh = signal<ReadonlySet<string>>(new Set(), { equal: (a, b) => a.size === b.size && [...a].every(id => b.has(id)) });
  readonly loading = signal(true);
  private readonly needsLiveState = signal(false);
  private cacheVersion?: 1;
  private checkingCache = false;
  readonly confirmingLiveState = computed(() => this.needsLiveState() && !this.offline());
  readonly turnHistoryError = signal('');
  /** A new local conversation stays on its welcome view through initial hydration. */
  readonly starting = signal(false);
  /** Keeps the ready message for startup drafts on engines without preset support. */
  readonly hadStartupDraft = signal(false);
  private startingId: string | null = null;
  /** UI lifetime survives a verified same-machine scope rebind. */
  readonly viewRevision = signal(0);
  readonly error = signal("");
  readonly promptEditError = signal<{ readonly message: string; readonly status?: number; readonly interrupted?: boolean } | null>(null);
  readonly streamError = signal('');
  readonly defaultChange =
    signal<SessionChatCommandReply["defaultChange"]>(undefined);
  readonly presetRemoval = signal<SessionChatCommandReply["presetRemoval"]>(undefined);
  readonly notice = signal("");
  readonly busy = computed(() => this.activeEntry().busy());
  private readonly requestedReasoning = signal<{
    readonly provider: string;
    readonly model: string | null;
    readonly effort: string | null;
  } | undefined>(undefined);
  readonly pendingReasoning = computed(() => {
    const requested = this.requestedReasoning(), state = this.state();
    return requested && state?.provider === requested.provider && state.model === requested.model
      ? requested.effort : undefined;
  });
  readonly readOnly = signal(false);
  readonly historical = signal(false);
  readonly before = signal<string | null>(null);
  readonly next = signal<string | null>(null);
  readonly historyLoading = signal(false);
  readonly historyError = signal("");
  readonly windowRevision = signal(0);
  private supportsFollowing = false;
  readonly draft = computed(() => this.activeEntry().text());
  readonly preferredPresetId = computed(() => this.activeEntry().preferredPresetId());
  preferPreset(id: string): void { this.entry.preferredPresetId.set(id); }
  readonly draftRestoring = computed(() => this.activeEntry().restoring());
  readonly draftError = computed(() => this.activeEntry().error());
  retryDraft(): void { this.entry.retry(); }
  readonly mentions = computed(() => this.activeEntry().mentions());
  addMention(mention: ConversationMention): void {
    if (!this.state()?.sessionMentions || mention.kind !== 'session' || this.readOnly() || this.busy()) return;
    const id = Number(mention.id);
    if (!Number.isSafeInteger(id) || id <= 0 || this.mentions().length >= 8 || this.mentions().some(item => item.id === mention.id)) return;
    this.entry.mentions.update(items => [...items, mention]);
  }
  removeMention(id: string): void {
    this.entry.mentions.update(items => items.filter(item => item.id !== id));
  }
  readonly delivery = computed(() => this.activeEntry().delivery());
  readonly sending = computed(() => this.delivery()?.checking === false);
  private readonly deliveryHint = signal('');
  readonly retained = computed(() => this.activeEntry().retained());
  /** Sends still being confirmed. Their bubble stays in the chat, so they need no notice. */
  private readonly openReceipts = signal<ReadonlySet<string>>(new Set());
  readonly visibleRetained = computed(() => this.retained().filter(item =>
    item.id === null || !this.openReceipts().has(item.id)));
  readonly rejectedRetained = computed(() => this.visibleRetained().some(item => item.rejected));
  private readonly retainedLimit = computed(() => this.retained().length >= SESSION_CHAT_RETAINED_SEND_LIMIT);
  readonly submissionBlocked = computed(() => this.confirmingLiveState() ||
    (!this.offline() && !!this.delivery()));
  readonly sendError = signal('');
  private readonly retainedChecks = new Map<string, AbortController | null>();
  private retainedScope?: ChatSelection;

  removeRetained(id: string | null, restore = false): void {
    // A send still being confirmed must not become a second copy to send.
    if (restore && id !== null && this.openReceipts().has(id)) return;
    this.entry.removeRetained(id, restore);
  }

  private readonly pending = signal<PendingSubmission | null>(null);
  private readonly pendingQueue = signal<PendingSubmission | null>(null);
  private readonly queuedDeliveries = signal<ReadonlyMap<string, QueuedDelivery>>(new Map());
  // Keep local entry identity and source through a receipt that beats first paint.
  // Pruned with the bounded transcript and cleared on selection changes.
  private readonly turnArrivals = signal<ReadonlyMap<string, TurnArrival>>(new Map());
  private readonly decoratedTurns = new WeakMap<ChatExchange, {
    readonly arrival?: TurnArrival;
    readonly pending: PendingSubmission | null;
    readonly exchange: ChatExchange;
  }>();
  private readonly queueRenderIds = signal<ReadonlyMap<string, string>>(new Map());
  readonly dispatching = computed(() => !!this.state()?.dispatchingPrompts?.length);
  readonly running = computed(
    () =>
      this.state()?.phase === "running" ||
      this.state()?.phase === "waiting" ||
      this.dispatching() ||
      (!!this.pending() && !this.pending()?.queue),
  );
  readonly promptEditDisabledReason = computed(() => {
    const state = this.state();
    if (this.readOnly()) return 'This conversation is read only.';
    if (this.offline() || this.streamError()) return 'Reconnect to edit messages.';
    if (this.loading() || this.confirmingLiveState() || !state) return 'Wait for the conversation to load.';
    if (this.busy() || this.delivery()) return 'Wait for the current action before editing.';
    if (this.running() || state.canInterrupt || state.permission || state.question || state.work?.totalRunning)
      return 'Wait for the current turn and background work to finish.';
    if (this.queue().length || this.waitingPending()) return 'Resolve queued messages before editing.';
    return '';
  });
  readonly steeringEnabled = computed(() => {
    const state = this.state();
    return state?.canSteer !== false && !requiresQueuedCommand(state?.provider, this.draft());
  });
  readonly queue = computed<readonly QueuedMessage[]>(() => {
    const state = this.state();
    const pending = this.pendingQueue(),
      queue = (state?.queue ?? []).filter(item => !this.queuedDeliveries().has(item.id)).map((item): QueuedMessage => {
        const renderId = this.queueRenderIds().get(item.id);
        return {
          ...item,
          ...(renderId ? { renderId } : {}),
          ...(state?.canSteer === false || requiresQueuedCommand(state?.provider, item.text)
            ? { steerable: false } : {}),
        };
      });
    return pending ? [...queue, { id: pending.id, text: pending.text, steerable: false, removable: false }] : queue;
  });
  readonly visibleItems = computed<readonly SessionChatItem[]>(() => {
    const leadingPrompt = this.leadingPrompt();
    const items = this.items();
    const context = this.trailingContext();
    const leading = leadingPrompt && items.length > 0 && !startsChatTurn(items[0]!) &&
      !items.some(item => item.id === leadingPrompt.id)
      ? [leadingPrompt] : [];
    if (!context.length) return leading.length ? [...leading, ...items] : items;
    const ids = new Set([...leading, ...items].map(item => item.id));
    const trailing = context.filter(item => !ids.has(item.id));
    return [...leading, ...items, ...trailing];
  });
  private readonly completedPrompts = computed(() => this.visibleItems().filter(item => item.completedTurn),
    { equal: sameChatRows });
  /** Include the mounted reply and inspected work for media and original-content resolution. */
  readonly presentedItems = computed<readonly SessionChatItem[]>(() => {
    const work = this.work.open();
    const records: SessionChatItem[] = [];
    for (const item of this.visibleItems()) {
      records.push(item);
      if (!item.completedTurn) continue;
      const entry = work.get(item.id);
      const details = entry?.revision === item.completedTurn.revision ? entry : undefined;
      for (const record of completedTurnRecords(item.completedTurn, details)) records.push(record);
    }
    return records;
  }, { equal: sameChatRows });
  readonly presentedMediaItems = computed(() => this.presentedItems().filter(item => item.media?.length || isImageViewCall(item)),
    { equal: sameChatRows });
  readonly exchanges = computed<readonly ChatExchange[]>(() => {
    const pending = this.pending();
    let items = this.visibleItems();
    let state = this.state();
    let fresh = this.fresh();
    const localDeliveryIds = new Set<string>();
    if (!this.historical() && this.queuedDeliveries().size) {
      const deliveries = [...this.queuedDeliveries().values()].reverse();
      const tail = items.length;
      const previousPrompt = promptBefore(items, tail);
      for (const delivery of deliveries) {
        items = withPendingPrompt(items, delivery, delivery.local ? tail : undefined);
        if (delivery.local) localDeliveryIds.add(delivery.id);
      }
      fresh = new Set([...fresh, ...deliveries.map(delivery => delivery.id)]);
      const dispatch = deliveries.find(delivery => !delivery.local);
      if (dispatch && state && (state.phase === 'idle' || state.phase === 'running' || state.phase === 'waiting'))
        state = { ...state, phase: state.phase === 'idle' ? 'running' : state.phase, activePromptId: dispatch.id };
      else if (state && !state.activePromptId && previousPrompt)
        state = { ...state, activePromptId: previousPrompt.id };
    }
    // A distant history window may no longer contain the send boundary.
    const showPending = pending && (!this.historical() || pendingPromptStart(items, pending) > 0);
    const openWork = this.work.open();
    let hydratedWork: Map<string, OpenTurnWork> | undefined;
    for (const [id, entry] of openWork) {
      if (!entry.items) continue;
      const hydrated = this.bodies.items(entry.items);
      if (hydrated !== entry.items) {
        hydratedWork ??= new Map(openWork);
        hydratedWork.set(id, { ...entry, items: hydrated });
      }
    }
    const hydrated = items.map(item => {
      const record = this.bodies.text(item);
      if (!item.completedTurn) return record;
      const reply = this.bodies.reply(item, item.completedTurn.reply);
      if (reply === item.completedTurn.reply) return record;
      const cached = this.hydratedItems.get(record);
      if (cached?.completedTurn?.reply === reply) return cached;
      const projected = { ...record, completedTurn: { ...item.completedTurn, reply } };
      this.hydratedItems.set(record, projected);
      return projected;
    });
    const exchanges = this.transcript.project(
      hydrated,
      state,
      fresh,
      showPending ? pending : undefined,
      hydratedWork ?? openWork,
      !this.historical() && !(this.confirmingLiveState() && this.running()),
    );
    if (!pending && !this.turnArrivals().size && !localDeliveryIds.size) return exchanges;
    return exchanges.map((exchange): ChatExchange => {
      const arrival = this.turnArrivals().get(exchange.id);
      const ownPending = exchange.id === pending?.id ? pending : null;
      if (localDeliveryIds.has(exchange.id)) return { ...exchange, revealOnArrival: true };
      if (!arrival && !ownPending) return exchange;
      const old = this.decoratedTurns.get(exchange);
      if (old && old.arrival === arrival && old.pending === ownPending) return old.exchange;
      const decorated = ownPending ? {
          ...exchange,
          isNew: true,
          revealOnArrival: true,
          sendOrigin: ownPending.sendOrigin,
          status: this.running() ? "live" : exchange.status,
        } satisfies ChatExchange : { ...exchange, ...arrival, isNew: true };
      this.decoratedTurns.set(exchange, { arrival, pending: ownPending, exchange: decorated });
      return decorated;
    });
  }, { equal: (left, right) => left.length === right.length && left.every((exchange, index) => exchange === right[index]) });
  readonly empty = computed(() => !this.exchanges().length && !this.running());

  /** Called only after the focused view has rendered its latest content. */
  async markSeen(): Promise<void> {
    const selection = this.selection, at = this.state()?.unseenCompletionAt;
    if (!selection || !at || this.disposed || this.visibility.hidden() || this.offline() || !this.active() || this.loading() || this.confirmingLiveState() || this.historical() || this.next()) return;
    const epoch = this.epoch, key = `${selection.scopeId}:${selection.sessionId}:${at}`;
    if (this.seenRequest === key) return;
    this.seenRequest = key;
    try {
      const result = await this.client.command(selection.scopeId, {
        taskId: selection.taskId, sessionId: selection.sessionId,
        action: { type: 'mark-seen', completionAt: at },
      });
      if (result.ok && !this.disposed && this.epoch === epoch && this.state()?.unseenCompletionAt === at)
        this.state.update(state => state ? { ...state, unseenCompletionAt: null } : state);
    } finally {
      if (this.seenRequest === key) this.seenRequest = undefined;
    }
  }

  constructor() {
    effect(onCleanup => {
      const entry = this.activeEntry(), pending = entry.delivery(), scope = this.selectedScope();
      const hinted = this.deliveryHint() === pending?.id;
      const eligible = pending && (pending.checking || hinted);
      if (!eligible || !scope || !this.active() || !this.selection) return;
      if (this.offline()) {
        if (pending.checking) {
          this.clearOptimistic(pending.id);
          entry.retainSend(pending.id);
        }
        return;
      }
      const selection = this.selection;
      const abort = new AbortController();
      onCleanup(() => abort.abort());
      void checkChatDelivery(this.client, scope, selection, pending.id, abort.signal, [0]).then(result => {
        if (abort.signal.aborted || this.selection !== selection || this.offline() || entry.delivery()?.id !== pending.id) return;
        if (result === 'unknown' || result === 'pending') {
          if (pending.checking) {
            // Release the composer and keep the sent bubble while the longer
            // checks run. Only a final answer replaces it with a notice.
            this.setReceiptOpen(pending.id, true);
            entry.retainSend(pending.id);
          }
          return;
        }
        this.settleSend(entry, pending.id, result === 'accepted', 'The agent did not accept it.');
      });
    });
    effect(() => {
      const entry = this.activeEntry(), retained = entry.retained();
      const selection = this.selectedScope() && this.active() && !this.offline() ? this.selection : null;
      untracked(() => this.syncRetainedChecks(entry, retained, selection));
    });
    effect(() => {
      const retained = this.visibleRetained(), residual = this.waitingResidual();
      if (!retained.length && !residual.length) return;
      const prompts = this.visibleItems().filter(item => item.kind === 'user' && !item.sender);
      untracked(() => this.releaseSavedCopies(retained, residual, prompts));
    });
    effect(() => {
      if (this.progressiveLoading()) untracked(() => {
        // Another chat may have detected the slow connection while this one
        // was opening. Replace only pending initial reads, never mutations.
        if ((this.request || this.stream) && this.requestMode === 'window' && !this.state()) {
          this.stopRead();
          void this.load(true);
        }
      });
    });
    effect(() => {
      const items = this.completedPrompts();
      // A verified rebind can preserve both the visible items and online state.
      const available = !!this.selectedTarget() && !!this.selectedScope() &&
        this.active() && !this.offline() && !this.visibility.hidden();
      untracked(() => {
        this.tools.setAvailable(available);
        this.work.sync(items, available);
      });
    });
    effect(() => {
      const items = this.presentedItems();
      const available = !!this.selectedTarget() && !!this.selectedScope() &&
        this.active() && !this.offline() && !this.streamError() && !this.confirmingLiveState() && !this.visibility.hidden();
      const live = !this.historical() && this.running();
      untracked(() => this.bodies.sync(items, available, live));
    });
    let wasPaused: boolean | undefined;
    effect(() => {
      const paused = this.offline() || !this.active() || this.visibility.hidden();
      const resumed = wasPaused === true && !paused;
      wasPaused = paused;
      untracked(() => { if (paused) { this.stopRead(); this.loading.set(false); } else if (resumed && this.selection && !this.request) void this.load(false); });
    });
    inject(DestroyRef).onDestroy(() => {
      this.outbox?.setEditing(null);
      this.remember();
      this.syncRetainedChecks(this.entry, [], null);
      this.disposed = true;
      this.epoch++;
      this.stopRead();
      this.work.select(null);
      this.bodies.select(null);
      this.tools.select(null);
      this.transcript.clear();
    });
  }

  openDraft(starting: StartingSession): void {
    if (this.startingId === starting.id && this.entry === starting.draft) { this.selectedScope.set(starting.scopeId); return; }
    this.outbox?.setEditing(null);
    this.remember(); this.stopRead(); this.epoch++;
    this.requestedReasoning.set(undefined);
    this.selection = null; this.startingId = starting.id; this.starting.set(true); this.hadStartupDraft.set(false);
    this.needsLiveState.set(false);
    this.cacheVersion = undefined;
    this.checkingCache = false;
    this.work.select(null);
    this.bodies.select(null);
    this.tools.select(null);
    this.transcript.clear();
    this.selectedTarget.set(''); this.selectedScope.set(starting.scopeId);
    this.entry = starting.draft; this.activeEntry.set(this.entry);
    this.state.set(null); this.items.set([]); this.leadingPrompt.set(null); this.trailingContext.set([]); this.before.set(null); this.next.set(null); this.historyLoading.set(false); this.historyError.set(''); this.turnHistoryError.set(''); this.cursor = undefined;
    this.pending.set(null); this.pendingQueue.set(null); this.turnArrivals.set(new Map()); this.queueRenderIds.set(new Map());
    this.queuedDeliveries.set(new Map());
    this.fresh.set(new Set()); this.error.set(''); this.sendError.set(''); this.notice.set('');
    this.defaultChange.set(undefined); this.readOnly.set(false); this.historical.set(false); this.loading.set(false);
    this.viewRevision.update(value => value + 1);
  }

  ownsSelection(selection: ChatSelection): boolean {
    return this.selectedScope() === selection.scopeId && this.selectedTarget() === `${selection.taskId}/${selection.sessionId}`;
  }

  open(selection: ChatSelection, readOnly: boolean, streamAvailable = false): void {
    if (
      this.selection?.scopeId === selection.scopeId &&
      this.selection.sessionId === selection.sessionId &&
      this.selection.taskId === selection.taskId
    ) {
      const changed = this.readOnly() !== readOnly;
      const transportChanged = this.streamAvailable !== streamAvailable;
      this.readOnly.set(readOnly);
      this.streamAvailable = streamAvailable;
      if (changed || transportChanged) {
        this.stopRead();
        void this.load(changed);
      }
      return;
    }
    this.remember();
    const nextEntry = this.drafts.entry(selection);
    const startingHandoff = !!this.startingId && this.entry === nextEntry;
    this.startingId = null;
    if (!startingHandoff) { this.starting.set(false); this.hadStartupDraft.set(false); }
    this.outbox?.setEditing(null);
    const sameSession = this.selection?.taskId === selection.taskId && this.selection.sessionId === selection.sessionId;
    const previousEntry = this.entry, previousCursor = this.cursor, previousBefore = this.before(), historical = this.historical();
    this.stopRead();
    this.epoch++;
    this.requestedReasoning.set(undefined);
    this.selection = selection;
    this.streamAvailable = streamAvailable;
    this.selectedTarget.set(`${selection.taskId}/${selection.sessionId}`);
    this.selectedScope.set(selection.scopeId);
    this.entry = nextEntry;
    this.activeEntry.set(this.entry);
    const recovery = sameSession && previousEntry === this.entry;
    this.work.select(selection, recovery);
    this.bodies.select(selection, recovery);
    this.tools.select(selection);
    if (!recovery) this.transcript.clear();
    this.readOnly.set(readOnly);
    this.pending.set(null);
    this.pendingQueue.set(null);
    if (!recovery) this.queuedDeliveries.set(new Map());
    if (!recovery && !startingHandoff) { this.viewRevision.update(value => value + 1); this.turnArrivals.set(new Map()); this.queueRenderIds.set(new Map()); }
    const cached = this.historyCache.get(selection);
    if (!recovery) {
      this.cacheVersion = cached?.cacheVersion;
      this.checkingCache = cached?.cacheVersion === 1;
      this.needsLiveState.set(!!cached && (cached.cacheVersion === 1 || (!readOnly && (cached.state.phase === 'running' ||
        cached.state.phase === 'waiting' || !!cached.state.dispatchingPrompts?.length))));
    }
    if (!recovery) { this.items.set(cached?.items ?? []); this.leadingPrompt.set(cached?.leadingPrompt ?? null); this.trailingContext.set([]); this.state.set(cached?.state ?? null); }
    this.before.set(recovery ? previousBefore : cached?.before ?? null);
    if (!recovery) this.next.set(null);
    this.historyLoading.set(false); this.historyError.set('');
    this.turnHistoryError.set('');
    if (!recovery) this.fresh.set(new Set());
    this.error.set("");
    this.sendError.set("");
    this.notice.set("");
    this.defaultChange.set(undefined);
    this.historical.set(recovery && historical);
    // A cache validator covers durable writes and compaction while away.
    // The replay cursor belongs to the currently observed live projection.
    this.cursor = recovery ? previousCursor : undefined;
    this.loading.set(!this.state() && !this.offline());
    void this.load(!recovery && !cached);
  }
  private remember(): void {
    const state = this.state();
    // Opening always means the latest conversation. A paged reading window is
    // not a usable opening snapshot: showing it before the tail would jump.
    if (this.selection && state && !this.historical() && !this.next() && !this.turnHistoryError())
      this.historyCache.remember(this.selection, { items: this.items(), leadingPrompt: this.leadingPrompt(), state, before: this.before(), cacheVersion: this.cacheVersion });
  }
  setDraft(value: string): void {
    this.entry.setText(value);
  }
  private stopRead(): void {
    this.earlier.clear();
    this.warmOnResume = true;
    clearTimeout(this.timer);
    clearTimeout(this.slowOpenTimer);
    this.slowOpenTimer = undefined;
    this.timer = undefined;
    this.readEpoch++;
    this.stream?.close();
    this.stream = undefined;
    this.streamError.set('');
    if (this.request && this.selection)
      this.client.cancel(this.selection.scopeId, this.request);
    this.request = undefined;
    this.requestMode = undefined;
    this.historyLoading.set(false);
  }
  async refresh(): Promise<boolean> {
    this.stopRead();
    this.historyError.set('');
    return this.load(true);
  }
  async older(source: ChatHistoryRequest['source'] = 'reader'): Promise<void> {
    const before = this.before();
    if (!before || this.loading() || this.confirmingLiveState() || this.historyLoading() || this.disposed || this.visibility.hidden() || !this.active() || this.offline()) return;
    const warmed = this.earlier.take(before);
    this.stopRead();
    await this.load(false, before, "before", source === 'prefetch' && !this.historical(), warmed);
  }
  async newer(): Promise<void> {
    if (!this.next() || this.loading() || this.historyLoading()) return;
    if (!this.supportsFollowing) { await this.refresh(); return; }
    this.stopRead();
    await this.load(false, this.next()!, "following");
  }
  cancelHistory(): void {
    if (!this.historyLoading()) return;
    this.stopRead();
    if (!this.readOnly()) void this.load(false);
  }
  private async load(reset: boolean, position?: string, direction?: "before" | "following", preserveTail = false, warmed?: EarlierChatRead): Promise<boolean> {
    const selection = this.selection;
    if (!selection || this.request || this.disposed || this.visibility.hidden() || this.offline() || !this.active()) return false;
    clearTimeout(this.timer);
    this.timer = undefined;
    const streaming = this.streamAvailable && !this.readOnly() && !direction;
    if (streaming && this.stream) return this.stream.first;
    let base: ChatOpeningBase | undefined;
    if (this.checkingCache && this.cacheVersion && !direction && !this.cursor && this.loadingPolicy.requestOpeningSnapshot) {
      const preparing = ++this.readEpoch;
      base = await this.historyCache.openingBase(this.items());
      if (preparing !== this.readEpoch || this.disposed || !this.active() || this.offline() || this.visibility.hidden()) return false;
    }
    if (streaming) return this.loadStream(selection, reset, base);
    const epoch = this.epoch,
      readEpoch = ++this.readEpoch,
      requestId = warmed?.requestId ?? crypto.randomUUID();
    this.request = requestId;
    const profile = this.loadingPolicy.profile();
    this.requestMode = profile.loadingMode;
    if (reset || !this.state()) this.loading.set(true);
    if (direction) { this.historyLoading.set(true); this.historyError.set(""); }
    this.watchSlowOpen(selection, readEpoch, () => this.load(reset, position, direction, preserveTail));
    let result = await (warmed?.result ?? this.client.read(selection.scopeId, {
      taskId: selection.taskId,
      sessionId: selection.sessionId,
      requestId,
      ...profile,
      deferToolDetails: true,
      ...(base ? { known: base.known } : {}),
      ...(position && direction
        ? { [direction]: position }
        : !reset && this.cursor
          ? { after: this.cursor }
          : this.loadingPolicy.requestOpeningSnapshot ? { opening: true } : {}),
    }));
    if (this.disposed || epoch !== this.epoch || readEpoch !== this.readEpoch)
      return false;
    clearTimeout(this.slowOpenTimer);
    this.slowOpenTimer = undefined;
    if (result.ok && result.value.reuse) {
      const restored = restoreChatOpening(result.value, this.historyCache.window, base);
      result = restored ? { ok: true, value: restored }
        : { ok: false, error: { code: 'invalid-response', message: 'Could not reconcile cached conversation history.' } };
    }
    if (base && !result.ok && (result.error.code === 'invalid-response' || result.error.status === 400 || result.error.status === 414)) {
      this.stopRead();
      this.cacheVersion = undefined;
      return this.load(true);
    }
    if (!direction && result.ok && this.needsTurnStart(result.value, reset)) {
      const hydrated = await this.loadTurnStart(selection, result.value, readEpoch);
      if (!hydrated) return false;
      if (hydrated === 'rewritten') {
        this.stopRead();
        return this.load(true);
      }
      this.turnHistoryError.set(hydrated.error ?? '');
      result = { ok: true, value: hydrated.page };
    } else if (!direction && result.ok && result.value.reset && (!this.historical() || reset)) {
      this.turnHistoryError.set('');
    }
    this.request = undefined;
    this.requestMode = undefined;
    this.loading.set(false);
    this.historyLoading.set(false);
    if (result.ok) {
      this.error.set("");
      // The live watch may have advanced while this adjacent page was warming.
      // History contributes records only. Keep the latest accepted runtime state.
      const state = this.state();
      if (warmed && state && state.historyRewrite === result.value.state.historyRewrite)
        result = { ok: true, value: { ...result.value, state } };
      if (direction && (this.historyRewritten(result.value) || (warmed && state?.historyRewrite !== result.value.state.historyRewrite))) {
        // This page used an edge from the previous transcript. Resolve the
        // new tail before merging anything into the reading window.
        this.cursor = undefined;
        return this.load(true);
      }
      this.receivePage(result.value, reset, direction, preserveTail);
      // The forward page already contains live content. Resume from its own
      // snapshot so an earlier live cursor cannot replay that content.
      if (direction === 'following' && !result.value.next) this.cursor = undefined;
    } else if (direction) this.historyError.set(result.error.message);
    else if (reset || this.confirmingLiveState() || !this.state() || result.error.status === 404)
      this.error.set(
        result.error.status === 404
          ? "Chat is unavailable on this machine. Update its engine, then reconnect."
          : result.error.message,
      );
    if (this.streamAvailable && !this.readOnly()) {
      void this.load(false);
    } else if (
      !this.readOnly() &&
      (result.ok ||
        (result.error.status !== 404 && result.error.code !== "stale-scope"))
    )
      this.timer = setTimeout(
        () => {
          this.timer = undefined;
          void this.load(false);
        },
        result.ok ? 80 : 3000,
      );
    return result.ok;
  }

  private watchSlowOpen(selection: ChatSelection, readEpoch: number, retry: () => Promise<boolean>): void {
    // Time only uncached openings. The smaller view is shared within the scope.
    if (this.state() || this.progressiveLoading()) return;
    this.slowOpenTimer = setTimeout(() => {
      if (this.disposed || readEpoch !== this.readEpoch || this.visibility.hidden() || this.offline() || !this.active()) return;
      if (!this.loadingPolicy.enableProgressive(selection.scopeId)) return;
      this.stopRead();
      void retry();
    }, SESSION_CHAT_SLOW_OPEN_MS);
  }

  private loadStream(selection: ChatSelection, reset: boolean, base?: ChatOpeningBase): Promise<boolean> {
    const readEpoch = ++this.readEpoch;
    const loadingMode = this.loadingPolicy.profile().loadingMode;
    const { scopeId, taskId, sessionId } = selection;
    let firstPage = true;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let finish!: (ok: boolean) => void;
    const first = new Promise<boolean>(resolve => { finish = resolve; });
    const current = () => !this.disposed && readEpoch === this.readEpoch &&
      this.active() && !this.offline() && !this.visibility.hidden();
    const fail = (message: string) => {
      this.stopRead();
      this.loading.set(false);
      this.streamError.set(message);
    };
    const apply = (page: SessionChatPage, error?: string) => {
      if (!current()) return false;
      if (page.reset && (!this.historical() || (firstPage && reset))) this.turnHistoryError.set(error ?? '');
      this.loading.set(false);
      this.streamError.set('');
      if (firstPage && reset) this.error.set('');
      this.receivePage(page, firstPage && reset);
      firstPage = false;
      base = undefined;
      finish(true);
      return true;
    };
    if (reset || !this.state()) this.loading.set(true);
    this.requestMode = loadingMode;
    this.watchSlowOpen(selection, readEpoch, () => this.load(reset));
    const watch = this.client.watch(scopeId, {
      taskId, sessionId, loadingMode, watchId: crypto.randomUUID(),
      ...(base ? { known: base.known } : {}),
      ...(!reset && this.cursor ? { after: this.cursor } : this.loadingPolicy.requestOpeningSnapshot ? { opening: true } : {}),
    }, event => {
      if (!current()) return false;
      clearTimeout(reconnectTimer);
      if (event.type === 'closed') {
        if (base && (event.error.code === 'invalid-response' || event.error.status === 400 || event.error.status === 414)) {
          this.cacheVersion = undefined;
          void this.refresh();
          return false;
        }
        fail(event.error.message);
      } else if (event.type === 'reconnecting') {
        // Retain the transcript and avoid a warning flash for quick recoveries.
        if (firstPage) finish(false);
        reconnectTimer = setTimeout(() => {
          if (!current()) return;
          this.loading.set(false);
          this.streamError.set('Reconnecting to this conversation…');
        }, 900);
      } else {
        const state = event.page.state ?? this.state();
        if (!state) {
          fail('The conversation stream did not provide its initial state.');
          return false;
        }
        clearTimeout(this.slowOpenTimer);
        this.slowOpenTimer = undefined;
        this.requestMode = undefined;
        const page = restoreChatOpening({ ...event.page, state }, this.historyCache.window, base);
        if (!page) {
          if (base) {
            this.cacheVersion = undefined;
            void this.refresh();
          } else fail('Could not reconcile cached conversation history.');
          return false;
        }
        if (!this.needsTurnStart(page, firstPage && reset)) return apply(page);
        // Main holds later stream events until this snapshot has been applied.
        return this.loadTurnStart(selection, page, readEpoch).then(hydrated => {
          if (!current() || !hydrated) return false;
          if (hydrated === 'rewritten') {
            void this.refresh();
            return false;
          }
          return apply(hydrated.page, hydrated.error);
        });
      }
      return true;
    });
    this.stream = { first, close: () => { clearTimeout(reconnectTimer); watch.close(); finish(false); } };
    void watch.started.then(result => {
      if (current() && !result.ok) fail(result.error.message);
    });
    return first;
  }

  private needsTurnStart(page: SessionChatPage, reset: boolean): boolean {
    const rewritten = this.historyRewritten(page);
    if (!page.reset || !page.before || !page.items.length || page.leadingPrompt === null ||
        startsChatTurn(page.items[0]!) || (this.historical() && !reset && !rewritten))
      return false;
    // The latest turn is already complete in this snapshot. Earlier partial
    // turns can fill behind it without holding the first paint or stream credit.
    if (this.progressiveLoading() && page.items.some(startsChatTurn)) return false;
    // A previous full turn can already provide the prefix for this reset.
    if (!this.checkingCache && !rewritten && !this.historical()) {
      const current = this.items();
      const prompt = promptBefore(current, current.findIndex(item => item.id === page.items[0]?.id));
      if (prompt && !prompt.completedTurn && (!page.leadingPrompt || prompt.id === page.leadingPrompt.id))
        return false;
    }
    return true;
  }

  private async loadTurnStart(selection: ChatSelection, page: SessionChatPage, readEpoch: number) {
    const profile = this.loadingPolicy.profile();
    const current = () => readEpoch === this.readEpoch && this.active() && !this.offline() && !this.visibility.hidden();
    const result = await completeChatTail(page, async before => {
      if (!current()) return;
      const requestId = crypto.randomUUID();
      this.request = requestId;
      const result = await this.client.read(selection.scopeId, {
        taskId: selection.taskId, sessionId: selection.sessionId, requestId,
        ...profile, deferToolDetails: true, before,
      });
      if (readEpoch !== this.readEpoch) return;
      this.request = undefined;
      return result;
    }, this.progressiveLoading());
    return current() ? result : undefined;
  }

  private receivePage(page: SessionChatPage, reset: boolean, direction?: 'before' | 'following', preserveTail = false): void {
    const reopened = !direction && this.checkingCache;
    if (!direction) {
      if (reopened || page.cacheVersion) this.cacheVersion = page.cacheVersion;
      this.checkingCache = false;
      this.needsLiveState.set(false);
    }
    const previousFirst = this.items()[0], previousEdge = this.before();
    const settled = page.state.settledDeliveryId;
    if (settled && settled !== this.state()?.settledDeliveryId && this.selection) {
      if (this.delivery()?.id === settled) this.deliveryHint.set(settled);
      if (this.retained().some(item => item.id === settled && !item.rejected)) {
        this.retainedChecks.get(settled)?.abort();
        this.retainedChecks.delete(settled);
        this.syncRetainedChecks(this.entry, this.retained(), this.selection);
      }
      this.outbox?.receiptChanged(this.selection, settled);
    }
    if (this.starting()) this.hadStartupDraft.set(!!this.draft().trim());
    this.starting.set(false);
    this.supportsFollowing = page.next !== undefined;
    const rewritten = this.historyRewritten(page);
    if (this.historical() && !direction && !reset && !rewritten) {
      // Keep runtime state current while the user reads another window.
      this.state.set(page.state);
      this.cursor = page.cursor;
      this.reconcileDelivery(page.state);
    } else this.accept(page, direction, preserveTail, rewritten || reopened);
    const changedEdge = previousFirst !== this.items()[0] || previousEdge !== this.before();
    if ((!direction && (this.warmOnResume || rewritten || (page.reset && changedEdge))) ||
        (direction === 'before' && this.historical())) {
      this.warmOnResume = false;
      this.earlier.clear();
      this.warmEarlierHistory();
    }
  }

  private historyRewritten(page: SessionChatPage): boolean {
    return !!page.state.historyRewrite && page.state.historyRewrite !== this.state()?.historyRewrite;
  }

  private warmEarlierHistory(): void {
    const selection = this.selection, before = this.before();
    if (!selection || !before || !this.progressiveLoading() || (!this.historical() && this.turnHistoryError())) return;
    const { taskId, sessionId, scopeId } = selection;
    void this.earlier.fill(scopeId, { taskId, sessionId, ...this.loadingPolicy.profile() }, before, (edge, page) => {
      const state = this.state();
      if (!state || this.selection !== selection || this.before() !== edge ||
          this.visibility.hidden() || !this.active() || this.offline() || state.historyRewrite !== page.state.historyRewrite)
        return 'stale';
      const items = this.items();
      const mounted = new Set(items.map(item => item.id));
      if (page.items.some(item => mounted.has(item.id))) return 'stale';
      // Only a deliberate reader action can evict the other end. Otherwise
      // keep this page ready for the first scroll at the boundary.
      if (this.historical()) return 'cached';
      const combined = [...page.items, ...items];
      if (this.historyCache.window.suffixLength(combined) < combined.length) return 'cached';
      this.accept({ ...page, events: [], state }, 'before', true);
      return 'applied';
    });
  }

  private accept(page: SessionChatPage, direction?: "before" | "following", preserveTail = false, rewritten = false): void {
    const previous = this.items();
    if (!direction && !page.reset && !page.events.length) {
      const { arrivals } = this.acceptQueuedDeliveries(page.state, previous, previous, false);
      if (arrivals.size) this.turnArrivals.update(current => {
        const next = new Map(current);
        for (const [id, renderId] of arrivals) next.set(id, { renderId });
        return next;
      });
      this.state.set(page.state);
      this.cursor = page.cursor;
      this.reconcileDelivery(page.state);
      return;
    }
    const older = direction === "before";
    // Initial prefetch can fill unused space. Only reader paging can evict the live end.
    const keepsOlder = older && !preserveTail;
    const wasLoaded = !!this.state();
    const replacesTail = !direction && page.reset;
    // A reset is authoritative from its first row onward. In the live window,
    // a matching first row shows where the loaded prefix joins the new page.
    const sharedStart = replacesTail && !rewritten && !this.historical() && page.before
      ? previous.findIndex(item => item.id === page.items[0]?.id) : -1;
    const previousPrefix = sharedStart > 0 ? previous.slice(0, sharedStart) : [];
    const priorOwner = promptBefore(previous, sharedStart) ?? this.leadingPrompt();
    const joinsPrefix = previousPrefix.length > 0 && (
      (!!page.items[0] && startsChatTurn(page.items[0])) || page.leadingPrompt === undefined ||
      (page.leadingPrompt?.id ?? null) === (priorOwner?.id ?? null)
    );
    const incoming = joinsPrefix ? new Set(page.items.map(item => item.id)) : undefined;
    const retainedPrefix = incoming && !previousPrefix.some(item => startsChatTurn(item) && incoming.has(item.id))
      ? previousPrefix.filter(item => !incoming.has(item.id)).map(item =>
        item.id === page.leadingPrompt?.id && !item.completedTurn ? page.leadingPrompt : item) : [];
    const keepsPrefix = retainedPrefix.length > 0;
    const base = older ? [...page.items, ...previous]
      : direction ? [...previous, ...page.items]
      : keepsPrefix ? [...retainedPrefix, ...page.items]
      : replacesTail ? page.items : previous;
    if (replacesTail && page.state.provider === 'claude' && this.state()?.provider === 'claude')
      this.transcript.reconcileSavedBlocks(previous, base);
    const tail = previous.at(-1);
    // Streaming text usually appends to the last record. Keep the same ordered
    // window and avoid rebuilding its ID index for each chunk.
    const appendsToTail = !direction && !replacesTail && tail &&
      (tail.kind === 'assistant' || tail.kind === 'thinking') &&
      page.events.every(event => event.type === 'delta' && event.id === tail.id);
    let records: readonly SessionChatItem[];
    if (appendsToTail) {
      let text = tail.text;
      for (const event of page.events) if (event.type === 'delta') text += event.text;
      const appended = previous.slice();
      appended[appended.length - 1] = { ...tail, text };
      records = appended;
    } else {
      // Reuse equal records crossing IPC so overlapping windows and refreshed
      // history preserve their OnPush inputs.
      const known = direction || replacesTail ? new Map(previous.map(item => [item.id, item])) : undefined;
      const next = new Map<string, SessionChatItem>();
      for (const item of base) {
        const old = known?.get(item.id);
        next.set(item.id, old && sameBackendData(old, item) ? old : item);
      }
      for (const event of page.events) {
        if (event.type === 'item') {
          const old = next.get(event.item.id);
          if (!old || !sameBackendData(old, event.item)) next.set(event.item.id, event.item);
        } else if (event.type === 'delta') {
          const old = next.get(event.id);
          if (old) next.set(event.id, { ...old, text: old.text + event.text });
        }
      }
      records = [...next.values()];
    }
    const pending = this.pending();
    const receiptIndex = (submission: PendingSubmission | null, start: number) =>
      submission && !older && (!direction || !page.next || start > 0)
        ? records.findIndex((item, index) => index >= start && item.kind === "user" && !item.sender && item.text === submission.text)
        : -1;
    const start = pending ? pendingPromptStart(records, pending) : records.length;
    const deliveredIndex = receiptIndex(pending, start);
    const delivered = records[deliveredIndex];
    const queued = this.pendingQueue();
    const deliveredQueued = records[receiptIndex(queued, queued ? pendingPromptStart(records, queued) : records.length)];
    // Snapshots and history pages already have authoritative order. A late
    // incremental receipt may need to precede output shown under its pending prompt.
    const precedingPrompt = delivered ? promptBefore(records, deliveredIndex) : undefined;
    const reordered = delivered && deliveredIndex > start && !direction && !page.reset &&
      (!precedingPrompt || pending?.knownIds.has(precedingPrompt.id))
      ? [...records.slice(0, start), delivered, ...records.slice(start, deliveredIndex), ...records.slice(deliveredIndex + 1)]
      : records;
    const { records: all, arrivals: queueArrivals } = !direction
      ? this.acceptQueuedDeliveries(page.state, previous, reordered, !page.reset, delivered?.id)
      : { records: reordered, arrivals: new Map<string, string>() };
    const atTail = !keepsOlder && (!direction || preserveTail || !page.next);
    const opening = atTail && (!direction || preserveTail) && this.progressiveLoading() && !this.turnHistoryError()
      ? this.historyCache.window : undefined;
    const items = retainChatWindow(all, keepsOlder, atTail, opening);
    const evicted = all.length > items.length;
    if (keepsOlder && evicted) {
      const contextIds = new Set(all.map(item => item.id));
      this.trailingContext.set(chatTailContext([
        ...all.slice(items.length),
        ...this.trailingContext().filter(item => !contextIds.has(item.id)),
      ]));
    } else if (replacesTail) this.trailingContext.set([]);
    else if (direction === 'following') {
      if (!page.next) this.trailingContext.set([]);
      else {
        // Nothing behind the following cursor can be missing from the gap
        // anymore. Drop context that might have been removed during a rewind.
        const pageIds = new Set(page.items.map(item => item.id));
        this.trailingContext.update(context => {
          let overlap = context.length;
          while (overlap > 0 && !pageIds.has(context[overlap - 1]!.id)) overlap--;
          return overlap ? context.slice(overlap) : context;
        });
      }
    }
    const changedMembership = !appendsToTail || evicted || all !== records;
    if (delivered || queueArrivals.size || (changedMembership && this.turnArrivals().size)) {
      // Receipts can arrive with completion. Keep Angular's mounted turn key
      // through that handoff while actions/reviews keep using the durable ID.
      const arrivals = new Map(this.turnArrivals());
      if (delivered && pending) arrivals.set(delivered.id, {
        renderId: pending.id, sendOrigin: pending.sendOrigin, revealOnArrival: true,
      });
      for (const [id, renderId] of queueArrivals) arrivals.set(id, { renderId });
      const retained = new Set([...items, ...this.trailingContext()].map(item => item.id));
      for (const id of arrivals.keys())
        if (!retained.has(id)) arrivals.delete(id);
      this.turnArrivals.set(arrivals);
    }
    if (!direction && wasLoaded && (!page.reset || this.fresh().size) && changedMembership) {
      const known = new Set(previous.map((item) => item.id));
      const fresh = this.fresh();
      this.fresh.set(
        new Set(
          items
            .filter(
              (item) =>
                (!page.reset && !known.has(item.id)) ||
                fresh.has(item.id),
            )
            .map((item) => item.id),
        ),
      );
    }
    if (direction) this.fresh.update(ids => new Set([...ids].filter(id => items.some(item => item.id === id))));
    // Retain only the prompt owning the first item, even after its actual row
    // is evicted. Context never participates in pagination or delivery receipts.
    const cut = keepsOlder ? 0 : all.length - items.length;
    const startsWithPrompt = !!items[0] && startsChatTurn(items[0]);
    const evictedPrompt = startsWithPrompt ? undefined : promptBefore(all, cut);
    const prompt = startsWithPrompt ? null
      : evictedPrompt
        ?? (older || (replacesTail && !keepsPrefix) || !previous.length
          ? page.leadingPrompt : this.leadingPrompt());
    if (atTail && evictedPrompt) this.turnHistoryError.set(CHAT_TURN_TOO_LARGE);
    else if (atTail && startsWithPrompt) this.turnHistoryError.set('');
    const oldPrompt = this.leadingPrompt();
    this.leadingPrompt.set(oldPrompt && prompt && sameBackendData(oldPrompt, prompt) ? oldPrompt : prompt ?? null);
    this.items.set(items);
    this.state.set(page.state);
    if (!direction) this.cursor = page.cursor;
    if (older) {
      this.before.set(evicted && preserveTail ? items[0]?.id ?? null : page.before);
      if (evicted && keepsOlder) {
        const last = items.at(-1);
        this.next.set(last?.completedTurn?.endId ?? last?.id ?? null);
      }
    } else {
      if (replacesTail && !keepsPrefix) this.before.set(page.before);
      else if (replacesTail && this.before() && retainedPrefix[0]?.id !== previous[0]?.id)
        this.before.set(items[0]?.id ?? null);
      if (evicted) this.before.set(items[0]?.id ?? null);
      this.next.set(page.next ?? null);
    }
    this.historical.set(!!this.next());
    // A fresh saved copy can change the height of a row while retaining its ID.
    // Reconcile the viewport in that render, before the new height is painted.
    const replacedRows = replacesTail && wasLoaded &&
      (previous.length !== items.length || previous.some((item, index) => item !== items[index]));
    if (direction || evicted || replacedRows)
      this.windowRevision.update(value => value + 1);
    this.reconcileDelivery(page.state, delivered, deliveredQueued);
  }

  private acceptQueuedDeliveries(
    state: SessionChatState, previous: readonly SessionChatItem[], records: readonly SessionChatItem[], incremental: boolean,
    directReceipt?: string,
  ) {
    const deliveries = this.queuedDeliveries();
    if (!deliveries.size && !state.dispatchingPrompts?.length)
      return { records, arrivals: new Map<string, string>() };
    const claimed = new Set(this.turnArrivals().keys());
    if (directReceipt) claimed.add(directReceipt);
    const update = reconcileQueuedDeliveries(deliveries, state, previous, records, incremental, claimed);
    this.queuedDeliveries.set(update.deliveries);
    return update;
  }

  private reconcileDelivery(state: SessionChatState, delivered?: SessionChatItem, deliveredQueued?: SessionChatItem): void {
    const dispatched = (submission: PendingSubmission) => state.dispatchingPrompts?.some(
      item => !item.sender && !submission.knownQueueIds.has(item.id) && item.text === submission.text,
    );
    const pending = this.pending();
    if (
      pending &&
      (delivered || dispatched(pending) ||
        state.queue.some(
          (item) =>
            !item.sender && !pending.knownQueueIds.has(item.id) && item.text === pending.text,
        ))
    ) {
      this.deliveryHint.set(pending.deliveryId);
      this.pending.set(null);
    }
    const queued = this.pendingQueue();
    const queueReceipt = queued && state.queue.find(
      item => !item.sender && !queued.knownQueueIds.has(item.id) && item.text === queued.text,
    );
    if (queueReceipt || this.queueRenderIds().size) {
      // Keep the optimistic row mounted: an exit plus a new entry would briefly
      // add an extra row to the composer's measured height.
      const renderIds = new Map(this.queueRenderIds());
      if (queueReceipt && queued) renderIds.set(queueReceipt.id, queued.id);
      const retained = new Set(state.queue.map(item => item.id));
      for (const id of renderIds.keys())
        if (!retained.has(id)) renderIds.delete(id);
      this.queueRenderIds.set(renderIds);
    }
    if (queued && (queueReceipt || deliveredQueued || dispatched(queued))) {
      this.deliveryHint.set(queued.deliveryId);
      this.pendingQueue.set(null);
    }
  }

  async submit(submission: ComposerSubmission, writeDraft?: (text: string) => void): Promise<void> {
    if (this.loading() || this.draftRestoring()) return;
    this.sendError.set('');
    const original = this.draft();
    if (this.historical()) {
      const epoch = this.epoch;
      const latest = await this.refresh();
      if (epoch !== this.epoch) return;
      if (!latest) { this.sendError.set('The latest messages could not be loaded. Your draft is still here.'); return; }
    }
    if (
      !this.selection || (!this.state() && !this.offline()) ||
      this.busy() ||
      this.readOnly() ||
      this.submissionBlocked() || (!this.offline() && this.waitingPending()) ||
      (!submission.text.trim() && !this.entry.files().length) ||
      this.entry.files().some(file => file.status !== "ready")
    )
      return;
    if (submission.text.length > 64000) {
      this.error.set("Messages can contain up to 64,000 characters.");
      if (!original && !this.draft()) this.setDraft(submission.text);
      return;
    }
    const files = this.entry.files();
    const pins = new Set(files.flatMap(file => file.element && file.marker ? [file.marker] : []));
    const orphan = elementMarkersIn(submission.text).find(marker => !pins.has(marker));
    if (orphan) {
      this.error.set(`${elementMarker(orphan)} doesn’t match an element in this message. Remove it or point at that element again.`); return;
    }
    if (pins.size && !this.state()?.browserElements) { this.error.set('This harness cannot receive element images. Remove the references or choose a supported harness.'); return; }
    const mentions = this.mentions();
    if (mentions.length > 8) {
      this.error.set('Keep up to 8 session mentions before sending.'); return;
    }
    if (mentions.length && !this.state()?.sessionMentions) {
      this.error.set('This backend does not support session mentions. Remove the mentions before sending.'); return;
    }
    const text = [submission.text.trim(), serializeBrowserElements(files.flatMap(file => file.element && file.marker ? [{ reference: file.element, marker: file.marker, attachment: file.name, imageIndex: files.filter(image => image.kind === 'image').findIndex(image => image.id === file.id) + 1 }] : [])), ...files.map(file => `[${file.name.replace(/[[\]\r\n]/g, '_')}](<${file.path}>)`)].filter(Boolean).join('\n\n');
    if (text.length > 64000) { this.error.set('Message and attachments exceed 64,000 characters.'); return; }
    const state = this.state();
    const queue = submission.intent === "queue" || (state?.canSteer === false && state.queuePaused);
    // A full draft ledger must not require dismissing a previous message.
    // Journal only the new request in the workspace outbox, with its own ID.
    if (this.offline() || this.retainedLimit()) {
      if (this.outbox?.enqueue(this.selection, { type: 'send', text, queue: !this.offline() && queue, ...(mentions.length ? { sessionIds: mentions.map(mention => Number(mention.id)) } : {}) }, text, null)) {
        if (this.draft() === original) { this.setDraft(''); writeDraft?.(''); }
        this.entry.files.set([]); this.entry.mentions.set([]); this.error.set('');
      } else {
        if (!original && !this.draft()) this.setDraft(submission.text);
        this.sendError.set('Could not queue this message. Your draft is still here.');
      }
      return;
    }
    const deliveryId = crypto.randomUUID();
    const pending = {
      sendOrigin: submission.intent === "send" && !files.length && !mentions.length ? submission.sendOrigin : undefined,
      attachments: files,
      mentions: mentions.map(mention => ({ sessionId: Number(mention.id), title: mention.label })),
      media: files.map((file, index) => ({ id: String(index), path: file.path, caption: file.name.replace(/[[\]\r\n]/g, '_'), kind: file.kind, inline: false })),
      id: "local-" + deliveryId,
      deliveryId,
      text,
      queue,
      timestamp: new Date().toISOString(),
      knownIds: new Set(this.visibleItems().map(item => item.id)),
      knownQueueIds: new Set(this.state()?.queue.map((item) => item.id) ?? []),
    };
    const entry = this.entry, selection = this.selection;
    const pendingChannel = pending.queue ? this.pendingQueue : this.pending;
    pendingChannel.set(pending);
    this.error.set('');
    this.notice.set('');
    const { consumed, saved } = entry.beginSend(deliveryId, submission.text, original, pending.knownIds);
    if (consumed) writeDraft?.('');
    if (saved && !await saved) {
      this.settleSend(entry, deliveryId, false, 'Could not save this message before sending.');
      if (this.selection === selection) writeDraft?.(entry.text());
      return;
    }
    if (this.backend.state().scope?.id !== selection.scopeId) {
      this.settleSend(entry, deliveryId, false, 'Connection lost before the message was sent.');
      if (this.selection === selection) writeDraft?.(entry.text());
      return;
    }
    const result = await this.client.command(selection.scopeId, {
      taskId: selection.taskId,
      sessionId: selection.sessionId,
      deliveryId,
      action: {
        type: 'send', text, queue: pending.queue,
        ...(mentions.length ? { sessionIds: mentions.map(mention => Number(mention.id)) } : {}),
      },
    });
    if (entry.delivery()?.id !== deliveryId) return;
    if (!result.ok && ambiguousChatDelivery(result.error)) {
      entry.checkSend(deliveryId);
      return;
    }
    this.settleSend(entry, deliveryId, result.ok, result.ok ? '' : result.error.message);
    if (!result.ok && this.selection === selection) writeDraft?.(entry.text());
  }

  /** A saved copy protects writing that might be lost. Once the same text is in
   * the conversation, nothing is left to recover. This never affects delivery. */
  private releaseSavedCopies(
    retained: ReturnType<SessionDraft['retained']>, residual: readonly { readonly id: string; readonly label: string }[],
    prompts: readonly SessionChatItem[],
  ): void {
    const claimed = new Set<string>();
    const inConversation = (text: string, known?: ReadonlySet<string>) => {
      const row = prompts.find(item => !claimed.has(item.id) && !known?.has(item.id) && item.text === text.trim());
      if (row) claimed.add(row.id);
      return !!row;
    };
    for (const item of retained) {
      // Without the submit window, an earlier identical message cannot show
      // that a rejected one was sent again.
      if (item.rejected && !item.knownIds) continue;
      if (inConversation(item.text, item.knownIds)) this.entry.removeRetained(item.id);
    }
    for (const item of residual)
      if (inConversation(item.label)) this.outbox?.remove(item.id);
  }

  private setReceiptOpen(id: string, open: boolean): void {
    this.openReceipts.update(current => {
      if (current.has(id) === open) return current;
      const next = new Set(current);
      if (open) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  private syncRetainedChecks(
    entry: SessionDraft, retained: ReturnType<SessionDraft['retained']>, target: ChatSelection | null,
  ): void {
    if (target !== this.retainedScope) {
      for (const check of this.retainedChecks.values()) check?.abort();
      this.retainedChecks.clear();
      this.openReceipts.set(new Set());
      this.retainedScope = target ?? undefined;
    }
    if (!target) return;
    const ids = new Set(retained.filter(item => !item.rejected).flatMap(item => item.id === null ? [] : [item.id]));
    for (const [id, check] of this.retainedChecks) {
      if (ids.has(id)) continue;
      check?.abort();
      this.retainedChecks.delete(id);
      this.setReceiptOpen(id, false);
    }
    for (const id of ids) {
      if (this.retainedChecks.has(id)) continue;
      const abort = new AbortController();
      this.retainedChecks.set(id, abort);
      this.setReceiptOpen(id, true);
      // Keep the composer available during the longer receipt checks.
      void followChatDelivery(this.client, target.scopeId, target, id, abort.signal).then(result => {
        if (abort.signal.aborted || this.selection !== target || this.offline()) return;
        this.retainedChecks.set(id, null);
        if (result !== 'accepted') this.clearOptimistic(id);
        if (result !== 'unknown') entry.reconcileRetained(id, result === 'failed');
        this.setReceiptOpen(id, false);
      });
    }
  }

  private clearOptimistic(deliveryId: string): void {
    for (const channel of [this.pending, this.pendingQueue]) {
      if (channel()?.deliveryId === deliveryId) channel.set(null);
    }
  }

  private settleSend(entry: SessionDraft, deliveryId: string, accepted: boolean, error: string): void {
    if (!entry.finishSend(deliveryId, !accepted) || this.disposed || this.entry !== entry) return;
    if (!accepted) {
      this.clearOptimistic(deliveryId);
      this.sendError.set(error);
    } else if (!this.streamAvailable || (!this.stream && !this.request)) {
      this.stopRead();
      void this.load(false);
    }
  }
  editPrompt(target: ChatSelection, itemId: string, revision: string, text: string): Promise<boolean> {
    if (target.scopeId !== this.selection?.scopeId || target.taskId !== this.selection.taskId ||
        target.sessionId !== this.selection.sessionId || this.promptEditDisabledReason())
      return Promise.resolve(false);
    return this.perform({ type: 'edit-prompt', itemId, revision, text });
  }

  private reconcileAction(): void {
    // When hidden or offline refresh waits for resume. Drop the cursor now
    // so the resumed watch also starts with a fresh state snapshot.
    this.cursor = undefined;
    this.needsLiveState.set(true);
    void this.refresh();
  }

  async perform(action: SessionChatAction): Promise<boolean> {
    const selection = this.selection;
    if (
      !selection || this.confirmingLiveState() ||
      action.type === 'send' ||
      (action.type === 'stop' ? this.busy() === 'stop' : this.busy() || this.sending()) ||
      this.readOnly() ||
      (action.type === 'edit-prompt' && !!this.promptEditDisabledReason())
    )
      return false;
    if (
      action.type === "provider" &&
      (this.state()?.providerLocked !== false ||
        !this.state()?.providers?.some(
          (provider) => provider.id === action.provider,
        ))
    )
      return false;
    if (this.offline()) {
      if (!this.outbox || !['stop', 'answer', 'permission'].includes(action.type)) { this.error.set('This action needs the machine. Nothing was sent.'); return false; }
      const label = action.type === 'stop' ? 'Stop this turn' : action.type === 'answer' ? 'Answer the request' : 'Respond to approval';
      const queued = this.outbox.enqueue(selection, action, label, lastTurnPromptId(this.items()));
      if (!queued) this.error.set('The waiting list is full. Nothing was sent.');
      return queued;
    }
    const epoch = this.epoch, entry = this.entry;
    const release = entry.beginAction(action.type);
    this.error.set("");
    if (action.type === 'edit-prompt') this.promptEditError.set(null);
    const state = this.state();
    if (action.type === 'reasoning' && state)
      this.requestedReasoning.set({ provider: state.provider, model: state.model, effort: action.effort });
    const queuedPrompt = action.type === 'steer-queued' ? state?.queue.find(item => item.id === action.id)
      : action.type === 'resume-queue' && state?.phase === 'idle' && !state.canInterrupt ? state.queue[0]
      : undefined;
    if (queuedPrompt) {
      const delivery = queuedDelivery({ ...queuedPrompt, timestamp: new Date().toISOString() }, this.visibleItems(), true);
      this.queuedDeliveries.update(current => new Map(current).set(queuedPrompt.id, delivery));
    }
    if (action.type === "preset-default" || action.type === "save-preset")
      this.defaultChange.set(undefined);
    this.notice.set(
      queuedPrompt
        ? "Sending…"
        : action.type === "edit-prompt"
          ? "Resending message…"
        : action.type === "provider"
          ? "Changing harness…"
          : "Updating…",
    );
    const configuration = ["provider", "preset", "save-preset", "preset-default",
      "preset-update", "preset-reorder", "preset-delete", "preset-restore"].includes(action.type);
    if (configuration) this.stopRead();
    let result = await this.client.command(selection.scopeId, {
      taskId: selection.taskId,
      sessionId: selection.sessionId,
      action,
    });
    const queuedReceipt = epoch === this.epoch && queuedPrompt && [...this.turnArrivals().values()].some(arrival => arrival.renderId === `queued-delivery:${queuedPrompt.id}`);
    if (!result.ok && ambiguousChatDelivery(result.error) && queuedReceipt)
      result = { ok: true, value: { accepted: true } };
    const interrupted = !result.ok && ambiguousChatDelivery(result.error);
    if (this.disposed || epoch !== this.epoch) {
      release();
      // The user may already be back in the same conversation. Never apply
      // an old reply to the new view, even when the session IDs match.
      if (!this.disposed && this.entry === entry && (result.ok || interrupted)) this.reconcileAction();
      return result.ok;
    }
    if (action.type === 'reasoning') {
      if (result.ok) {
        // A read begun before the acknowledgement can still carry the old
        // setting. Restart at the current cursor and keep the acknowledged
        // choice visible while that incremental read catches up.
        this.state.update(current => current && current.provider === state?.provider && current.model === state.model
          ? { ...current, reasoning: action.effort } : current);
      }
      this.requestedReasoning.set(undefined);
    }
    if (!result.ok) {
      release();
      if (queuedPrompt && this.queuedDeliveries().get(queuedPrompt.id)?.local) {
        const remaining = new Map(this.queuedDeliveries());
        remaining.delete(queuedPrompt.id);
        this.queuedDeliveries.set(remaining);
      }
      this.notice.set("");
      if (interrupted) {
        // Commands have no prompt receipt. Discard pre-command reads and
        // rebuild the controls from live state without repeating the action.
        if (action.type === 'edit-prompt')
          this.promptEditError.set({ interrupted: true, message: 'The connection was interrupted. Your edit is still here.' });
        this.reconcileAction();
      } else {
        if (action.type === 'edit-prompt') this.promptEditError.set(result.error);
        else this.error.set(result.error.message);
        if (configuration) void this.refresh();
      }
      return false;
    }
    this.notice.set(
      action.type === 'edit-prompt' || action.type === 'steer-queued' || action.type === 'resume-queue'
        ? ""
        : action.type === "stop"
          ? "Stop requested"
          : action.type === "provider"
            ? "Harness changed"
            : "Updated",
    );
    this.defaultChange.set(result.value.defaultChange);
    this.presetRemoval.set(result.value.presetRemoval);
    if (configuration || action.type === 'edit-prompt') {
      // Retain the settings surface and its focus while loading the new catalog.
      // Keep writes blocked until authoritative provider state replaces it.
      this.stopRead();
      await this.load(true);
      release();
      if (this.disposed || epoch !== this.epoch) return true;
      if (
        action.type === "provider" &&
        this.state()?.provider !== action.provider
      )
        this.state.set(null);
      return true;
    }
    release();
    if (action.type === 'reasoning' || !this.streamAvailable || (!this.stream && !this.request)) {
      // A confirmed write only invalidates the incremental window. Its follow-up
      // read must not turn a successful send into a loading/error state.
      this.stopRead();
      void this.load(false);
    }
    return true;
  }
}
