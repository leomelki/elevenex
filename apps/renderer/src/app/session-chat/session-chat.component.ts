import { taskAppLinkId, taskTerminalLinkId } from '../conversation';
import type { LeadTarget, LeadTalk, SessionChatSlashItem } from '@elevenex/shared';
import { elementMarkersIn, parseTaskArtefactLink, SESSION_CHAT_PROMPT_LIMIT, type BrowserElementSnapshot, type DelegatedSessionWork, type SessionAgentReference, type TaskArtefactAddress } from '@elevenex/shared';
import { LeadReplyComponent } from '../leads/lead-reply.component';
import { goalMembers, withoutContext, type WorkerRow } from '../leads/lead-view';
import { OpensWhenBackComponent } from '../machines';
import { DOCUMENT } from '@angular/common';
import { WindowVisibilityService } from '../shell/window-visibility.service';
import { SessionChatAttachments } from './session-chat-attachments';
import { SessionChatMedia } from './session-chat-media';
import { SessionChatModels } from './session-chat-models';
import {
  afterNextRender,
  afterRenderEffect,
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
  output,
  signal,
  untracked,
  viewChild,
} from "@angular/core";
import {
  ApprovalCardComponent,
  AgentUsageNoticeComponent,
  AgentMarkComponent,
  ChatComponent,
  ChatLoadingComponent,
  ComposerComponent,
  QuestionCardComponent,
  PresetCreatorComponent,
  ToolContentComponent,
  agentIdentity,
  agentControl,
  sessionAgentTitle,
  type AgentWorkIntent,
  type ChatGoal,
  type AgentQuestion,
  type ComposerSubmission,
  type QuestionAnswers,
  type TurnAction,
  type AgentConfig,
  type AgentHarness,
  type AgentModel,
  type AgentPlanLimit,
  type PermissionChoice,
  type ConversationMention,
  type ToolContentRequest,
} from "../conversation";
import {
  ButtonComponent,
  IconComponent,
  FoldComponent,
  PresenceComponent,
  ToastComponent,
  StatusGlyphComponent,
  TickerComponent,
  KeysPipe,
} from "../ui";
import type { StartingSession } from './session-chat-drafts';
import { ambiguousChatDelivery } from './session-chat-delivery';
import { SessionChatStore, type ChatSelection } from "./session-chat.store";
import { SessionChatContentComponent } from "./session-chat-content.component";
import { SessionPromptEditorComponent } from './session-prompt-editor.component';
import { SessionAgentComponent, sessionInspectionKey, type InspectableAgent, type SessionAgentNavigation } from './session-agent.component';
import { SessionActivityComponent } from "./session-activity.component";
import { SessionChatPresets } from "./session-chat-presets";
import { chatHarnesses, chatModels } from './chat-agents';
import { FirstMessageTurns, type FirstMessage } from './session-chat-first-message';
import { SessionWelcomeComponent } from './session-welcome.component';
import { SessionPresetChangesComponent } from "./session-preset-changes.component";
import { SessionChatClient } from "../backend/session-chat-client.service";
import { nextUsageChange, sessionModelLimits, sessionModelPlan, sessionPlanUsage } from "./session-chat-usage";
import { presentSessionTool } from './session-chat-tools';
import { BACKEND_API, ELEVENEX_BRIDGE } from '../backend/backend-client.service';
import { sameBackendData } from '../backend/same-backend-data';
import { SessionAgentTurnProjection } from './session-agent-turns';
import { MAX_NATIVE_AGENTS_PER_CONVERSATION, type NativeAgentNavigation } from './native-agent-navigation';

export interface AgentChatFocus {
  readonly selection: ChatSelection;
  readonly action: AgentWorkIntent['action'];
  readonly from: number;
  readonly itemId?: string;
}

const copyFailureMessage = 'Could not copy. Select the text and copy it manually.';

// These bounded, serializable view models can arrive with new IPC identities.
// Activity/token updates must not invalidate unchanged composer configuration.
const equalViewData = sameBackendData;
function limitFor(limits: readonly AgentPlanLimit[], model: string): { limit?: AgentPlanLimit } {
  const limit = limits.find((item) => item.id === model);
  return limit ? { limit } : {};
}

@Component({
  selector: "ex-session-chat",
  providers: [SessionChatStore, SessionChatMedia, SessionChatAttachments],
  imports: [
    KeysPipe,
    LeadReplyComponent,
    OpensWhenBackComponent,
    SessionChatContentComponent,
    SessionPromptEditorComponent,
    SessionActivityComponent,
    SessionAgentComponent,
    ChatComponent,
    ChatLoadingComponent,
    ComposerComponent,
    ApprovalCardComponent,
    AgentUsageNoticeComponent,
    AgentMarkComponent,
    QuestionCardComponent,
    SessionWelcomeComponent,
    PresetCreatorComponent,
    SessionPresetChangesComponent,
    ToolContentComponent,
    ButtonComponent,
    IconComponent,
    FoldComponent,
    PresenceComponent,
    ToastComponent,
    StatusGlyphComponent,
    TickerComponent,
  ],
  templateUrl: "./session-chat.component.html",
  styleUrls: ["./session-chat.component.css", "./session-start-layout.css"],
  host: {
    "(keydown)": "onKey($event)",
    "(dragover)": "dragOver($event)",
    "(drop)": "dropFiles($event)",
    "(dragleave)": "composer()?.dragLeave($event)",
  },
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SessionChatComponent {
  // Retain the preset override UI while its placement is under review.
  protected readonly showPresetChanges = false;
  private readonly document = inject(DOCUMENT);
  private readonly visibility = inject(WindowVisibilityService);
  private readonly element = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly foreground = signal(this.document.hasFocus() && !this.document.hidden);
  private readonly visibilityRevision = signal(0);
  private readonly bridge = inject(ELEVENEX_BRIDGE);
  private readonly api = inject(BACKEND_API);
  private copyRevision = 0;
  openToolContent(request: ToolContentRequest): void {
    this.contentId.set(request.itemId);
  }
  readonly selection = input<ChatSelection | null>(null);
  readonly creation = input<StartingSession | null>(null);
  /** Stable through a create receipt, including one that arrives before first paint. */
  readonly creationKey = input<string | null>(null);
  readonly creationRetry = output<void>();
  readonly creationCheck = output<void>();
  readonly creationDiscard = output<void>();
  /** The first message of this conversation, until the transcript has it. */
  readonly firstMessage = input<FirstMessage | null>(null);
  readonly firstMessageAction = output<void>();
  /** Kept after the task let go of it: the transcript can be a moment behind. */
  private readonly begun = linkedSignal<{ readonly key: string; readonly message: FirstMessage | null }, FirstMessage | null>({
    source: () => ({ key: this.identity(), message: this.firstMessage() }),
    computation: (now, before) => now.message ?? (before?.source.key === now.key && !before.value?.error ? before.value : null),
  });
  /** The turn that took the place of the first message. History above it never does. */
  private readonly firstTurn = linkedSignal<{ readonly key: string | undefined; readonly id: string | undefined }, string | undefined>({
    source: () => ({ key: this.begun()?.key, id: this.store.before() ? undefined : this.agentExchanges()[0]?.id }),
    computation: (now, before) => !now.key ? undefined : before?.source.key === now.key && before.value ? before.value : now.id,
  });
  private readonly firstTurns = new FirstMessageTurns();
  /** Nobody has answered yet: the message waits for its workspace, or could not be sent. */
  protected readonly waitingToStart = computed(() => !!this.opener() && !this.agentExchanges().length);
  readonly archived = input(false);
  readonly workspaceUnavailable = input(false);
  /** Nobody writes here now. What passes by itself never closes the field, it only keeps messages back: closed for
   * a moment, a field loses the focus and what is typed meanwhile. */
  protected readonly closed = computed(() => !!this.reserved() || this.archived() || this.workspaceUnavailable() && !this.begun() && !this.waitingToStart());
  protected readonly keptBack = computed(() => this.store.submissionBlocked() || this.settling() || this.workspaceUnavailable() ||
    this.waitingToStart() && !this.opener()?.error);
  readonly active = input(true);
  readonly machineName = input('the machine');
  readonly reconnectAction = input('Reconnect');
  readonly outageSince = input<number | null>(null);
  readonly reconnectRequested = output<void>();
  readonly mentionItems = input<readonly ConversationMention[]>([]);
  readonly sessionTitle = input('');
  readonly composerOnly = input(false);
  readonly destination = input('');
  readonly leadContext = input('');
  readonly leadTalk = input<LeadTalk | null>(null);
  readonly leadRows = input<readonly WorkerRow[]>([]);
  readonly leadActivity = input('');
  readonly leadRead = output<LeadTalk>();
  readonly workerOpened = output<LeadTarget>();
  readonly contextUsed = output<void>();
  /** Why this conversation takes no messages now. Empty when it does. */
  readonly reserved = input('');
  /** Whose conversation this is will be known in a moment. */
  readonly settling = input(false);
  /** Somebody else's field takes the composer's place. The draft stays. */
  readonly composerHidden = input(false);
  readonly agentFocus = input<AgentChatFocus | null>(null);
  readonly agentNavigationBusy = input(false);
  readonly agentNavigationError = input('');
  readonly agentSessionRequested = output<{ readonly source: ChatSelection; readonly intent: AgentWorkIntent & { readonly target: { readonly kind: 'session'; readonly session: SessionAgentReference } } }>();
  readonly nativeSidebar = input(false);
  readonly nativeAgent = input<NativeAgentNavigation | null>(null);
  readonly nativeAgentsObserved = output<{ readonly source: ChatSelection; readonly agents: readonly NativeAgentNavigation[]; readonly history: string }>();
  readonly nativeAgentRequested = output<{ readonly source: ChatSelection; readonly agent: NativeAgentNavigation }>();
  readonly nativeAgentClosed = output<void>();
  /** Without a tab, the browser picks on its current page. */
  readonly browserPickRequested = output<ChatSelection & { readonly tabId?: string }>();
  pickBrowserElement(tabId?: string): void {
    const selection = this.selection();
    if (selection && !this.store.readOnly() && !this.store.busy()) this.browserPickRequested.emit({ ...selection, ...(tabId ? { tabId } : {}) });
  }
  readonly terminalRequested = output<ChatSelection & { readonly runId: string }>();
  readonly appRequested = output<ChatSelection & { readonly runId: string }>();
  readonly artefactRequested = output<ChatSelection & { readonly address: TaskArtefactAddress }>();
  readonly fileLinkRequested = output<ChatSelection & { readonly path: string }>();
  readonly reviewRequested = output<ChatSelection & { readonly turnId: string; readonly path?: string }>();
  readonly store = inject(SessionChatStore);
  readonly context = computed(() => this.store.draft() ? this.store.leadContext() : this.leadContext());
  readonly contextLabel = computed(() => {
    const context = this.context();
    return !context ? '' : context.startsWith('About the check') ? context : context.startsWith('About the result') ? 'About this result' : 'About this question';
  });
  /** A lead's agents go by their tasks. What they are doing now changes often and is not in here. */
  protected readonly goal = computed((): ChatGoal | undefined =>
    this.destination() === 'the lead' ? { members: goalMembers(this.leadRows()) } : undefined, { equal: equalViewData });
  /** The latest words of a page that shows something else, until they are put away. */
  private readonly dismissedReply = signal('');
  protected readonly withoutContext = withoutContext;
  protected readonly recentExchange = computed(() => {
    const last = this.composerOnly() ? this.exchanges().at(-1) : undefined;
    return last && !last.sender && last.prompt && last.id !== this.dismissedReply() && (last.status === 'live' || last.isNew) ? last : null;
  });
  protected dismissReply(id?: string): void {
    this.dismissedReply.set(id ?? this.exchanges().at(-1)?.id ?? '');
    const talk = this.leadTalk();
    if (talk && (talk.state === 'answered' || talk.state === 'stopped')) this.leadRead.emit(talk);
  }
  readonly conversationRequested = output<void>();
  readonly canStageArtefact = computed(() => this.active() && !!this.selection() && !this.store.readOnly() &&
    !this.store.historical() && !this.store.busy());

  stageArtefactReference(reference: string): boolean {
    if (!this.canStageArtefact()) return false;
    const draft = this.store.draft();
    const next = (draft ? draft + '\n\n' : '') + reference;
    if (next.length > SESSION_CHAT_PROMPT_LIMIT) return false;
    this.store.setDraft(next);
    return true;
  }
  private readonly agentTurns = new SessionAgentTurnProjection();
  private readonly agentExchanges = computed(() => this.agentTurns.project(this.store.exchanges(), this.store.state(), this.selection()?.taskId),
    { equal: (left, right) => left.length === right.length && left.every((exchange, index) => exchange === right[index]) });
  /** The agent did not take the first message. It still is what this conversation began with, so its turn says why. */
  private readonly refused = computed(() => this.agentExchanges().length ? null :
    this.begun() || this.destination() && this.store.state() && !this.store.before() ? this.store.undelivered()[0] ?? null : null);
  protected readonly undelivered = computed(() => this.refused() ? this.store.undelivered().slice(1) : this.store.undelivered());
  /** The engine still has the first message and waits to be told to go on, as after it stopped while the agent
   * started. Nobody answered yet, so it is the beginning of the conversation and not one more message in the queue. */
  private readonly onHold = computed(() => {
    const state = this.store.state(), begun = this.begun(), first = state?.queueHeld && !this.store.dispatching() ? state.queue[0] : undefined;
    return !first || this.agentExchanges().length || this.refused() || !(begun ? first.text.startsWith(begun.text) : this.destination() && !this.store.before()) ? null : first;
  });
  protected readonly queue = computed(() => { const first = this.onHold(); return first ? this.store.queue().filter(item => item.id !== first.id) : this.store.queue(); });
  /** An agent had it and ended without a trace, as when the engine stops before the agent saved anything. */
  private readonly lost = signal(false);
  protected readonly opener = computed<FirstMessage | null>(() => {
    const refused = this.refused(), kept = refused ?? this.onHold(), message = this.begun() ?? (kept && { key: 'undelivered:' + kept.id, text: kept.text, activity: '' });
    if (!message) return null;
    if (refused) return { ...message, action: 'Send again', error: refused.state === 'failed' ? refused.reason || 'It was not sent.' : 'The agent may already have this. Check its work first.' };
    if (this.onHold()) return { ...message, error: 'The agent stopped before it answered.', action: 'Send again' };
    return this.lost() ? { ...message, error: 'The agent stopped before it answered.', action: 'Edit and send' } : message;
  });
  readonly exchanges = computed(() => this.firstTurns.project(this.agentExchanges(), this.opener(), this.firstTurn()),
    { equal: (left, right) => left.length === right.length && left.every((exchange, index) => exchange === right[index]) });
  protected readonly delegated = computed(() => this.store.state()?.delegation);
  protected readonly agentNavigationDisabled = computed(() => this.store.offline() || this.store.confirmingLiveState() || this.agentNavigationBusy());
  protected readonly agentTitle = sessionAgentTitle;
  protected readonly agentIdentity = agentIdentity;
  protected readonly decisionAgents = computed(() => this.archived() ? [] :
    this.store.state()?.work.sessions?.filter(agent => agent.status === 'waiting') ?? []);
  protected readonly retainedDecisions = linkedSignal<
    { readonly identity: string; readonly agents: readonly DelegatedSessionWork[] },
    readonly DelegatedSessionWork[]
  >({
    source: () => ({ identity: this.identity(), agents: this.decisionAgents() }),
    computation: ({ identity, agents }, previous) =>
      agents.length || previous?.source.identity !== identity ? agents : previous.value,
  });
  protected readonly moreDecisions = signal(false);
  private readonly agentClient = inject(SessionChatClient);
  private readonly stoppingAgents = new Map<number, ChatSelection>();
  /** One scroll/editor lifetime per selected session, retained through recovery. */
  readonly chatViews = computed(() => [{ revision: this.store.viewRevision() }]);
  readonly modelCatalog = new SessionChatModels(inject(SessionChatClient));
  private readonly catalogTarget = computed(() => {
    const selection = this.selection();
    const state = this.store.state();
    return selection && state && this.active() && !this.store.offline() && !this.archived()
      ? `${selection.scopeId}/${selection.taskId}/${selection.sessionId}/${state.provider}` : null;
  });
  /** The conversation tells its models as soon as the engine knows them. */
  private readonly missesModels = computed(() => {
    const state = this.store.state();
    return !!state && (!state.models.length || state.provider === 'antigravity' && !state.model);
  });
  readonly canRefreshModels = computed(() => !!this.catalogTarget() && !this.store.historical());
  refreshModels(): void {
    const selection = this.selection();
    const provider = this.store.state()?.provider;
    if (this.canRefreshModels() && selection && provider && !this.blocked() && !this.store.loading())
      void this.modelCatalog.load(selection, provider, true);
  }
  readonly media = inject(SessionChatMedia);
  readonly attachments = inject(SessionChatAttachments);
  readonly permissionEvidence = computed(() => {
    const request = this.store.state()?.permission;
    return request ? presentSessionTool({
      id: request.id, kind: 'tool_use', timestamp: '', text: '',
      toolId: null, toolKind: null, toolName: request.title,
      input: request.input, error: false, truncated: false,
    }) : null;
  });
  /**
   * Browser context is staged for review; it never submits a prompt. An element
   * drops its pin at the caret, so pointing reads like part of the sentence.
   * Returns the pin (0 for text-only context), or null when nothing was staged.
   */
  stageBrowserContext(text: string, element?: BrowserElementSnapshot): number | null {
    if (this.store.readOnly() || this.store.historical() || this.store.busy()) { this.attachments.error.set('This conversation cannot add context right now. Finish the pending action or choose an active conversation.'); return null; }
    let marker = 0;
    if (element) {
      if (!this.store.state()?.images) { this.attachments.error.set('This harness cannot be shown pictures of elements. Choose one with image support.'); return null; }
      const staged = this.attachments.addElement(element);
      if (!staged) return null;
      marker = staged;
    }
    if (text.trim()) {
      const previous = this.store.draft();
      this.store.setDraft((previous ? previous + '\n\n' : '') + text);
    }
    const composer = this.composer();
    if (marker && composer && !elementMarkersIn(composer.draft()).includes(marker)) composer.insertElement(marker);
    else composer?.focusEditor();
    return marker;
  }
  readonly composer = viewChild(ComposerComponent);
  protected readonly slashScope = computed(() => {
    const target = this.selection();
    const provider = this.store.state()?.provider;
    return target && provider && typeof this.api.sessionChatSlash === 'function' && this.active() &&
      !this.archived() && !this.store.offline() && !this.store.readOnly()
      ? `${target.scopeId}:${target.taskId}:${target.sessionId}:${provider}` : '';
  });
  private readonly slashReply = signal<{ scope: string; items: readonly SessionChatSlashItem[]; status: string } | null>(null);
  protected readonly slashView = computed(() => {
    const value = this.slashReply();
    return value?.scope === this.slashScope() ? value : null;
  });
  readonly chat = viewChild(ChatComponent);
  private readonly injector = inject(Injector);
  readonly requestElement = viewChild<unknown, ElementRef<HTMLElement>>(
    "request",
    {
      read: ElementRef,
    },
  );
  readonly message = computed(
    () => this.store.error() || this.store.streamError() || this.store.state()?.error || "",
  );
  protected readonly turnShowsError = computed(() => {
    if (this.store.error() || this.store.streamError() || !this.chat()?.scroll()?.atEnd()) return false;
    const last = this.exchanges().at(-1);
    return last?.status === 'failed' && !!last.error && last.error === this.store.state()?.error;
  });
  protected readonly opening = computed(() => !!this.selection() && this.active() && this.store.loading() &&
    !this.store.state() && !this.store.starting() && !this.store.offline() && !this.message());
  readonly copiedCode = signal<string | null>(null);
  readonly agentId = signal<string | null>(null);
  readonly agentOrigin = signal<HTMLElement | null>(null);
  private readonly inspectedTurnId = signal<string | undefined>(undefined);
  /** The delegated session being inspected; null while a native agent is open. Retained when its card scrolls out. */
  readonly inspectedSession = signal<SessionAgentReference | null>(null);
  /** One agent can be resumed in several turns. Navigate siblings on the board that was opened. */
  readonly agentSiblings = computed(() => {
    const id = this.agentId();
    if (!id) return [];
    const turn = this.inspectedTurnId();
    const exchanges = this.exchanges();
    for (let index = exchanges.length - 1; index >= 0; index--) {
      const exchange = exchanges[index]!;
      if (turn && exchange.id !== turn) continue;
      const agents = (exchange.agentCards ?? []).flatMap(card => !card.target || (this.nativeSidebar() && card.target.kind === 'native') ? [] : [{
        card, agentId: card.target.kind === 'native' ? card.target.agentId : sessionInspectionKey(card.target.session),
        title: card.title, session: card.target.kind === 'session' ? card.target.session : undefined,
      }]);
      if (turn || agents.some(agent => agent.agentId === id)) return agents;
    }
    return [];
  });
  readonly inspectedCard = computed(() => this.agentSiblings().find(agent => agent.agentId === this.agentId())?.card);
  readonly inspectedStatus = computed(() => {
    const session = this.inspectedSession();
    if (session) {
      const card = this.inspectedCard();
      const progress = this.store.state()?.work?.sessions?.find(item => item.session.sessionId === session.sessionId);
      // The durable wait or blocking launch can arrive before Activity settles.
      // A newer run in the same child is still visible when inspecting its current transcript.
      const activityAt = Math.max(Date.parse(progress?.startedAt ?? '') || 0, Date.parse(progress?.endedAt ?? '') || 0);
      if (card?.endedAt !== undefined && card.endedAt >= activityAt) return card.status;
      return progress?.status ?? card?.status;
    }
    const recorded = this.inspectedCard()?.status;
    return this.store.state()?.work?.recent.find(item => item.agentId === this.agentId())?.agentStatus ??
      (recorded === 'unavailable' ? undefined : recorded);
  });
  protected inspect(agent: InspectableAgent, origin?: HTMLElement | null, turnId?: string): void {
    if (origin !== undefined) {
      this.agentOrigin.set(origin);
      this.inspectedTurnId.set(turnId);
    }
    this.inspectedSession.set(agent.session ?? null);
    this.agentId.set(agent.agentId);
  }
  protected closeInspector(): void {
    this.agentId.set(null);
    this.inspectedSession.set(null);
  }
  /** Explicit navigation from a session inspector closes it and follows the existing intent path. */
  protected inspectorNavigated(navigation: SessionAgentNavigation): void {
    const origin = this.agentOrigin() ?? undefined;
    this.closeInspector();
    this.agentIntent({ target: { kind: 'session', session: navigation.session }, action: navigation.action, origin });
  }
  /** The inspected agent's live Activity record, while it is still listed. */
  readonly agentWork = computed(() => {
    const id = this.agentId();
    return (
      this.store.state()?.work?.running.find((item) => item.agentId === id) ??
      null
    );
  });
  protected readonly nativeAgentWork = computed(() => {
    const source = this.selection(), agent = this.nativeAgent();
    return source && agent && this.store.ownsSelection(source)
      ? this.store.state()?.work?.running.find(item => item.agentId === agent.agentId) ?? null : null;
  });
  private readonly nativeHistory = computed(() => {
    const state = this.store.state();
    return state ? state.provider + ':' + (state.historyRewrite ?? '') : null;
  });
  private readonly nativeAgents = computed<readonly NativeAgentNavigation[]>(() => {
    const state = this.store.state();
    if (!state) return [];
    const entries = new Map<string, NativeAgentNavigation>();
    for (const exchange of this.exchanges()) {
      for (const card of exchange.agentCards ?? []) {
        if (card.target?.kind !== 'native') continue;
        const agentId = card.target.agentId;
        entries.set(agentId, { agentId, title: card.title, status: card.status, detail: card.detail, selection: card.selection });
      }
    }
    for (const item of [...state.work.recent].reverse()) {
      if (!item.agentId || !item.agentStatus || entries.has(item.agentId)) continue;
      entries.set(item.agentId, { agentId: item.agentId,
        title: item.title.replace(/ (?:finished|failed|interrupted|stopped|closed|unavailable)$/, ''),
        status: item.agentStatus, detail: item.detail, selection: { provider: state.provider } });
    }
    for (const item of state.work.running) {
      if (!item.agentId || !item.inspectable) continue;
      const saved = entries.get(item.agentId);
      entries.set(item.agentId, { agentId: item.agentId, title: item.title,
        status: item.status, detail: item.detail, selection: { provider: state.provider, model: item.model ?? saved?.selection?.model, effort: item.effort ?? saved?.selection?.effort } });
    }
    return [...entries.values()].slice(-MAX_NATIVE_AGENTS_PER_CONVERSATION);
  }, { equal: equalViewData });
  readonly contentId = signal<string | null>(null);
  readonly editingPrompt = signal<string | null>(null);
  readonly identity = computed(
    () =>
      this.creationKey() ?? this.creation()?.id ?? `${this.selection()?.scopeId}:${this.selection()?.taskId}:${this.selection()?.sessionId}`,
  );
  private copyTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly usageTime = signal(Date.now());
  private readonly planUsage = computed(() => this.store.state()?.planUsage, { equal: equalViewData });
  private readonly modelQuota = computed(() => this.store.state()?.modelQuota, { equal: equalViewData });
  private readonly plan = computed(() => sessionPlanUsage(this.planUsage(), this.usageTime()));
  readonly blocked = computed(
    () =>
      (this.store.offline() && !this.store.outbox) ||
      this.store.confirmingLiveState() ||
      !!this.store.busy() ||
      this.store.sending() ||
      this.archived() ||
      this.workspaceUnavailable() ||
      !this.store.state(),
  );
  readonly activityDisabledReason = computed(() => this.workspaceUnavailable() ? 'Prepare the workspace to continue.' : this.archived() ? 'This session is archived. Activity is read only.'
    : this.store.offline() ? 'Reconnect to control this work.'
    : this.store.confirmingLiveState() ? 'Checking the current conversation state.'
    : this.store.busy() || this.store.sending() ? 'An action is in progress.' : '');
  private readonly modelLimits = computed(
    () => sessionModelLimits(this.modelQuota(), this.usageTime()),
    { equal: equalViewData },
  );
  readonly models = computed<readonly AgentModel[]>(() => {
    const state = this.store.state();
    const limits = this.modelLimits();
    const catalog = this.modelCatalog.value();
    const catalogModels = state && catalog?.provider === state.provider ? catalog.models : [];
    const models = state?.models.length ? state.models : catalogModels;
    return chatModels(models).map(model => ({ ...model, ...limitFor(limits, model.id) }));
  }, { equal: equalViewData });
  readonly providers = computed(() => this.store.state()?.providers ?? [], { equal: equalViewData });
  readonly harnesses = computed<readonly AgentHarness[]>(() => {
    const state = this.store.state();
    if (!state) return [];
    return chatHarnesses(this.providers(), state.provider, this.models());
  }, { equal: equalViewData });
  readonly showWelcome = computed(
    () =>
      !this.archived() && !this.destination() && !this.begun() &&
      (this.store.starting() || !!this.store.state()) &&
      this.store.empty() &&
      !this.store.state()?.providerLocked &&
      !this.store.state()?.permission &&
      !this.store.state()?.question,
  );
  readonly presetFlow: SessionChatPresets = new SessionChatPresets({
    store: this.store,
    client: inject(SessionChatClient),
    selection: this.selection,
    identity: this.identity,
    harnesses: this.harnesses,
    models: this.models,
    blocked: this.blocked,
    showWelcome: this.showWelcome,
    agent: (): AgentConfig | undefined => this.agent(),
    focusComposer: () => this.focusComposer(),
    closeAgent: () => this.composer()?.agentPicker()?.closePicker(),
    focusPreset: (id) => this.focusPreset(id),
  });
  protected readonly presetEditing = computed(() =>
    this.showWelcome() && this.presetFlow.editing() &&
    !this.store.starting(),
  );
  protected readonly welcomeStatus = computed(() => {
    if (!this.store.starting()) return '';
    const creation = this.creation();
    return creation?.status === 'creating' ? 'Creating session… You can start writing.' : creation ? 'Your draft stays here while you finish creating the session.' : 'Getting your agent ready… You can keep writing.';
  });
  focusPreset(id?: string): void {
    afterNextRender(() => {
      const card = id && this.element.querySelector(
        `[data-flip="${CSS.escape(id)}"] ex-preset-card button`,
      );
      const fallback = this.element.querySelector<HTMLButtonElement>("[data-preset-edit]") ??
        this.element.querySelector<HTMLButtonElement>("[data-preset-new]");
      (card instanceof HTMLButtonElement ? card : fallback)?.focus();
    }, { injector: this.injector });
  }
  setPresetEditing(editing: boolean): void {
    this.presetFlow.setEditing(editing);
    this.focusPreset();
  }
  protected onKey(event: KeyboardEvent): void {
    if (event.key === "Escape" && this.presetEditing() && !this.presetFlow.creatorOpen() &&
      !event.defaultPrevented && !event.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      this.setPresetEditing(false);
      return;
    }
    this.presetFlow.presetShortcut(event);
  }
  readonly agent = computed<AgentConfig | undefined>(() => {
    const state = this.store.state();
    if (!state) return undefined;
    const catalog = this.modelCatalog.value();
    const discovered = state.provider === 'antigravity' && !state.providerLocked && catalog?.provider === state.provider
      ? catalog : null;
    const model = state.model ?? discovered?.model ?? '';
    const pendingReasoning = this.store.pendingReasoning();
    const adjusted = this.showWelcome() && !!this.presetFlow.drift();
    return {
      preset: adjusted && !this.showPresetChanges ? undefined : this.presetFlow.selectedPreset()?.preset,
      presetEdited: this.showPresetChanges && adjusted,
      harnessLabel: this.providerLabel(),
      harness: state.provider,
      mark:
        this.harnesses().find((harness) => harness.id === state.provider)
          ?.mark ?? "Ag",
      model,
      modelLabel: this.models().find(option => option.id === model)?.label ??
        state.models.find(option => option.id === model)?.label ?? model,
      thinking: pendingReasoning !== undefined ? pendingReasoning ?? undefined :
        state.reasoning ?? (model === discovered?.model ? discovered?.reasoning ?? undefined : undefined),
      fast: state.fast,
      context: state.context ? state.context.percentage / 100 : undefined,
      tokens: state.context
        ? `${this.tokenNumber.format(state.context.tokens).toLowerCase()} of ${this.tokenNumber.format(state.context.limit).toLowerCase()}`
        : undefined,
      plan:
        this.plan() ??
        sessionModelPlan(state.modelQuota, this.modelLimits().find((limit) => limit.id === model), this.providerLabel()),
    };
  }, { equal: equalViewData });
  readonly editedPreset = computed<AgentConfig | undefined>(() => {
    const saved = this.presetFlow.drift()?.saved;
    const agent = this.agent();
    return saved && agent ? { ...agent, id: saved.id, preset: saved.preset, default: saved.default } : undefined;
  }, { equal: equalViewData });
  protected readonly presetPickerValue = computed(() => {
    const changed = this.presetFlow.drift();
    if (changed) return this.showPresetChanges ? changed.saved.id : '';
    return this.presetFlow.selectedPreset()?.id ?? 'custom';
  });
  readonly fastAvailable = computed(() => {
    const state = this.store.state();
    return (
      !!state?.controls.fast &&
      (state.fast ||
        this.models().find((model) => model.id === state.model)
          ?.supportsFastMode === true)
    );
  });
  private readonly tokenNumber = new Intl.NumberFormat("en", {
    notation: "compact",
    maximumFractionDigits: 0,
  });
  agentChanged(value: AgentConfig): void {
    const current = this.agent();
    if (
      !current ||
      this.blocked() ||
      this.modelCatalog.loading() ||
      this.store.loading()
    )
      return;
    if (value.harness !== current.harness || value.model !== current.model ||
      value.thinking !== current.thinking || value.fast !== current.fast)
      this.presetFlow.trackTweak();
    if (value.harness !== current.harness)
      void this.chooseProvider(value.harness);
    else if (value.model !== current.model)
      void this.store.perform({ type: "model", model: value.model || null });
    else if (value.thinking !== current.thinking)
      void this.store.perform({
        type: "reasoning",
        effort: value.thinking || null,
      });
    else if (value.fast !== current.fast)
      void this.store.perform({ type: "fast", enabled: !!value.fast });
  }
  readonly providerLabel = computed(
    () =>
      this.providers().find(
        (provider) => provider.id === this.store.state()?.provider,
      )?.label ??
      this.store.state()?.provider ??
      "Agent",
  );
  async chooseProvider(provider: string): Promise<void> {
    const current = this.store.state()?.provider;
    if (current && provider !== current) {
      await this.store.perform({
        type: "provider",
        provider,
        expectedProvider: current,
      });
    }
  }
  readonly permissions = computed<readonly PermissionChoice[]>(() => {
    const state = this.store.state();
    return (state?.permissionModes ?? []).map((id) => ({
      id,
      detail:
        (
          {
            default: "Ask before the agent takes protected actions",
            acceptEdits: "Apply edits; ask before commands",
            "accept-edits": "Approve workspace edits automatically",
            bypassPermissions: state?.provider === "antigravity"
              ? "Automatically approve Antigravity tool requests"
              : "Allow actions without permission prompts",
            auto: state?.provider === "antigravity"
              ? "Approve edits and run routine commands automatically"
              : "Use the harness’s automatic permission policy",
            plan: "Read and propose before making changes",
            dontAsk: "Deny actions that need permission",
          } as Readonly<Record<string, string>>
        )[id] ?? "Use this harness permission policy",
      label:
        (
          {
            default: "Ask first",
            acceptEdits: "Auto-edit",
            "accept-edits": "Accept edits",
            bypassPermissions: state?.provider === "antigravity" ? "Full access" : "Full auto",
            auto: "Auto",
            plan: "Plan",
            dontAsk: "Do not ask",
          } as Readonly<Record<string, string>>
        )[id] ?? id,
    }));
  }, { equal: equalViewData });
  readonly questions = computed<readonly AgentQuestion[]>(() =>
    (this.store.state()?.question?.questions ?? []).map((q) => ({
      id: q.id,
      question: q.question,
      kind: q.multiple ? "multi" : "single",
      options: q.options.map((o) => ({ label: o.label, detail: o.detail })),
    })),
    { equal: equalViewData },
  );
  private readonly confirmationKey = computed(() => {
    const request = this.store.state()?.question;
    return request?.decision?.kind === 'confirm' ? JSON.stringify([this.identity(), request.id]) : null;
  });
  protected readonly confirmationResponse = linkedSignal<string | null, 'sending' | 'sent' | null>({
    source: this.confirmationKey,
    computation: () => null,
  });
  private focusedConfirmation?: { key: string; card: HTMLElement };

  protected trackConfirmationFocus(event: FocusEvent): void {
    const card = event.currentTarget;
    const key = this.confirmationKey();
    if (!(card instanceof HTMLElement) || !key) return;
    if (event.type === 'focusin') this.focusedConfirmation = { key, card };
    else if (this.focusedConfirmation?.key === key &&
             !(event.relatedTarget instanceof Node && card.contains(event.relatedTarget)))
      this.focusedConfirmation = undefined;
  }

  protected async respondToConfirmation(id: string, decision: 'approved' | 'denied' | 'always'): Promise<void> {
    const key = this.confirmationKey();
    // A live confirmation can expire during disconnection. Keep it out of the outbox.
    if (!key || this.store.state()?.question?.id !== id || this.blocked() ||
        this.store.offline() || this.confirmationResponse() || decision === 'always') return;
    this.confirmationResponse.set('sending');
    const ok = await this.store.perform({
      type: 'answer', id, answers: {}, ...(decision === 'denied' ? { decline: true } : {}),
    });
    if (key === this.confirmationKey()) this.confirmationResponse.set(ok ? 'sent' : null);
  }

  dragOver(event: DragEvent): void {
    if (event.defaultPrevented || !event.dataTransfer?.types.includes('Files')) return;
    if (this.presetEditing()) event.preventDefault();
    else if (this.store.state()) this.composer()?.dragOver(event);
  }
  dropFiles(event: DragEvent): void {
    if (event.defaultPrevented || !event.dataTransfer?.types.includes('Files')) return;
    if (this.presetEditing()) event.preventDefault();
    else if (this.store.state()) this.composer()?.drop(event);
  }
  constructor() {
    // Handing over takes a moment. Only a conversation that stays quiet has lost it.
    const quiet = computed(() => !!this.begun() && !this.firstMessage()?.held && !this.firstMessage()?.error && !this.agentExchanges().length && !this.refused() && !this.onHold() &&
      !!this.store.state() && !this.store.loading() && !this.store.offline() && !this.store.running());
    effect(onCleanup => {
      this.lost.set(false);
      if (!quiet()) return;
      const timer = setTimeout(() => this.lost.set(true), 5000);
      onCleanup(() => clearTimeout(timer));
    });
    effect(onCleanup => {
      const scope = this.slashScope();
      const composer = this.composer();
      const open = composer?.slashOpen();
      const target = this.selection();
      // The effect subscribes to opening and closing, not to the query text or
      // changes to the runtime snapshot while it is streaming.
      const provider = untracked(() => this.store.state()?.provider);
      if (!scope || !target || !provider || !open || composer?.slashScope() !== scope) return;
      const id = crypto.randomUUID();
      let active = true;
      let completed = false;
      this.slashReply.set({ scope, items: [], status: 'Loading skills and commands…' });
      void this.agentClient.slash(target.scopeId, {
        taskId: target.taskId, sessionId: target.sessionId, provider, requestId: id,
      }).then(reply => {
        completed = true;
        if (!active || this.slashScope() !== scope) return;
        this.slashReply.set(reply.ok ? { scope, items: reply.value.items, status: '' } : {
          scope, items: [], status: 'Could not load skills and commands',
        });
      });
      onCleanup(() => {
        active = false;
        if (!completed) this.agentClient.cancel(target.scopeId, id);
      });
    });
    effect(() => {
      if (!this.catalogTarget() || !this.missesModels()) return;
      untracked(() => {
        const selection = this.selection();
        const provider = this.store.state()?.provider;
        if (selection && provider) this.modelCatalog.show(selection, provider);
      });
    });
    inject(DestroyRef).onDestroy(() => this.modelCatalog.reset());
    const view = this.document.defaultView;
    const foreground = () => this.foreground.set(this.document.hasFocus() && !this.document.hidden);
    view?.addEventListener('focus', foreground);
    view?.addEventListener('blur', foreground);
    this.document.addEventListener('visibilitychange', foreground);
    inject(DestroyRef).onDestroy(() => {
      view?.removeEventListener('focus', foreground);
      view?.removeEventListener('blur', foreground);
      this.document.removeEventListener('visibilitychange', foreground);
    });
    afterRenderEffect(cleanup => {
      // Shell takeovers and modal layers retain the chat under inert ancestors.
      // Observe only those ancestors, never the streamed transcript subtree.
      const observer = new MutationObserver(() => this.visibilityRevision.update(value => value + 1));
      for (let parent: HTMLElement | null = this.element; parent; parent = parent.parentElement)
        observer.observe(parent, { attributes: true, attributeFilter: ['inert', 'hidden'] });
      cleanup(() => observer.disconnect());
    });
    effect(() => {
      const selection = this.selection();
      const creation = this.creation();
      const active = this.active(), archived = this.archived() || this.workspaceUnavailable();
      untracked(() => {
        this.store.setActive(active);
        if (creation) this.store.openDraft(creation);
        else if (selection) this.store.open(selection, archived);
        this.attachments.open(creation ? null : selection);
      });
    });
    effect(() => {
      const selection = this.creation() ? null : this.selection();
      const items = this.store.presentedMediaItems();
      untracked(() => this.media.update(selection, items));
    });
    effect(() => {
      const source = this.selection();
      if (!this.nativeSidebar() || !source || this.creation() || !this.store.ownsSelection(source)) return;
      const history = this.nativeHistory();
      if (history === null) return;
      const agents = this.nativeAgents();
      untracked(() => this.nativeAgentsObserved.emit({ source, agents, history }));
    });
    effect(() => {
      this.identity();
      this.presetFlow.reset();
      this.editingPrompt.set(null);
      this.copyRevision++;
      clearTimeout(this.copyTimer);
      this.copiedCode.set(null);
    });
    effect(() => {
      this.store.viewRevision();
      this.contentId.set(null);
      this.agentId.set(null);
      this.inspectedSession.set(null);
      this.agentOrigin.set(null);
      this.moreDecisions.set(false);
      this.stoppingAgents.clear();
    });
    let focusedDraft: string | null = null;
    afterRenderEffect(() => {
      const key = this.creationKey() ?? this.creation()?.id;
      if (!key) { focusedDraft = null; return; }
      if (this.active() && focusedDraft !== key && this.composer()) {
        focusedDraft = key;
        untracked(() => this.focusComposer());
      }
    });
    let scrollIdentity = -1;
    let opening = true;
    afterRenderEffect(() => {
      const identity = this.store.viewRevision();
      if (identity !== scrollIdentity) {
        scrollIdentity = identity;
        opening = true;
      }
      // Cached history is already usable while its refresh is pending. Position
      // that first render too; a refresh must never pull an active reader down.
      const ready = !!this.store.state();
      const scroll = this.chat()?.scroll();
      if (!opening || !ready || !scroll) return;
      opening = false;
      // Hydrated history must be positioned before paint, without scroll animation.
      untracked(() => scroll.scrollToEnd("instant"));
    });
    afterRenderEffect(() => {
      const key = this.confirmationKey();
      const focused = this.focusedConfirmation;
      if (!focused || focused.key === key) return;
      this.focusedConfirmation = undefined;
      const active = this.document.activeElement;
      if (!this.active() || (active && active !== this.document.body && !focused.card.contains(active))) return;
      untracked(() => {
        if (this.showWelcome()) this.focusComposer();
        else this.chat()?.scroll()?.viewport().nativeElement.focus({ preventScroll: true });
      });
    });
    let focusedAgent: AgentChatFocus | null = null;
    afterRenderEffect(() => {
      const intent = this.agentFocus(), selection = this.selection();
      const chat = this.chat(), request = this.requestElement()?.nativeElement;
      if (!intent || intent === focusedAgent || intent.selection !== selection || !chat ||
          !this.store.state() || this.store.loading() || !this.active()) return;
      focusedAgent = intent;
      untracked(() => {
        if (intent.action === 'message' && !this.archived()) this.focusComposer();
        else if (intent.action === 'answer' && request) chat.scroll()?.revealAgentAnchor(request);
        else if (!chat.focusAgent(intent.from, intent.itemId)) {
          const breadcrumb = this.element.querySelector<HTMLElement>('.delegation-breadcrumb');
          if (breadcrumb) breadcrumb.focus({ preventScroll: true });
          else chat.scroll()?.viewport().nativeElement.focus({ preventScroll: true });
        }
      });
    });
    afterRenderEffect(() => {
      this.visibilityRevision();
      const at = this.store.state()?.unseenCompletionAt;
      const ready = !this.store.loading() && !this.store.historical() && !this.store.next();
      const atEnd = this.chat()?.scroll()?.atEnd();
      if (at && ready && atEnd && !this.composerOnly() && !this.nativeAgent() && this.active() && this.foreground() && !this.visibility.hidden() && !this.element.closest('[inert], [hidden]'))
        untracked(() => { void this.store.markSeen(); });
    });
    effect((cleanup) => {
      const usage = this.planUsage(), quota = this.modelQuota();
      if (!usage && !quota) return;
      this.foreground(); // Recheck local dates when the machine wakes or the window regains focus.
      let timer: ReturnType<typeof setTimeout>;
      const update = () => {
        const now = Date.now();
        this.usageTime.set(now);
        const next = nextUsageChange(usage, quota, now);
        if (next !== undefined) timer = setTimeout(update, Math.min(next - now, 2_147_483_647));
      };
      update();
      cleanup(() => clearTimeout(timer));
    });
    inject(DestroyRef).onDestroy(() => {
      this.copyRevision++;
      clearTimeout(this.copyTimer);
      this.presetFlow.dispose();
    });
  }
  async latest(): Promise<void> {
    const revision = this.store.viewRevision();
    if (!await this.store.refresh()) return;
    afterNextRender(() => {
      if (this.store.viewRevision() === revision) this.chat()?.scroll()?.scrollToEnd("instant");
    }, { injector: this.injector });
  }
  focusDecision(): void {
    this.chat()?.scroll()?.scrollToEnd();
    this.requestElement()?.nativeElement.focus({ preventScroll: true });
  }
  protected openParent(session: SessionAgentReference, event: Event): void {
    this.agentIntent({ target: { kind: 'session', session }, action: 'return', origin: agentControl(event) });
  }
  protected openDecision(session: SessionAgentReference, event: Event): void {
    this.agentIntent({ target: { kind: 'session', session }, action: 'answer', origin: agentControl(event) });
  }
  protected agentIntent(intent: AgentWorkIntent): void {
    if (intent.target.kind === 'native') {
      if (intent.action === 'stop') {
        const id = intent.target.agentId;
        const work = this.store.state()?.work?.running.find(row => row.agentId === id && row.stoppable);
        if (work && !this.archived() && !this.agentNavigationDisabled())
          void this.store.perform({ type: 'stop-background', id: work.id });
        return;
      }
      this.openNativeAgent(intent.target.agentId, intent.origin, intent.turnId);
      return;
    }
    if (intent.action === 'inspect') {
      const session = intent.target.session;
      this.inspect({ agentId: sessionInspectionKey(session), title: session.title ?? '', session }, intent.origin ?? null, intent.turnId);
      return;
    }
    const source = this.selection();
    if (!source || this.agentNavigationDisabled()) return;
    if (intent.action === 'stop') {
      void this.stopDelegate(source, intent.target.session);
      return;
    }
    this.agentSessionRequested.emit({ source, intent: { ...intent, target: intent.target } });
  }
  protected openNativeAgent(agentId: string, origin?: HTMLElement, turnId?: string): void {
    if (!this.nativeSidebar()) {
      this.inspect({ agentId, title: '' }, origin ?? null, turnId);
      return;
    }
    const source = this.selection();
    const card = turnId && this.exchanges().find(turn => turn.id === turnId)?.agentCards?.find(card =>
      card.target?.kind === 'native' && card.target.agentId === agentId);
    const agent = this.nativeAgents().find(agent => agent.agentId === agentId) || (card ? {
      agentId, title: card.title, status: card.status, detail: card.detail, selection: card.selection,
    } : undefined);
    if (source && agent && this.store.ownsSelection(source)) this.nativeAgentRequested.emit({ source, agent });
  }
  protected stopNativeAgent(): void {
    const agent = this.nativeAgent();
    if (agent) this.agentIntent({ target: { kind: 'native', agentId: agent.agentId }, action: 'stop' });
  }
  protected answerNativeAgent(): void {
    this.nativeAgentClosed.emit();
    afterNextRender(() => this.focusDecision(), { injector: this.injector });
  }
  private async stopDelegate(source: ChatSelection, session: SessionAgentReference): Promise<void> {
    const id = session.sessionId;
    const active = this.store.state()?.work?.sessions?.find(row => row.session.sessionId === id);
    if (this.archived() || !active || (active.status !== 'running' && active.status !== 'waiting') ||
        active.session.taskId !== source.taskId || this.stoppingAgents.has(id)) return;
    this.stoppingAgents.set(id, source);
    try {
      const result = await this.agentClient.command(source.scopeId, { taskId: source.taskId, sessionId: id, action: { type: 'stop' } });
      if (source !== this.selection()) return;
      if (result.ok) this.store.notice.set('Stop requested for ' + sessionAgentTitle(session));
      else if (ambiguousChatDelivery(result.error)) await this.store.refresh();
      else this.store.error.set(result.error.message);
    } finally {
      if (this.stoppingAgents.get(id) === source) this.stoppingAgents.delete(id);
    }
  }
  focusComposer(): void {
    this.composer()?.focusEditor();
  }
  /** Where reading goes on, without a control that Enter would press. */
  focusConversation(): void {
    this.chat()?.scroll()?.viewport().nativeElement.focus({ preventScroll: true });
  }
  openPromptEditor(itemId: string): void {
    if (!this.selection() || this.archived() || this.store.promptEditDisabledReason()) return;
    this.editingPrompt.set(itemId);
  }
  closePromptEditor(edited: boolean): void {
    this.editingPrompt.set(null);
    if (!edited) return;
    this.chat()?.scroll()?.scrollToEnd('instant');
    this.focusComposer();
  }
  submit(submission: ComposerSubmission): void {
    if (this.presetEditing() || this.closed() || this.settling()) return;
    const context = this.context();
    void this.store.submit(context ? { ...submission, text: context + '\n\n' + submission.text } : submission, text => {
      this.composer()?.writeDraft(text);
      if (!text && context === this.leadContext()) this.contextUsed.emit();
    });
  }
  queueAction(type: "steer-queued" | "cancel-queued", id: string): void {
    this.focusComposer();
    void this.store.perform({ type, id });
  }
  deliveryAction(type: 'send-again' | 'cancel-queued', id: string): void {
    this.focusComposer();
    void this.store.perform({ type, id });
  }
  /** Why messages wait although nothing runs. */
  protected readonly heldQueue = computed(() => {
    const held = this.store.state()?.queueHeld;
    // The first message offers to go on by itself, and that goes for everything behind it.
    if (!held || !this.store.queue().length || this.store.dispatching() || this.onHold()) return null;
    return held === 'stopped' ? 'the last turn was stopped' : held === 'failed' ? 'the last turn failed' : 'waiting for you';
  });
  /** Moving several times in a row does not wait for each move to be confirmed. */
  protected readonly queueDisabled = computed(() => this.store.offline() || this.store.sending() || this.store.confirmingLiveState() ||
    !!this.store.busy() && this.store.busy() !== 'reorder-queue');
  resumeQueue(): void {
    this.focusComposer();
    void this.store.perform({ type: 'resume-queue' });
  }
  continue(): void {
    const refused = this.refused();
    if (refused) { this.deliveryAction('send-again', refused.id); return; }
    if (this.onHold()) { this.resumeQueue(); return; }
    if (this.waitingToStart()) {
      this.firstMessageAction.emit();
      if (this.lost()) this.begun.set(null);
      return;
    }
    this.store.setDraft("Please continue.");
    this.focusComposer();
  }
  answer(answers: QuestionAnswers): void {
    const request = this.store.state()?.question;
    if (request)
      void this.store.perform({ type: "answer", id: request.id, answers });
  }
  async copy(text: string, code = false): Promise<void> {
    const revision = ++this.copyRevision;
    const identity = this.identity();
    try {
      await this.bridge.writeClipboardText(text);
      if (revision !== this.copyRevision || identity !== this.identity()) return;
      if (this.store.error() === copyFailureMessage) this.store.error.set('');
      this.store.notice.set("Copied");
      if (code) {
        clearTimeout(this.copyTimer);
        this.copiedCode.set(text);
        this.copyTimer = setTimeout(() => this.copiedCode.set(null), 2000);
      }
    } catch {
      if (revision !== this.copyRevision || identity !== this.identity()) return;
      this.store.error.set(copyFailureMessage);
    }
  }
  turnAction(intent: {
    readonly id: string;
    readonly action: TurnAction;
  }): void {
    if (intent.action === "copy")
      void this.copy(
        this.store.exchanges().find((exchange) => exchange.id === intent.id)
          ?.answer ?? "",
      );
  }
  openLink(value: string): void {
    const address = parseTaskArtefactLink(value);
    if (address) {
      const selection = this.selection();
      if (selection?.taskId === address.taskId && !this.store.offline()) {
        this.agentId.set(null);
        this.artefactRequested.emit({ ...selection, address });
      } else {
        this.store.error.set('Open the conversation’s task on its machine to view this artefact.');
      }
      return;
    }
    const terminal = taskTerminalLinkId(value);
    if (terminal) {
      const selection = this.selection();
      if (selection && !this.store.offline()) this.terminalRequested.emit({ ...selection, runId: terminal });
      return;
    }
    const runId = taskAppLinkId(value);
    if (runId) {
      const selection = this.selection();
      if (selection && !this.store.offline()) this.appRequested.emit({ ...selection, runId });
      return;
    }
    try {
      const url = new URL(value);
      if (
        (url.protocol === "https:" || url.protocol === "http:") &&
        !url.username &&
        !url.password
      )
        window.open(url.href, "_blank", "noopener,noreferrer");
    } catch {
      this.store.error.set("This link could not be opened.");
    }
  }
  review(turnId: string, path?: string): void {
    const selection = this.selection();
    if (selection) this.reviewRequested.emit({ ...selection, turnId, ...(path ? { path } : {}) });
  }
  openFileLink(path: string): void {
    const selection = this.selection();
    if (selection && !this.store.offline()) this.fileLinkRequested.emit({ ...selection, path });
  }
  openFile(path: string): void {
    this.store.notice.set(path);
    const turn = this.store.exchanges().filter(exchange => exchange.files?.some(file => file.path === path)).at(-1) ?? this.store.exchanges().at(-1);
    if (turn) this.review(turn.id, path);
  }
}
