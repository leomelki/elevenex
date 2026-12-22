import { requiresQueuedCommand } from '@elevenex/shared';
import { markSessionAgentTurn } from '../sessions/session-agent-message.js';
import {
  elevenexMcpUrl,
  SESSION_TOOL_INSTRUCTIONS,
} from '../mcp/session-tool-context.js';
import { setTimeout as delay } from 'node:timers/promises';
import type { OpenCodeClient, OpenCodeSteerReceipt, OpenCodeTurnSelection } from './opencode-client.js';
import { OpenCodeTranscriptStore } from './opencode-transcript-store.js';
import { OpenCodeSessionTree } from './opencode-session-tree.js';
import { canonicalizeAgentTool } from '../agent-runtime/agent-tool-normalization.js';
import { TurnChangesService, type TurnChangeCapture } from '../agent-runtime/turn-changes.service.js';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import type {
  Config,
  Event,
  Message,
  Part,
  PermissionRequest,
  QuestionRequest,
  Model,
} from '@opencode-ai/sdk/v2/client';
import type {
  AgentRuntimeProvider,
  AgentRuntimeProviderInfo,
  AgentImageInput,
  AgentPromptOptions,
  AgentForkConversationRequest,
  AgentLoginMode,
} from '../agent-runtime/agent-runtime.types.js';
import { QueuedPromptDispatches } from '../agent-runtime/queued-prompt-dispatches.js';
import type {
  ClaudeRuntimeStatePayload,
  ClaudeTranscriptItem,
  ClaudeMcpSnapshot,
} from '../claude-runtime/claude-runtime.types.js';
import {
  SessionsService,
  type AgentAutonomyMode,
} from '../sessions/sessions.service.js';
import { SettingsService } from '../settings/settings.service.js';
import { ClaudeHooksService } from '../claude-hooks/claude-hooks.service.js';
import { SessionTitleService } from '../session-title/session-title.service.js';
import { McpAgentTokenService } from '../mcp/identity/mcp-agent-token.service.js';
import { buildMetaAgentPrompt } from '../elevenex-agent/meta-agent-prompt.js';
import { resolveAgentStartupSelection } from '../agent-runtime/agent-model-defaults.js';
import { contextPercentage } from '../agent-runtime/context-usage.js';
import { OpenCodeServer } from './opencode-server.js';
import { OpenCodeCatalogService } from './opencode-catalog.service.js';
import { loadOpenCodeModels } from './opencode-model-catalog.js';
import {
  openCodeModel,
  openCodeMessageOutcome,
  openCodePartItems,
  openCodePermission,
  openCodeQuestion,
  openCodePermissionRules,
  openCodeChildAssignment,
  withoutChildAssignmentEcho,
} from './opencode-transcript.js';

interface RuntimeEntry {
  server: OpenCodeServer;
  client: OpenCodeClient | null;
  ready: Promise<RuntimeEntry>;
  controller: AbortController;
  turnController: AbortController | null;
  state: ClaudeRuntimeStatePayload;
  transcript: OpenCodeTranscriptStore;
  tree: OpenCodeSessionTree;
  historyLoaded: boolean;
  /** First-call assignments by child, with the parent transcript revision last searched. */
  childAssignments: Map<string, { revision: number; assignment?: string }>;
  permissions: PermissionRequest[];
  questions: QuestionRequest[];
  run: Promise<void> | null;
  changeCapture?: TurnChangeCapture;
  /** Confirms the dispatched prompt from the first native message it produces. */
  acknowledge?: () => void;
  turnSelection?: OpenCodeTurnSelection;
  steering: Set<Promise<void>>;
  steerReceipts: Set<OpenCodeSteerReceipt>;
  restoring: Promise<void> | null;
  idleTimer: NodeJS.Timeout | null;
  lastUsedAt: number;
  cwd: string;
  system?: string;
  models: Map<string, Model>;
  resources?: Awaited<ReturnType<NonNullable<OpenCodeClient['resources']>>>;
  agent?: string;
  interruptRequested: boolean;
}

/** Adapts OpenCode's native session API to the shared Elevenex conversation contract. */
@Injectable()
export class OpenCodeAgentRuntimeProvider
  extends EventEmitter
  implements AgentRuntimeProvider, OnModuleInit, OnModuleDestroy
{
  readonly info: AgentRuntimeProviderInfo = {
    id: 'opencode',
    displayName: 'OpenCode',
    permissionModes: [
      'default',
      'auto',
      'acceptEdits',
      'bypassPermissions',
      'dontAsk',
    ],
    capabilities: {
      mcp: true,
      subagents: true,
      permissions: true,
      userInput: true,
      multimodalPrompts: true,
      terminalFallback: false,
      rewindConversation: true,
    },
  };
  private readonly entries = new Map<number, RuntimeEntry>();
  private readonly rewinding = new Set<number>();
  private readonly starts = new Map<number, Promise<RuntimeEntry>>();
  private readonly states = new Map<number, ClaudeRuntimeStatePayload>();
  private readonly queuedDispatches = new QueuedPromptDispatches();
  /** Queues holding a message the user sent while the previous turn was stopping. */
  private readonly sentAfterStop = new WeakSet<ClaudeRuntimeStatePayload>();
  private readonly clients = new Map<number, number>();
  private readonly generations = new Map<number, number>();
  private readonly interruptions = new Map<number, number>();
  private readonly interrupts = new Map<number, Promise<void>>();
  private destroyed = false;
  private readonly selectionChanged = new Set<number>();

  constructor(
    private readonly sessions: SessionsService,
    private readonly settings: SettingsService,
    private readonly hooks: ClaudeHooksService,
    private readonly titles: SessionTitleService,
    private readonly catalog: OpenCodeCatalogService,
    private readonly tokens: McpAgentTokenService,
    @Optional() private readonly turnChanges?: TurnChangesService,
  ) {
    super();
  }

  onModuleInit(): void {
    this.catalog.on('auth_status', (status) =>
      this.emit('auth_status', status),
    );
    this.catalog.on('credentials_changed', () => {
      for (const [id, entry] of this.entries) if (!entry.run) this.stop(id);
    });
  }
  onModuleDestroy(): void {
    this.destroyed = true;
    for (const id of this.entries.keys()) this.stop(id);
  }
  getModelCatalog(refresh = false) {
    return this.catalog.getModelCatalog(refresh);
  }
  getAuthStatus() {
    return this.catalog.getAuthStatus();
  }
  startLogin(options: {
    mode: AgentLoginMode;
    apiKey?: string;
    oauthProvider?: string;
    apiKeyProvider?: string;
  }) {
    return this.catalog.startLogin(options);
  }
  cancelLogin() {
    return this.catalog.cancelLogin();
  }
  continueLogin(options: { code: string }) {
    return this.catalog.continueLogin(options);
  }

  private async state(
    sessionId: number,
    session?: Awaited<ReturnType<SessionsService['findOne']>>,
  ): Promise<ClaudeRuntimeStatePayload> {
    session ??= await this.sessions.findOne(sessionId);
    let state = this.states.get(sessionId);
    if (!state) {
      const catalog = await this.catalog.getModelCatalog();
      const defaults = resolveAgentStartupSelection(
        this.settings.getAgentProviderDefaults('opencode'),
        catalog.models,
        catalog.providerDefaultModelId,
        session.agentSelection?.provider === 'opencode' ? session.agentSelection : undefined,
      );
      state = {
        sessionId,
        claudeSessionId:
          session.opencodeSessionId && session.opencodeSessionId !== '-1'
            ? session.opencodeSessionId
            : null,
        ...defaults,
        fastMode: false,
        runPhase: 'idle',
        sessionState: 'idle',
        canInterrupt: false,
        permissionMode:
          session.surface === 'agent'
            ? session.agentAutonomyMode === 'full'
              ? 'bypassPermissions'
              : 'default'
            : 'default',
        planMode:
          session.planMode ??
          (session.surface === 'agent' && session.agentAutonomyMode === 'plan'),
        pendingPermissionRequest: null,
        pendingUserInputRequest: null,
        pendingPrompts: [],
        queuePaused: false,
        liveItems: [],
        lastError: null,
        availableModels: catalog.models,
        contextUsage: null,
        sessionMetadata: null,
        runtimeStatus: null,
        authStatus: null,
        rateLimit: null,
        notifications: [],
        hooks: [],
        recentHookEvents: [],
        tasks: [],
        taskLifecycle: [],
        subagents: [],
        latestToolProgress: null,
        latestToolSummary: null,
        latestApiRetry: null,
        latestPluginInstall: null,
        latestMemoryRecall: null,
        latestFilesPersisted: null,
        latestElicitationCompletion: null,
        latestPromptSuggestion: null,
        latestCompactBoundary: null,
        latestMirrorError: null,
        warmState: 'cold',
        lastWarmedAt: null,
        lastPromptTiming: null,
      };
      // A concurrent reader may have initialized this session while defaults were loaded.
      state = this.states.get(sessionId) ?? state;
      this.states.set(sessionId, state);
    }
    return state;
  }
  async getRuntimeState(sessionId: number, options?: { initialize?: boolean }) {
    const state = await this.state(sessionId);
    const [auth, catalog] = await Promise.all([
      this.catalog.getAuthStatus('chat'),
      this.catalog.getModelCatalog(),
    ]);
    state.authStatus = auth;
    if (auth.installed && options?.initialize !== false) await this.ensure(sessionId).catch(() => undefined);
    const entry = this.entries.get(sessionId);
    if (!entry) state.availableModels = catalog.models;
    else if (entry.models.size) {
      const projectAuth = { ...auth, authenticated: true };
      state.authStatus = projectAuth;
    }
    return {
      ...state, backgroundWork: this.backgroundWork(state), liveItems: [...state.liveItems],
      dispatchingPrompts: this.queuedDispatches.current(state),
    };
  }
  async getHistory(sessionId: number, options?: { changeDetails?: 'summary' }): Promise<ClaudeTranscriptItem[]> {
    const state = await this.state(sessionId);
    if (!state.claudeSessionId) return [];
    const entry = await this.ensure(sessionId);
    if (!entry.historyLoaded) await this.restore(entry);
    const history = this.history(entry);
    return this.turnChanges?.attachHistory(sessionId, 'opencode', state.claudeSessionId, history, options?.changeDetails) ?? history;
  }
  async getSnapshot(sessionId: number) {
    const history = await this.getHistory(sessionId);
    return { ...(await this.getRuntimeState(sessionId)), history };
  }
  private history(entry: RuntimeEntry): ClaudeTranscriptItem[] {
    return entry.transcript.history();
  }

  private ensure(sessionId: number): Promise<RuntimeEntry> {
    const pending = this.starts.get(sessionId);
    if (pending) return pending;
    const existing = this.entries.get(sessionId);
    if (existing) {
      existing.lastUsedAt = Date.now();
      return existing.ready;
    }
    const generation = this.generations.get(sessionId) ?? 0;
    const starting = this.create(sessionId, generation).finally(() => {
      if (this.starts.get(sessionId) === starting)
        this.starts.delete(sessionId);
    });
    this.starts.set(sessionId, starting);
    return starting;
  }
  private async create(
    sessionId: number,
    generation: number,
  ): Promise<RuntimeEntry> {
    const [session, state] = await Promise.all([
      this.sessions.findOne(sessionId),
      this.state(sessionId),
    ]);
    const token = await this.tokens.ensureToken(sessionId);
    const config: Config = {
      mcp: {
        elevenex: {
          type: 'remote',
          url: elevenexMcpUrl(),
          headers: { Authorization: `Bearer ${token}` },
          oauth: false,
        },
      },
    };
    const system =
      session.surface === 'agent'
        ? buildMetaAgentPrompt(session.agentAutonomyMode)
        : SESSION_TOOL_INSTRUCTIONS;
    if (this.destroyed || (this.generations.get(sessionId) ?? 0) !== generation)
      throw new Error('OpenCode session closed during startup.');
    const server = new OpenCodeServer({ cwd: session.worktreePath, config });
    const entry: RuntimeEntry = {
      server,
      client: null,
      ready: null!,
      controller: new AbortController(),
      turnController: null,
      state,
      transcript: new OpenCodeTranscriptStore(),
      tree: new OpenCodeSessionTree(),
      historyLoaded: false,
      childAssignments: new Map(),
      permissions: [],
      questions: [],
      run: null,
      steering: new Set(),
      steerReceipts: new Set(),
      restoring: null,
      idleTimer: null,
      lastUsedAt: Date.now(),
      cwd: session.worktreePath,
      system,
      models: new Map(),
      interruptRequested: false,
    };
    this.entries.set(sessionId, entry);
    server.on('failure', (error: Error) => {
      if (this.entries.get(sessionId) === entry) {
        this.fail(entry, error);
        this.stop(sessionId);
      }
    });
    entry.ready = (async () => {
      entry.client = await server.start();
      if (entry.controller.signal.aborted)
        throw new Error('OpenCode session closed.');
      const [loaded, resources, commands, health] = await Promise.all([
        loadOpenCodeModels(entry.client),
        entry.client.resources?.(),
        entry.client.command.list(),
        entry.client.global.health(),
      ]);
      entry.models = loaded.models;
      entry.resources = resources;
      entry.agent = resources?.defaultAgent;
      state.availableModels = loaded.catalog.models;
      const selection = session.agentSelection?.provider === 'opencode' ? session.agentSelection : undefined;
      if (!state.claudeSessionId && !this.selectionChanged.has(sessionId))
        Object.assign(
          state,
          resolveAgentStartupSelection(
            this.settings.getAgentProviderDefaults('opencode'),
            loaded.catalog.models,
            loaded.catalog.providerDefaultModelId,
            selection,
          ),
        );
      if (
        state.claudeSessionId &&
        entry.client.selection &&
        !this.selectionChanged.has(sessionId)
      ) {
        const selected = await entry.client.selection(state.claudeSessionId);
        if (!this.selectionChanged.has(sessionId)) {
          state.selectedModel = selection?.model === undefined ? selected.model : selection.model;
          state.reasoningEffort = selection?.reasoningEffort === undefined
            ? selected.variant
            : selection.reasoningEffort;
        }
        entry.agent = selected.agent ?? entry.agent;
      }
      state.sessionMetadata = {
        cwd: entry.cwd,
        model: state.selectedModel ?? '',
        permissionMode: state.permissionMode ?? 'default',
        claudeCodeVersion: health.data?.version ?? '',
        outputStyle: '',
        apiKeySource: 'OpenCode',
        tools: [],
        slashCommands: (commands.data ?? []).map((command) => command.name),
        skills: resources?.skills.map((skill) => skill.name) ?? [],
        agents: resources?.agents.map((agent) => agent.name) ?? [],
        fastModeState: null,
        mcpServers: [],
        plugins: [],
      };
      state.warmState = 'warm';
      state.lastWarmedAt = new Date().toISOString();
      // Establish the live-only subscription before fetching history or starting a turn.
      const stream = await this.subscribe(entry);
      void this.events(entry, stream);
      if (state.claudeSessionId) await this.restore(entry);
      this.scheduleIdle(sessionId);
      this.emitState(entry);
      return entry;
    })().catch((error) => {
      if (this.entries.get(sessionId) === entry) this.stop(sessionId);
      throw error;
    });
    return entry.ready;
  }

  private restore(entry: RuntimeEntry, recoverRuntime = true): Promise<void> {
    if (entry.restoring) return entry.restoring;
    if (!entry.state.claudeSessionId) return Promise.resolve();
    entry.restoring = (async () => {
      const sessionID = entry.state.claudeSessionId!;
      const before = entry.transcript.snapshot();
      const beforePermissions = entry.permissions;
      const beforeQuestions = entry.questions;
      const [messages, session, permissions, questions, statuses] =
        await Promise.all([
          entry.client!.session.messages({ sessionID }),
          entry.client!.session.get({ sessionID }),
          recoverRuntime ? entry.client!.permission.list() : undefined,
          recoverRuntime ? entry.client!.question.list() : undefined,
          recoverRuntime ? entry.client!.session.status() : undefined,
          recoverRuntime
            ? entry.tree.restore(
                sessionID,
                entry.client!,
                entry.controller.signal,
              )
            : undefined,
        ]);
      if (entry.controller.signal.aborted) return;
      const streaming = !!entry.run || (recoverRuntime && statuses?.data?.[sessionID]?.type === 'busy');
      entry.transcript.reconcile(
        messages.data ?? [],
        before,
        session.data?.revert?.messageID,
        streaming ? new Set(entry.state.liveItems.flatMap(item => item.sourceMessageId ?? [])) : undefined,
      );
      entry.historyLoaded = true;
      if (recoverRuntime) this.syncSubagents(entry, statuses?.data);
      const latestAssistant = entry.transcript
        .orderedMessages()
        .findLast((message) => message.role === 'assistant');
      if (latestAssistant?.role === 'assistant')
        entry.state.contextUsage = this.contextUsage(entry, latestAssistant);
      if (
        !entry.client!.selection &&
        (entry.run || statuses?.data?.[sessionID]?.type === 'busy')
      ) {
        const latestUser = entry.transcript
          .orderedMessages()
          .findLast((message) => message.role === 'user');
        if (latestUser?.role === 'user')
          await this.syncNativeAgent(entry, latestUser.agent);
      }
      if (permissions && entry.permissions === beforePermissions)
        entry.permissions = (permissions.data ?? []).filter((request) =>
          this.owns(entry, request.sessionID),
        );
      if (questions && entry.questions === beforeQuestions)
        entry.questions = (questions.data ?? []).filter((request) =>
          this.owns(entry, request.sessionID),
        );
      if (
        !entry.run &&
        statuses &&
        !entry.interruptRequested &&
        !this.interrupts.has(entry.state.sessionId)
      ) {
        const active = statuses.data?.[sessionID]?.type;
        entry.state.canInterrupt = !!active && active !== 'idle';
        if (entry.state.runPhase !== 'error')
          entry.state.runPhase = entry.state.canInterrupt ? 'running' : 'idle';
      }
      // Publish recovered content to existing clients before their live state is refreshed.
      entry.state.liveItems = entry.transcript.refreshLiveItems(
        entry.state.liveItems,
      );
      this.emitHistory(entry);
      this.syncRequests(entry);
    })().finally(() => {
      entry.restoring = null;
    });
    return entry.restoring;
  }

  private owns(entry: RuntimeEntry, sessionID: string): boolean {
    return entry.tree.owns(entry.state.claudeSessionId, sessionID);
  }
  private async resolveOwnership(
    entry: RuntimeEntry,
    sessionID: string,
  ): Promise<boolean> {
    return entry.tree.resolve(
      entry.state.claudeSessionId,
      sessionID,
      entry.client!,
      entry.controller.signal,
    );
  }
  private syncSubagents(
    entry: RuntimeEntry,
    statuses?: Record<string, { type: string }>,
  ): void {
    const previous = new Map(
      entry.state.subagents.map((agent) => [agent.agentId, agent]),
    );
    entry.state.subagents = entry.state.claudeSessionId
      ? entry.tree.descendants(entry.state.claudeSessionId).map(child => {
          const old = previous.get(child.id);
          const active = statuses ? !!statuses[child.id] && statuses[child.id].type !== 'idle' : old?.status !== 'stopped';
          const timestamp = old?.timestamp ?? new Date(child.time.created).toISOString();
            return { ...old, agentId: child.id, agentType: old?.taskTitle ? old.agentType : child.title,
            status: active ? 'started' as const : 'stopped' as const,
            executionStatus: active ? old?.executionStatus === 'waiting' ? 'waiting' as const : 'running' as const : old?.status === 'stopped' ? old.executionStatus ?? 'completed' as const : 'completed' as const,
            startedAt: old?.startedAt ?? timestamp,
            timestamp: !active && old?.status !== 'stopped' ? new Date().toISOString() : timestamp,
            ...(!active ? { completedAt: old?.completedAt ?? new Date().toISOString() } : { completedAt: undefined }),
            canStop: active,
          };
        }) : [];
  }
  private backgroundWork(state: ClaudeRuntimeStatePayload) {
    return state.subagents.filter(agent => agent.status === 'started').map(agent => ({
      id: `subagent:${agent.agentId}`, kind: 'subagent' as const,
      label: agent.displayName ?? agent.agentType, detail: agent.lastAssistantMessage,
      startedAt: agent.startedAt ?? agent.timestamp, updatedAt: agent.timestamp,
    }));
  }

  private emitHistory(entry: RuntimeEntry): void {
    this.emit('event', {
      type: 'history_snapshot',
      payload: {
        sessionId: entry.state.sessionId,
        history: this.history(entry),
      },
    });
  }
  private async syncNativeAgent(
    entry: RuntimeEntry,
    agent: string,
  ): Promise<void> {
    entry.agent = agent;
    const enabled = agent === 'plan';
    if (entry.state.planMode === enabled) return;
    entry.state.planMode = enabled;
    await this.sessions.updatePlanMode(entry.state.sessionId, enabled);
    if (!entry.controller.signal.aborted) this.emitState(entry);
  }

  private contextUsage(
    entry: RuntimeEntry,
    message: Message & { role: 'assistant' },
  ) {
    const model = entry.models.get(`${message.providerID}/${message.modelID}`);
    const tokens = message.tokens;
    const totalTokens =
      tokens.input + tokens.output + tokens.cache.read + tokens.cache.write;
    return {
      model: `${message.providerID}/${message.modelID}`,
      totalTokens,
      maxTokens: model?.limit.context ?? 0,
      percentage:
        contextPercentage(totalTokens, model?.limit.context ?? 0) ?? 0,
      inputTokens: tokens.input,
      outputTokens: tokens.output,
      cacheReadInputTokens: tokens.cache.read,
      cacheCreationInputTokens: tokens.cache.write,
      memoryFiles: [],
      mcpTools: [],
    };
  }
  private async subscribe(entry: RuntimeEntry): Promise<AsyncIterable<Event>> {
    const subscription = await entry.client!.event.subscribe(
      {},
      { signal: entry.controller.signal },
    );
    const iterator = subscription.stream[Symbol.asyncIterator]();
    const first = await iterator.next();
    if (first.done) throw new Error('OpenCode event stream could not connect.');
    if (first.value.type !== 'server.connected')
      await this.handleEvent(entry, first.value);
    return { [Symbol.asyncIterator]: () => iterator };
  }
  private async events(
    entry: RuntimeEntry,
    initial: AsyncIterable<Event>,
  ): Promise<void> {
    let stream: AsyncIterable<Event> | null = initial;
    let failures = 0;
    while (!entry.controller.signal.aborted) {
      try {
        if (!stream) {
          stream = await this.subscribe(entry);
          await this.restore(entry);
        }
        for await (const event of stream) {
          if (entry.controller.signal.aborted) return;
          if (event.type !== 'server.connected') failures = 0;
          await this.handleEvent(entry, event);
        }
        throw new Error('OpenCode event connection closed.');
      } catch (error) {
        if (entry.controller.signal.aborted) return;
        if (++failures > 3) {
          this.fail(entry, error);
          this.stop(entry.state.sessionId);
          return;
        }
        stream = null;
        await new Promise<void>((resolve) => {
          const signal = entry.controller.signal;
          const done = () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', done);
            resolve();
          };
          const timer = setTimeout(done, 500 * 2 ** (failures - 1));
          signal.addEventListener('abort', done, { once: true });
        });
      }
    }
  }
  private async handleEvent(entry: RuntimeEntry, event: Event): Promise<void> {
    const state = entry.state;
    switch (event.type) {
      case 'session.created':
      case 'session.updated': {
        const session = event.properties.info;
        if (
          session.id === state.claudeSessionId &&
          'agent' in session &&
          typeof session.agent === 'string'
        ) {
          await this.syncNativeAgent(entry, session.agent);
        }
        if (session.parentID && this.owns(entry, session.parentID)) {
          entry.tree.track(session);
          this.syncSubagents(entry);
          this.emitState(entry);
        }

        break;
      }
      case 'message.updated': {
        const message = event.properties.info;
        if (message.sessionID !== state.claudeSessionId) {
          const agent = state.subagents.find(agent => agent.agentId === message.sessionID);
          if (agent && message.role === 'assistant') {
            agent.model = `${message.providerID}/${message.modelID}`;
            agent.contextUsage = this.contextUsage(entry, message);
            this.emitState(entry);
          }
          break;
        }
        // OpenCode answers a prompt only after its whole turn. The session was
        // idle at dispatch, so its next new message proves the prompt arrived.
        if (entry.acknowledge && !entry.transcript.messages.has(message.id)) entry.acknowledge();
        for (const part of entry.transcript.putMessage(message))
          this.emitPart(entry, part);
        // V1 changes primary agents through user messages, including native plan_exit.
        if (message.role === 'user' && !entry.client!.selection)
          await this.syncNativeAgent(entry, message.agent);
        if (message.role === 'assistant') {
          state.contextUsage = this.contextUsage(entry, message);
          const outcome = openCodeMessageOutcome(message);
          if (outcome) this.emitTranscriptItem(entry, outcome);
          this.emitState(entry);
        }
        break;
      }
      case 'message.part.updated': {
        const part = event.properties.part;
        if (part.sessionID !== state.claudeSessionId) {
          const agent = state.subagents.find(agent => agent.agentId === part.sessionID);
          if (agent) {
            if (part.type === 'text') agent.lastAssistantMessage = part.text.slice(0, 240);
            else if (part.type === 'tool') agent.lastToolName = part.tool;
            this.emitState(entry);
          }
          break;
        }
        if (this.turnChanges && part.type === 'tool' && part.state.status !== 'pending') {
          const capture = this.turnChanges.forSession(state.sessionId, 'opencode');
          if (capture && part.state.time.start >= Date.parse(capture.startedAt)) {
            const tool = canonicalizeAgentTool(part.tool, part.state.input);
            this.turnChanges.openCodeTool(capture, part.callID, tool.toolDisplayName, tool.toolKind,
              part.state.status, tool.toolInput, part.state.metadata, part.messageID);
          }
        }
        entry.transcript.putPart(part);
        this.emitPart(entry, part);
        break;
      }
      case 'message.part.delta': {
        const { partID, sessionID, delta, field } = event.properties;
        if (sessionID !== state.claudeSessionId || field !== 'text') break;
        const part = entry.transcript.parts.get(partID);
        if (part?.type === 'text' || part?.type === 'reasoning') {
          const updated = entry.transcript.appendDelta(partID, delta);
          if (!state.liveItems.some(item => item.id === partID)) {
            if (updated) this.emitPart(entry, updated);
            break;
          }
          state.liveItems = state.liveItems.map((item) =>
            item.id === partID
              ? { ...item, content: (item.content ?? '') + delta }
              : item,
          );
          this.emit('event', {
            type:
              part.type === 'reasoning' ? 'thinking_delta' : 'message_delta',
            payload: { sessionId: state.sessionId, itemId: partID, delta },
          });
        } else {
          // A live-only connection can miss a part's start; recover its native baseline.
          void this.restore(entry).catch((error) => this.fail(entry, error));
        }

        break;
      }
      case 'permission.asked':
        if (await this.resolveOwnership(entry, event.properties.sessionID)) {
          this.syncSubagents(entry);
          entry.permissions = [
            ...entry.permissions.filter(
              (request) => request.id !== event.properties.id,
            ),
            event.properties,
          ];
          this.syncRequests(entry);
        }
        break;
      case 'permission.replied':
        if (
          !entry.permissions.some(
            (request) => request.id === event.properties.requestID,
          )
        )
          break;
        entry.permissions = entry.permissions.filter(
          (request) => request.id !== event.properties.requestID,
        );
        this.syncRequests(entry);
        break;
      case 'question.asked':
        if (await this.resolveOwnership(entry, event.properties.sessionID)) {
          this.syncSubagents(entry);
          entry.questions = [
            ...entry.questions.filter(
              (request) => request.id !== event.properties.id,
            ),
            event.properties,
          ];
          this.syncRequests(entry);
        }
        break;
      case 'question.replied':
      case 'question.rejected':
        if (
          !entry.questions.some(
            (request) => request.id === event.properties.requestID,
          )
        )
          break;
        entry.questions = entry.questions.filter(
          (request) => request.id !== event.properties.requestID,
        );
        this.syncRequests(entry);
        break;
      case 'session.status': {
        const { sessionID, status } = event.properties;
        if (sessionID !== state.claudeSessionId) {
          const agent = state.subagents.find(
            (item) => item.agentId === sessionID,
          );
          if (agent) {
            agent.status = status.type === 'idle' ? 'stopped' : 'started';
            agent.executionStatus = status.type === 'idle'
              ? agent.executionStatus === 'error' ? 'error'
                : agent.stoppedByUser || agent.executionStatus === 'interrupted' ? 'interrupted' : 'completed'
              : 'running';
            if (status.type !== 'idle') agent.stoppedByUser = false;
            agent.canStop = status.type !== 'idle';
            agent.timestamp = new Date().toISOString();
            if (status.type === 'idle') agent.completedAt = agent.timestamp;
            else agent.completedAt = undefined;
            this.emitState(entry);
          }
          break;
        }
        if (status.type !== 'retry') state.latestApiRetry = null;
        if (status.type === 'retry') {
          state.latestApiRetry = {
            attempt: status.attempt,
            maxRetries: 0,
            retryDelayMs: Math.max(0, status.next - Date.now()),
            errorStatus: null,
            error: status.message,
            timestamp: new Date().toISOString(),
          };
        }
        if (
          !entry.run &&
          !entry.interruptRequested &&
          !this.interrupts.has(state.sessionId)
        ) {
          state.canInterrupt = status.type !== 'idle';
          if (state.runPhase !== 'error')
            state.runPhase = state.canInterrupt ? 'running' : 'idle';
        }
        this.emitState(entry);
        if (status.type === 'idle' && !entry.run) {
          // A turn the server ran by itself counts as use: restart the countdown.
          entry.lastUsedAt = Date.now();
          this.scheduleIdle(state.sessionId);
          if (!state.queuePaused)
            void this.drain(state.sessionId).catch((error) =>
              this.fail(entry, error),
            );
        }
        break;
      }
      case 'session.error': {
        const child = state.subagents.find(agent => agent.agentId === event.properties.sessionID);
        if (child && event.properties.error) {
          child.status = 'stopped';
          child.executionStatus = event.properties.error.name === 'MessageAbortedError' ? 'interrupted' : 'error';
          child.canStop = false;
          child.timestamp = new Date().toISOString(); child.completedAt = child.timestamp;
          this.emitState(entry);
          break;
        }
        if (
          event.properties.sessionID === state.claudeSessionId &&
          event.properties.error?.name !== 'MessageAbortedError'
        )
          this.fail(entry, new Error(JSON.stringify(event.properties.error)));
        break;
      }
      case 'session.compacted':
        if (event.properties.sessionID === state.claudeSessionId) {
          state.runtimeStatus = { status: null, compactResult: 'success' };
          state.notifications = [...state.notifications.filter(note => note.key !== 'compaction'), { key: 'compaction', text: 'Context compacted', priority: 'low' as const, timestamp: new Date().toISOString() }].slice(-8);
          this.emitState(entry);
          void this.restore(entry, false).catch(() => undefined);
        }
        break;
      case 'server.connected':
        if (state.claudeSessionId)
          void this.restore(entry).catch((error) => this.fail(entry, error));
        break;
      default:
        break;
    }
  }
  private emitPart(entry: RuntimeEntry, part: Part): void {
    let settled = false;
    for (const item of entry.transcript.partItems(part)) {
      this.emitTranscriptItem(entry, item);
      const result = item.nativeTask;
      if (!result) continue;
      const agent = entry.state.subagents.find(child => child.agentId === result.agentId);
      if (!agent) continue;
      if (item.kind === 'tool_use' && item.toolUseId && agent.parentToolUseId !== item.toolUseId) {
        agent.parentToolUseId = item.toolUseId;
        if (part.type === 'tool') {
          const input = part.state.input;
          if (typeof input.prompt === 'string') agent.prompt = input.prompt;
          if (typeof input.description === 'string') agent.taskTitle = input.description;
          const role = input.agent ?? input.subagent_type;
          if (typeof role === 'string') agent.agentType = role;
        }
        settled = true;
      }
      if (item.kind !== 'system' || !result.status || result.status === 'running') continue;
      const outcome = result.status === 'stopped' ? 'interrupted' : result.status;
      if (agent.status === 'stopped' && agent.executionStatus === outcome &&
          (!result.detail || agent.lastAssistantMessage === result.detail)) continue;
      agent.status = 'stopped';
      agent.executionStatus = outcome;
      agent.lastAssistantMessage = result.detail ?? agent.lastAssistantMessage;
      agent.completedAt = item.timestamp;
      agent.canStop = false;
      settled = true;
    }
    if (settled) this.emitState(entry);
  }

  private emitTranscriptItem(entry: RuntimeEntry, item: ClaudeTranscriptItem): void {
    const { state } = entry;
    const index = state.liveItems.findIndex(existing => existing.id === item.id);
    state.liveItems = index < 0 ? [...state.liveItems, item] : state.liveItems.with(index, item);
    this.emit('event', {
      type: item.kind === 'tool_use' ? 'tool_use' :
        item.kind === 'tool_result' ? 'tool_result' :
          item.kind === 'thinking' ? 'thinking_start' : 'message_start',
      payload: { sessionId: state.sessionId, item },
    });
  }
  private syncRequests(entry: RuntimeEntry): void {
    entry.state.pendingPermissionRequest = entry.permissions[0]
      ? openCodePermission(entry.permissions[0])
      : null;
    entry.state.pendingUserInputRequest = entry.questions[0]
      ? openCodeQuestion(entry.questions[0])
      : null;
    if (
      (entry.run || entry.state.canInterrupt) &&
      entry.state.runPhase !== 'error'
    )
      entry.state.runPhase =
        entry.permissions.length || entry.questions.length
          ? 'waiting'
          : 'running';
    this.emitState(entry);
  }
  private emitState(entry: RuntimeEntry): void {
    const state = entry.state;
    for (const agent of state.subagents) {
      if (agent.status !== 'started') continue;
      const waiting = entry.permissions.some(request => request.sessionID === agent.agentId) || entry.questions.some(request => request.sessionID === agent.agentId);
      if (waiting) agent.executionStatus = 'waiting';
      else if (agent.executionStatus === 'waiting') agent.executionStatus = 'running';
    }
    state.backgroundWork = this.backgroundWork(state);
    state.sessionState =
      state.runPhase === 'waiting'
        ? 'requires_action'
        : state.runPhase === 'running'
          ? 'running'
          : 'idle';
    this.hooks.updateRuntimeActivity(state.sessionId, {
      activityStatus: state.runPhase === 'error' ? 'idle' : state.runPhase,
      actionKind: state.pendingPermissionRequest
        ? 'permission'
        : state.pendingUserInputRequest
          ? 'user_input'
          : null,
      actionLabel: state.pendingPermissionRequest
        ? 'Approval needed'
        : state.pendingUserInputRequest
          ? 'Input needed'
          : null,
      backgroundActive: state.backgroundWork.length > 0,
    }, { authoritative: true, provider: 'opencode' });
    this.emit('event', {
      type: 'runtime_snapshot',
      payload: {
        ...state,
        liveItems: [...state.liveItems],
        dispatchingPrompts: this.queuedDispatches.current(state),
      },
    });
  }
  private fail(entry: RuntimeEntry, error: unknown): void {
    entry.state.lastError =
      error instanceof Error ? error.message : String(error);
    entry.state.runPhase = 'error';
    entry.state.canInterrupt = false;
    entry.state.queuePaused = entry.state.pendingPrompts.length > 0;
    this.emit('event', {
      type: 'error',
      payload: {
        sessionId: entry.state.sessionId,
        message: entry.state.lastError,
      },
    });
    this.emitState(entry);
  }

  async submitPrompt(
    sessionId: number,
    prompt: string,
    titlePrompt?: string,
    images?: AgentImageInput[],
    options?: AgentPromptOptions,
  ): Promise<void> {
    this.assertNotRewinding(sessionId);
    if (!prompt.trim() && !images?.length)
      throw new BadRequestException('Prompt must not be empty.');
    const state = await this.state(sessionId);
    this.assertNotRewinding(sessionId);
    if (
      this.entries.get(sessionId)?.interruptRequested &&
      state.runPhase === 'error'
    )
      throw new ConflictException(
        'OpenCode has not confirmed that the previous turn stopped. Retry stopping it before continuing.',
      );
    const active = this.entries.get(sessionId);
    if (
      options?.preferSteering &&
      !requiresQueuedCommand(this.info.id, prompt) &&
      !options.queue &&
      !images?.length &&
      active?.run &&
      active.client?.steerPrompt &&
      active.turnSelection &&
      state.claudeSessionId &&
      !active.interruptRequested &&
      !active.controller.signal.aborted &&
      !state.queuePaused &&
      (options.requireSteering || !state.pendingPrompts.length) &&
      !this.interrupts.has(sessionId)
    ) {
      options.beforeDispatch?.('steered');
      await this.steerActivePrompt(active, state.claudeSessionId, prompt);
      options.onAccepted?.('steered');
      return;
    }
    if (options?.requireSteering)
      throw new ConflictException('No active turn can accept live steering.');
    if (
      state.canInterrupt ||
      state.queuePaused ||
      this.interrupts.has(sessionId) ||
      active?.run
    ) {
      options?.beforeDispatch?.('queued');
      state.pendingPrompts = [
        ...state.pendingPrompts,
        {
          id: randomUUID(),
          prompt,
          queuedAt: new Date().toISOString(),
          ...(options?.agentMessage ? { agentMessage: true as const } : {}),
          ...(images?.length ? { images } : {}),
        },
      ];
      if (state.runPhase === 'error') state.queuePaused = true;
      else if (this.interrupts.has(sessionId) || this.entries.get(sessionId)?.interruptRequested) {
        // Stop holds earlier and automatic messages. One the user sends after
        // pressing Stop is their next instruction, so it follows the stopped turn.
        if (options?.human && !state.queuePaused) this.sentAfterStop.add(state);
        else state.queuePaused = true;
      }
      this.emit('event', { type: 'run_state', payload: state });
      options?.onAccepted?.('queued');
      return;
    }
    state.canInterrupt = true;
    state.runPhase = 'running';
    state.lastError = null;
    this.emit('event', { type: 'run_state', payload: state });
    const interruption = this.interruptions.get(sessionId) ?? 0;
    let entry: RuntimeEntry;
    try {
      entry = await this.ensure(sessionId);
    } catch (error) {
      state.canInterrupt = false;
      state.runPhase = 'error';
      state.lastError = String(error);
      this.emit('event', { type: 'run_state', payload: state });
      throw error;
    }
    if (
      entry.controller.signal.aborted ||
      state.queuePaused ||
      (this.interruptions.get(sessionId) ?? 0) !== interruption
    ) {
      state.canInterrupt = false;
      state.runPhase = 'idle';
      this.emitState(entry);
      return;
    }
    entry.interruptRequested = false;
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.state.liveItems = [];
    this.emitState(entry);
    const turnController = new AbortController();
    entry.turnController = turnController;
    const signal = AbortSignal.any([
      entry.controller.signal,
      turnController.signal,
    ]);
    let acknowledge!: () => void;
    const receipt = options?.beforeDispatch ? new Promise<void>(resolve => { acknowledge = resolve; }) : undefined;
    entry.run = this.run(entry, signal, markSessionAgentTurn(prompt, options?.agentMessage), titlePrompt, images, options?.beforeDispatch ? {
      beforeDispatch: options.beforeDispatch,
      acknowledge: () => { options.onAccepted?.('running'); acknowledge(); },
    } : undefined).finally(
      () => {
        this.queuedDispatches.clear(state);
        entry.run = null;
        entry.acknowledge = undefined;
        // Diffing a large checkout can take far longer than the turn. It must
        // not hold the session or the next message.
        const capture = entry.changeCapture;
        entry.changeCapture = undefined;
        void this.publishTurnChanges(entry, capture);
        entry.turnSelection = undefined;
        entry.steerReceipts.clear();
        if (entry.turnController === turnController)
          entry.turnController = null;
        if (entry.controller.signal.aborted) return;
        // Stop owns the terminal state until native interruption is confirmed.
        if (!entry.interruptRequested) {
          state.canInterrupt = false;
          if (state.runPhase !== 'error') state.runPhase = 'idle';
        }
        entry.permissions = [];
        entry.questions = [];
        state.pendingPermissionRequest = null;
        state.pendingUserInputRequest = null;
        this.emitState(entry);
        this.scheduleIdle(sessionId);
        if (!state.queuePaused)
          void this.drain(sessionId).catch((error) => this.fail(entry, error));
      },
    );
    void entry.run.catch((error) => {
      if (!entry.controller.signal.aborted) this.fail(entry, error);
    });
    if (receipt) await Promise.race([receipt, entry.run]);
    else options?.onAccepted?.('running');
  }
  private async steerActivePrompt(entry: RuntimeEntry, nativeId: string, prompt: string): Promise<void> {
    const { client, turnController, turnSelection } = entry;
    if (!client?.steerPrompt || !turnController || !turnSelection)
      throw new ConflictException('No active OpenCode turn can accept live steering.');
    // Preserve the active prompt's model, variant and mode, even if the user
    // has already selected new settings for the next turn.
    const signal = AbortSignal.any([entry.controller.signal, turnController.signal]);
    const send = client.steerPrompt(nativeId, prompt, turnSelection, { signal })
      .then(receipt => {
        if (receipt && entry.turnController === turnController && !signal.aborted)
          entry.steerReceipts.add(receipt);
      });
    entry.steering.add(send);
    try {
      await send;
    } finally {
      entry.steering.delete(send);
    }
  }

  private async settleSteers(entry: RuntimeEntry, nativeId: string, signal: AbortSignal): Promise<void> {
    // V1's blocking prompt can return while the separately admitted input is
    // still generating. Keep one owner for the transcript and local queue.
    let deadline = Date.now() + 5_000;
    let observedReceipt = false;
    for (;;) {
      if (entry.steering.size) {
        await Promise.allSettled(entry.steering);
        deadline = Date.now() + 5_000;
      }
      if (signal.aborted || (!observedReceipt && !entry.steerReceipts.size && !entry.steering.size)) {
        entry.turnSelection = undefined;
        return;
      }
      if (entry.steering.size) continue;
      const status = await entry.client!.session.status({}, { signal });
      if (entry.steering.size) continue;
      const phase = status.data?.[nativeId]?.type;
      if (!phase || phase === 'idle') {
        for (const receipt of entry.steerReceipts) {
          if (await receipt(signal)) {
            entry.steerReceipts.delete(receipt);
            observedReceipt = true;
          }
        }
        if (!entry.steerReceipts.size) {
          // A receipt can appear between the status read and lookup.
          const confirmed = await entry.client!.session.status({}, { signal });
          const currentPhase = confirmed.data?.[nativeId]?.type;
          if ((!currentPhase || currentPhase === 'idle') && !entry.steering.size && !entry.steerReceipts.size) {
            entry.turnSelection = undefined;
            return;
          }
        } else if (Date.now() >= deadline) {
          throw new ConflictException('OpenCode did not confirm delivery of the steered prompt.');
        }
      }
      await delay(500, undefined, { signal });
    }
  }

  private async run(
    entry: RuntimeEntry,
    signal: AbortSignal,
    prompt: string,
    titlePrompt?: string,
    images?: AgentImageInput[],
    delivery?: { readonly beforeDispatch: () => void; readonly acknowledge: () => void },
  ): Promise<void> {
    const state = entry.state;
    const client = entry.client!;
    const sessionContext = this.turnChanges
      ? await this.sessions.findOne(state.sessionId)
      : undefined;
    entry.changeCapture = sessionContext
      ? await this.turnChanges?.begin(
          state.sessionId,
          'opencode',
          sessionContext.worktreePath,
        )
      : undefined;
    let acknowledged = false;
    const acknowledge = () => {
      entry.acknowledge = undefined;
      if (acknowledged) return;
      acknowledged = true;
      delivery?.acknowledge();
    };
    try {
      if (!state.claudeSessionId) {
        const session = (
          await client.session.create({
            permission: openCodePermissionRules(state.permissionMode),
          })
        ).data!;
        state.claudeSessionId = session.id;
        await this.sessions.updateOpenCodeSessionId(
          state.sessionId,
          session.id,
        );
        this.emit('event', {
          type: 'session_created',
          payload: { sessionId: state.sessionId, claudeSessionId: session.id },
        });
        void this.generateTitle(entry, titlePrompt ?? prompt);
      }
      if (signal.aborted) return;
      const model = openCodeModel(state.selectedModel);
      if (
        images?.length &&
        state.selectedModel &&
        entry.models.get(state.selectedModel)?.capabilities.input.image ===
          false
      )
        throw new BadRequestException(
          'This OpenCode model does not support images. Choose a vision model.',
        );
      const parts = (images ?? []).map((image) => ({
        type: 'file' as const,
        mime: image.mediaType,
        url: `data:${image.mediaType};base64,${image.data}`,
      }));
      const command = prompt.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/);
      const knownCommands = command
        ? ((await client.command.list()).data ?? [])
        : [];
      const common = {
        sessionID: state.claudeSessionId,
        agent: state.planMode
          ? 'plan'
          : entry.agent === 'plan'
            ? 'build'
            : entry.agent,
        variant: state.reasoningEffort ?? undefined,
      };
      if (signal.aborted) return;
      if (command?.[1] === 'agent') {
        const agent = entry.resources?.agents.find(
          (agent) =>
            agent.primary &&
            (agent.id === command[2]?.trim() ||
              agent.name === command[2]?.trim()),
        );
        if (!agent)
          throw new BadRequestException(
            'Choose an available primary OpenCode agent.',
          );
        delivery?.beforeDispatch();
        entry.agent = agent.id;
        await client.selectAgent?.(state.claudeSessionId, agent.id, { signal });
        if (signal.aborted) return;
        await this.setPlanMode(state.sessionId, agent.id === 'plan');
        acknowledge();
        return;
      }
      const knownCommand = command && knownCommands.find(item => item.name === command[1]);
      const skill = command && !knownCommand && client.activateSkill
        ? entry.resources?.skills.find(item => (item.name === command[1] || item.id === command[1]))
        : undefined;
      const skillArguments = command?.[2]?.trim();
      const selection = { ...common, model, system: entry.system };
      entry.turnSelection = selection;
      delivery?.beforeDispatch();
      if (delivery) entry.acknowledge = acknowledge;
      const result =
        command?.[1] === 'compact' && client.compact
          ? (await client.compact(state.claudeSessionId, selection, { signal }),
            { data: undefined })
          : skill && client.activateSkill && !skillArguments && !parts.length
            ? (await client.activateSkill(
                state.claudeSessionId,
                skill.id,
                selection,
                { signal },
              ),
              { data: undefined })
            : command && knownCommand
              ? await client.session.command(
                  {
                    ...common,
                    command: command[1],
                    arguments: command[2] ?? '',
                    model: state.selectedModel ?? undefined,
                    parts,
                  },
                  { signal },
                )
              : await client.session.prompt(
                  {
                    ...common,
                    model,
                    system: entry.system,
                    ...(skill ? { skill: { id: skill.id, name: skill.name } } : {}),
                    ...(delivery ? { onAdmitted: acknowledge } : {}),
                    parts: [{ type: 'text', text: prompt }, ...parts],
                  },
                  { signal },
                );
      if (delivery && !acknowledged && 'error' in result && result.error) throw new Error('OpenCode did not confirm the message.');
      acknowledge();
      if (signal.aborted) return;
      if (result.data) {
        const buffered = entry.transcript.putMessage(result.data.info);
        for (const part of buffered) this.emitPart(entry, part);
        for (const part of result.data.parts) {
          entry.transcript.putPart(part);
          this.emitPart(entry, part);
        }
        if (
          result.data.info.error &&
          result.data.info.error.name !== 'MessageAbortedError'
        )
          throw new Error(JSON.stringify(result.data.info.error.data));
      }
      await this.settleSteers(entry, state.claudeSessionId, signal);
      if (signal.aborted) return;
      // An earlier reconnect snapshot may have started before this turn finished.
      // Wait for it before fetching the authoritative completed transcript.
      await entry.restoring;
      await this.restore(entry, false);

      if (
        !entry.interruptRequested &&
        !state.queuePaused &&
        state.runPhase !== 'error'
      ) {
        await this.sessions.markCompletionUnreviewed(
          state.sessionId,
          'completed',
        );
        this.emit('event', {
          type: 'result',
          payload: {
            sessionId: state.sessionId,
            subtype: 'success',
            isError: false,
          },
        });
      }
    } catch (error) {
      if (!signal.aborted) this.fail(entry, error);
    }
  }
  private async publishTurnChanges(entry: RuntimeEntry, capture: TurnChangeCapture | undefined): Promise<void> {
    const { state } = entry;
    const changes = await this.turnChanges?.finish(capture, state.claudeSessionId).catch(() => undefined);
    if (!changes || entry.controller.signal.aborted) return;
    // The saved marker belongs to the turn before one that is already running.
    const newerTurn = !!entry.run || state.canInterrupt;
    if (!newerTurn) state.liveItems = [...state.liveItems, changes];
    this.emit('event', {
      type: 'message_start',
      payload: { sessionId: state.sessionId, item: changes, ...(newerTurn ? { historyChanged: true } : {}) },
    });
  }
  private async generateTitle(
    entry: RuntimeEntry,
    prompt: string,
  ): Promise<void> {
    try {
      const session = await this.sessions.findOne(entry.state.sessionId);
      if (!this.titles.isAutoGeneratedName(session.name)) return;
      const title = await this.titles.generate(entry.cwd, prompt, 'opencode');
      if (title && !entry.controller.signal.aborted) {
        await this.sessions.renameFromGeneratedTitle(session.id, title);
        this.emit('event', {
          type: 'session_title',
          payload: { sessionId: session.id, title },
        });
      }
    } catch {
      /* A title failure must not interrupt a conversation. */
    }
  }
  interrupt(sessionId: number): Promise<void> {
    const stopped = this.states.get(sessionId);
    // Pressing Stop again also holds a message sent after the first press.
    if (stopped && this.sentAfterStop.delete(stopped)) stopped.queuePaused = true;
    const pending = this.interrupts.get(sessionId);
    if (pending) return pending;
    const interruption = this.abortTurn(sessionId).finally(() => {
      if (this.interrupts.get(sessionId) === interruption)
        this.interrupts.delete(sessionId);
      const state = this.states.get(sessionId);
      if (!state || !this.sentAfterStop.has(state)) return;
      if (state.runPhase === 'error') this.sentAfterStop.delete(state);
      else void this.drain(sessionId).catch(error => {
        const entry = this.entries.get(sessionId);
        if (entry) this.fail(entry, error);
      });
    });
    this.interrupts.set(sessionId, interruption);
    return interruption;
  }
  private async abortTurn(sessionId: number): Promise<void> {
    const state = await this.state(sessionId);
    this.interruptions.set(
      sessionId,
      (this.interruptions.get(sessionId) ?? 0) + 1,
    );
    // A message can arrive while this stop reads the session.
    state.queuePaused = state.pendingPrompts.length > 0 && !this.sentAfterStop.has(state);
    const entry = await this.ensure(sessionId);
    entry.interruptRequested = true;
    entry.turnController?.abort();
    try {
      if (state.claudeSessionId)
        await entry.client!.session.abort({ sessionID: state.claudeSessionId });
    } catch (error) {
      if (!entry.controller.signal.aborted) {
        this.fail(entry, error);
        state.canInterrupt = true;
        this.emitState(entry);
      }
      throw error;
    }
    await entry.run;
    if (entry.controller.signal.aborted) return;
    entry.interruptRequested = false;
    state.queuePaused = state.pendingPrompts.length > 0 && !this.sentAfterStop.has(state);
    state.canInterrupt = false;
    state.runPhase = 'idle';
    this.emitState(entry);
    this.scheduleIdle(sessionId);
  }
  async cancelPendingPrompt(sessionId: number, id: string) {
    const state = await this.state(sessionId);
    state.pendingPrompts = state.pendingPrompts.filter(
      (prompt) => prompt.id !== id,
    );
    if (!state.pendingPrompts.length) state.queuePaused = false;
    this.emit('event', { type: 'run_state', payload: state });
  }
  async clearPendingPrompts(sessionId: number) {
    const state = await this.state(sessionId);
    state.pendingPrompts = [];
    state.queuePaused = false;
    this.queuedDispatches.clear(state);
    this.emit('event', { type: 'run_state', payload: state });
  }
  async steerPendingPrompt(sessionId: number, id: string) {
    const state = await this.state(sessionId);
    const prompt = state.pendingPrompts.find((item) => item.id === id);
    if (!prompt) throw new BadRequestException('Queued prompt was not found.');
    if (requiresQueuedCommand(this.info.id, prompt.prompt))
      throw new ConflictException('OpenCode commands run on the next turn. Keep the command queued.');
    // Promote text into a ready native turn without interrupting it.
    const entry = this.entries.get(sessionId);
    if (
      entry?.client?.steerPrompt && entry.run && entry.turnSelection &&
      !entry.interruptRequested && state.claudeSessionId && !prompt.images?.length
    ) {
      const finishDispatch = this.queuedDispatches.begin(state, prompt);
      state.pendingPrompts = state.pendingPrompts.filter(item => item !== prompt);
      try {
        await this.steerActivePrompt(entry, state.claudeSessionId, prompt.prompt);
      } catch (error) {
        if (finishDispatch() && this.states.get(sessionId) === state) {
          state.pendingPrompts = [prompt, ...state.pendingPrompts];
          state.queuePaused = true;
          this.emitState(entry);
        }
        throw error;
      }
      await this.cancelPendingPrompt(sessionId, id);
      return;
    }
    state.pendingPrompts = [prompt, ...state.pendingPrompts.filter(item => item !== prompt)];
    await this.resumePendingPrompts(sessionId);
  }
  async resumePendingPrompts(sessionId: number) {
    const state = await this.state(sessionId);
    state.queuePaused = false;
    this.emit('event', { type: 'run_state', payload: state });
    await this.drain(sessionId);
  }
  private async drain(sessionId: number): Promise<void> {
    const state = await this.state(sessionId);
    if (state.canInterrupt || state.queuePaused || !state.pendingPrompts.length)
      return;
    const [next, ...remaining] = state.pendingPrompts;
    this.sentAfterStop.delete(state);
    state.pendingPrompts = remaining;
    await this.sendQueuedPrompt(sessionId, state, next);
  }

  private async sendQueuedPrompt(
    sessionId: number,
    state: ClaudeRuntimeStatePayload,
    prompt: ClaudeRuntimeStatePayload['pendingPrompts'][number],
  ): Promise<void> {
    const finishDispatch = this.queuedDispatches.begin(state, prompt);
    let dispatched = false;
    try {
      await this.submitPrompt(sessionId, prompt.prompt, undefined, prompt.images, {
        ...(prompt.agentMessage ? { agentMessage: true as const } : {}),
        beforeDispatch: () => { dispatched = true; },
      });
    } finally {
      // Put back a message that provably never reached OpenCode, for the user to resume.
      if (!dispatched && this.states.get(sessionId) === state) {
        state.pendingPrompts = [prompt, ...state.pendingPrompts];
        state.queuePaused = true;
        this.emit('event', { type: 'run_state', payload: state });
      }
      // A startup failure or interruption before the turn registered has no run cleanup.
      if (!this.entries.get(sessionId)?.run && finishDispatch() && this.states.get(sessionId) === state)
        this.emit('event', { type: 'run_state', payload: state });
    }
  }

  async setSelectedModel(sessionId: number, model: string | null) {
    if (model) openCodeModel(model);
    const session = await this.sessions.findOne(sessionId);
    const state = await this.state(sessionId, session);
    this.selectionChanged.add(sessionId);
    state.selectedModel = model;
    if (!model) state.reasoningEffort = null;
    const known = state.availableModels.find((item) => item.id === model);
    if (known && !known.reasoningEfforts?.includes(state.reasoningEffort ?? ''))
      state.reasoningEffort = null;
    if (session.agentSelection?.provider === 'opencode')
      this.sessions.updateSessionAgentSelection(sessionId, 'opencode', { model, reasoningEffort: state.reasoningEffort ?? null });
    this.emit('event', { type: 'run_state', payload: state });
    return state;
  }
  async setReasoningEffort(sessionId: number, effort: string | null) {
    const session = await this.sessions.findOne(sessionId);
    const state = await this.state(sessionId, session);
    const known = state.availableModels.find(
      (item) => item.id === state.selectedModel,
    );
    if (effort && known && !known.reasoningEfforts?.includes(effort))
      throw new BadRequestException(
        'This model does not support that OpenCode variant.',
      );
    this.selectionChanged.add(sessionId);
    if (session.agentSelection?.provider === 'opencode')
      this.sessions.updateSessionAgentSelection(sessionId, 'opencode', { reasoningEffort: effort });
    state.reasoningEffort = effort;
    this.emit('event', { type: 'run_state', payload: state });
    return state;
  }
  async setPermissionMode(sessionId: number, mode: string | null) {
    if (
      mode &&
      ![
        'default',
        'auto',
        'acceptEdits',
        'bypassPermissions',
        'dontAsk',
      ].includes(mode)
    )
      throw new BadRequestException('Unsupported OpenCode permission mode.');
    const state = await this.state(sessionId);
    if (state.canInterrupt)
      throw new ConflictException(
        'Change permissions after the current turn finishes.',
      );
    if (state.claudeSessionId) {
      const entry = await this.ensure(sessionId);
      await entry.client!.session.update({
        sessionID: state.claudeSessionId,
        permission: openCodePermissionRules(mode) ?? [],
      });
    }
    state.permissionMode = mode ?? 'default';
    this.emit('event', { type: 'run_state', payload: state });
    return state;
  }
  async setPlanMode(sessionId: number, enabled: boolean) {
    const state = await this.state(sessionId);
    await this.sessions.updatePlanMode(sessionId, enabled);
    state.planMode = enabled;
    this.emit('event', { type: 'run_state', payload: state });
    return state;
  }
  async setAgentAutonomy(sessionId: number, mode: AgentAutonomyMode) {
    const state = await this.state(sessionId);
    if (state.canInterrupt)
      throw new ConflictException(
        'Change autonomy after the current turn finishes.',
      );
    await this.setPermissionMode(
      sessionId,
      mode === 'full' ? 'bypassPermissions' : 'default',
    );
    await this.sessions.updateAgentAutonomyMode(sessionId, mode);
    await this.setPlanMode(sessionId, mode === 'plan');
    const entry = this.entries.get(sessionId);
    if (entry) entry.system = buildMetaAgentPrompt(mode);
    return state;
  }
  async approvePermission(
    sessionId: number,
    requestId: string,
    remember?: boolean,
  ) {
    const entry = await this.ensure(sessionId);
    if (!entry.permissions.some((request) => request.id === requestId))
      throw new BadRequestException('Permission is no longer pending.');
    await entry.client!.permission.reply({
      requestID: requestId,
      reply: remember ? 'always' : 'once',
    });
    entry.permissions = entry.permissions.filter(
      (request) => request.id !== requestId,
    );
    this.syncRequests(entry);
  }
  async denyPermission(sessionId: number, requestId: string, message?: string) {
    const entry = await this.ensure(sessionId);
    if (!entry.permissions.some((request) => request.id === requestId))
      throw new BadRequestException('Permission is no longer pending.');
    await entry.client!.permission.reply({
      requestID: requestId,
      reply: 'reject',
      message,
    });
    entry.permissions = entry.permissions.filter(
      (request) => request.id !== requestId,
    );
    this.syncRequests(entry);
  }
  async answerUserInput(
    sessionId: number,
    requestId: string,
    action?: 'accept' | 'decline' | 'cancel',
    content?: Record<string, string | number | boolean | string[]>,
  ) {
    const entry = await this.ensure(sessionId);
    const request = entry.questions.find((item) => item.id === requestId);
    if (!request)
      throw new BadRequestException('Question is no longer pending.');
    if (
      action === 'accept' &&
      entry.client!.answerForm &&
      'fields' in request
    ) {
      await entry.client!.answerForm(requestId, content ?? {});
    } else if (action === 'accept') {
      const answers = request.questions.map((question, index) => {
        const value =
          content?.[String(index)] ??
          content?.[question.question] ??
          content?.[question.header];
        if (value == null)
          throw new BadRequestException(`Answer required: ${question.header}`);
        return Array.isArray(value) ? value : [String(value)];
      });
      await entry.client!.question.reply({ requestID: requestId, answers });
    } else await entry.client!.question.reject({ requestID: requestId });
    entry.questions = entry.questions.filter((item) => item.id !== requestId);
    this.syncRequests(entry);
  }

  async getAutocompleteItems(sessionId: number) {
    const entry = await this.ensure(sessionId);
    const commands = ((await entry.client!.command.list()).data ?? []).map(
      (command) => ({
        id: `opencode:${command.name}`,
        kind: 'command',
        trigger: '/',
        label: command.name,
        insertText: `/${command.name} `,
        description: command.description ?? '',
        source: 'runtime',
      }),
    );
    if (
      entry.client!.compact &&
      !commands.some((command) => command.label === 'compact')
    )
      commands.push({
        id: 'opencode:compact',
        kind: 'command',
        trigger: '/',
        label: 'compact',
        insertText: '/compact',
        description: 'Compact conversation context',
        source: 'runtime',
      });
    for (const agent of entry.resources?.agents.filter(
      (agent) => agent.primary,
    ) ?? [])
      commands.push({
        id: `opencode:agent:${agent.id}`,
        kind: 'command',
        trigger: '/',
        label: `agent ${agent.name}`,
        insertText: `/agent ${agent.id}`,
        description: agent.description ?? 'Switch primary agent',
        source: 'runtime',
      });
    for (const skill of entry.resources?.skills ?? [])
      commands.push({
        id: `opencode:skill:${skill.id}`,
        kind: 'skill',
        trigger: '/',
        label: skill.name,
        insertText: `/${skill.name} `,
        description: skill.description ?? '',
        source: 'runtime',
      });
    return commands;
  }

  async getComposerCommands(sessionId: number, signal: AbortSignal) {
    const entry = await this.ensure(sessionId);
    signal.throwIfAborted();
    const client = entry.client!;
    const [listed, resources] = await Promise.all([
      client.command.list(),
      client.activateSkill ? client.resources?.() : undefined,
    ]);
    if (resources) entry.resources = resources;
    const commands = (listed.data ?? []).filter(command => command.name !== 'agent').map(command => ({
      id: command.name, kind: command.source === 'skill' ? 'skill' : 'command',
      trigger: '/', label: command.name, insertText: `/${command.name}`, description: command.description ?? '',
    }));
    const taken = new Set(['agent', ...commands.map(command => command.label)]);
    if (client.compact && !taken.has('compact')) {
      commands.push({ id: 'compact', kind: 'command', trigger: '/', label: 'compact',
        insertText: '/compact', description: 'Compact conversation context' });
      taken.add('compact');
    }
    for (const skill of entry.resources?.skills ?? []) {
      if (!client.activateSkill || taken.has(skill.name) || taken.has(skill.id)) continue;
      commands.push({
        id: skill.id, kind: 'skill', trigger: '/', label: skill.name,
        insertText: `/${skill.name}`, description: skill.description ?? '',
      });
      taken.add(skill.name);
    }
    return commands;
  }
  async stopSubagent(sessionId: number, agentId: string): Promise<void> {
    const entry = this.entries.get(sessionId);
    const agent = entry?.state.subagents.find(agent => agent.agentId === agentId);
    if (!entry || !agent || agent.status !== 'started' || agentId === entry.state.claudeSessionId || !entry.tree.owns(entry.state.claudeSessionId, agentId))
      throw new BadRequestException('This agent is no longer available to stop.');
    const response = await entry.client!.session.abort({ sessionID: agentId });
    if (response.data !== true) throw new Error('OpenCode did not confirm stopping this agent.');
    const statuses = await entry.client!.session.status();
    const nativeStatus = statuses.data?.[agentId]?.type;
    if (!statuses.data || (nativeStatus && nativeStatus !== 'idle'))
      throw new ConflictException('OpenCode has not confirmed that this agent stopped. Refresh before retrying.');
    if (this.entries.get(sessionId) !== entry || entry.controller.signal.aborted) return;
    agent.status = 'stopped'; agent.executionStatus = 'interrupted'; agent.stoppedByUser = true;
    agent.canStop = false; agent.timestamp = new Date().toISOString(); agent.completedAt = agent.timestamp;
    entry.permissions = entry.permissions.filter(request => request.sessionID !== agentId);
    entry.questions = entry.questions.filter(request => request.sessionID !== agentId);
    this.syncRequests(entry);
  }
  async getSubagentHistory(sessionId: number, agentId: string, options?: { paged?: true; page?: string }) {
    const entry = await this.ensure(sessionId);
    if (
      !(await this.resolveOwnership(entry, agentId)) ||
      agentId === entry.state.claudeSessionId
    )
      throw new BadRequestException(
        'Subagent does not belong to this session.',
      );
    const client = entry.client!;
    const signal = entry.controller.signal;
    // The desktop opts into pages. Existing API consumers read the complete snapshot.
    const page = options?.paged || options?.page ? await client.childHistory(agentId, options.page, signal) : undefined;
    const messages = page?.messages ?? (await client.session.messages({ sessionID: agentId }, { signal })).data ?? [];
    if (this.entries.get(sessionId) !== entry || entry.controller.signal.aborted || !this.owns(entry, agentId))
      throw new BadRequestException('Agent is no longer available.');
    this.syncSubagents(entry);
    const subagent = entry.state.subagents.find(agent => agent.agentId === agentId);
    if (!subagent) throw new BadRequestException('Agent is no longer available.');
    const transcript = new OpenCodeTranscriptStore();
    for (const { info, parts } of messages) {
      if (info.sessionID !== agentId) continue;
      transcript.putMessage(info);
      for (const part of parts)
        if (part.sessionID === agentId && part.messageID === info.id) transcript.putPart(part);
    }
    const saved = transcript.history();
    const ordered = transcript.orderedMessages();
    if (!subagent.model && !options?.page) {
      // On a cold engine the live model event is gone. The child's own latest
      // assistant message identifies the model that actually produced its reply.
      const last = ordered.findLast(message => message.role === 'assistant');
      if (last?.role === 'assistant' && last.providerID && last.modelID)
        subagent.model = last.providerID + '/' + last.modelID;
    }
    const reachesStart = !page?.next && !page?.partial;
    // The parent's first call opened this child. After a restart its saved input is the only
    // record of the assignment; later calls to the same child carry follow-up instructions.
    const assignment = entry.historyLoaded
      ? this.childAssignment(entry, agentId)
      : undefined;
    const prompt =
      subagent.prompt ??
      assignment ??
      (reachesStart
        ? saved.find((item) => item.kind === 'user')?.content
        : undefined);
    // Paged reads serve the desktop inspector, which shows the assignment separately.
    // Complete snapshots stay verbatim for existing API consumers.
    const history =
      page && reachesStart
        ? withoutChildAssignmentEcho(
            saved,
            ordered[0],
            assignment ?? subagent.prompt,
          )
        : saved;
    return {
      subagent: { ...subagent, prompt },
      history,
      transcriptAvailable: history.length > 0,
      ...(page?.next ? { nextNativePage: page.next } : {}),
      ...(page?.partial ? { retention: 'partial' as const } : {}),
    };
  }
  /**
   * Child polls repeat while the parent is unchanged. A found assignment belongs to the call
   * that opened the child and is kept; a missing one is searched again only after the parent
   * transcript changes. The lookup reads the cached projection without copying it.
   */
  private childAssignment(
    entry: RuntimeEntry,
    agentId: string,
  ): string | undefined {
    const revision = entry.transcript.revision;
    const cached = entry.childAssignments.get(agentId);
    if (
      cached &&
      (cached.assignment !== undefined || cached.revision === revision)
    )
      return cached.assignment;
    const assignment = openCodeChildAssignment(
      entry.transcript.historyView(),
      agentId,
    );
    entry.childAssignments.set(agentId, { revision, assignment });
    return assignment;
  }
  async forkConversation(request: AgentForkConversationRequest) {
    const entry = await this.ensure(request.parentSessionId);
    const anchor = this.history(entry).find(
      (item) =>
        item.id === request.anchorMessageId ||
        item.sourceMessageId === request.anchorMessageId,
    );
    if (!entry.state.claudeSessionId || !anchor?.sourceMessageId)
      throw new BadRequestException('Fork anchor was not found.');
    const messages = entry.transcript.orderedMessages();
    // Native fork excludes the anchor. Assistant anchors include their completed turn.
    const boundary =
      request.anchorMessageKind === 'assistant'
        ? messages[
            messages.findIndex(
              (message) => message.id === anchor.sourceMessageId,
            ) + 1
          ]?.id
        : anchor.sourceMessageId;
    const fork = (
      await entry.client!.session.fork({
        sessionID: entry.state.claudeSessionId,
        messageID: boundary,
      })
    ).data!;
    const childSession = await this.sessions.findOne(request.childSessionId);
    if (entry.client!.moveSession)
      await entry.client!.moveSession(fork.id, childSession.worktreePath);
    await entry.client!.session.update({
      sessionID: fork.id,
      title: request.childSessionName,
    });
    const child = await this.state(request.childSessionId);
    child.selectedModel = entry.state.selectedModel;
    child.reasoningEffort = entry.state.reasoningEffort;
    child.planMode = entry.state.planMode;
    child.permissionMode = entry.state.permissionMode;
    await this.sessions.updatePlanMode(request.childSessionId, child.planMode);
    // OpenCode stores sessions by project, so the child can resume in its own worktree.
    child.claudeSessionId = fork.id;
    return {
      providerSessionId: fork.id,
      draft:
        request.anchorMessageKind === 'user' ? (anchor.content ?? null) : null,
      anchorExcerpt: anchor.content ?? null,
    };
  }
  async rewindConversation(sessionId: number, messageId: string) {
    this.assertNotRewinding(sessionId);
    this.rewinding.add(sessionId);
    try {
      return await this.rewindIdleConversation(sessionId, messageId);
    } finally {
      this.rewinding.delete(sessionId);
    }
  }

  private assertNotRewinding(sessionId: number): void {
    if (this.rewinding.has(sessionId))
      throw new ConflictException('An OpenCode message edit is already in progress.');
  }

  private async rewindIdleConversation(sessionId: number, messageId: string) {
    const entry = await this.ensure(sessionId);
    const client = entry.client!, state = entry.state;
    await entry.restoring;
    if (entry.run || state.canInterrupt || entry.interruptRequested || this.interrupts.has(sessionId) ||
        state.subagents.some(agent => agent.status === 'started'))
      throw new ConflictException('Stop the current turn and background work before editing.');
    if (state.pendingPrompts.length || this.queuedDispatches.current(state).length)
      throw new ConflictException('Resolve queued messages before editing.');
    const anchor = this.history(entry).find(
      (item) => item.id === messageId || item.sourceMessageId === messageId,
    );
    const source = state.claudeSessionId;
    if (!anchor?.sourceMessageId || !source)
      throw new BadRequestException('Rewind anchor was not found.');
    const ordered = entry.transcript.orderedMessages();
    const index = ordered.findIndex(message => message.id === anchor.sourceMessageId);
    if (index < 0 || ordered[index].role !== 'user' || anchor.kind !== 'user' || anchor.isSynthetic)
      throw new BadRequestException('Only user messages can be edited.');
    const assertCurrent = () => {
      if (this.entries.get(sessionId) !== entry || entry.controller.signal.aborted)
        throw new ConflictException('The OpenCode session closed while editing.');
    };
    const [nativeSession, statuses] = await Promise.all([client.session.get({ sessionID: source }), client.session.status()]);
    const status = statuses.data?.[source]?.type;
    if (!nativeSession.data || !statuses.data || (status && status !== 'idle'))
      throw new ConflictException('Wait for OpenCode to finish before editing.');
    if (nativeSession.data.revert)
      throw new ConflictException('Finish or clear the staged OpenCode revert before editing.');
    assertCurrent();
    let history: ClaudeTranscriptItem[];
    if (client.rewindHistory) {
      // V2 can commit a history-only revert without touching the checkout.
      try {
        await client.rewindHistory(source, anchor.sourceMessageId);
      } catch (error) {
        await this.restore(entry).catch(() => undefined);
        throw error;
      }
      assertCurrent();
      entry.transcript.removeMessages(ordered.slice(index));
      history = this.history(entry);
    } else {
      // V1's revert changes files, and per-message deletion can stop halfway.
      // Switch to a validated native fork of the retained prefix instead.
      const fork = (await client.session.fork({ sessionID: source, messageID: anchor.sourceMessageId })).data;
      if (!fork?.id || fork.id === source) throw new Error('OpenCode did not create the edited conversation.');
      try {
        const copied = (await client.session.messages({ sessionID: fork.id })).data;
        if (!copied || copied.length !== index)
          throw new Error('OpenCode did not retain the requested conversation prefix.');
        history = copied.flatMap(({ info, parts }) => parts.flatMap(part => openCodePartItems(part, info)));
        const session = await this.sessions.findOne(sessionId);
        await client.session.update({ sessionID: fork.id, title: session.name ?? undefined, permission: openCodePermissionRules(state.permissionMode) });
        assertCurrent();
        this.sessions.replaceEditedConversation(sessionId, 'opencode', source, fork.id,
          new Date(ordered[index].time.created).toISOString());
      } catch (error) {
        await client.session.delete({ sessionID: fork.id }).catch(() => undefined);
        throw error;
      }
      this.stop(sessionId);
      state.claudeSessionId = fork.id;
    }
    state.liveItems = [];
    state.queuePaused = false;
    state.runPhase = 'idle';
    state.sessionState = 'idle';
    state.lastError = null;
    state.contextUsage = null;
    state.subagents = [];
    this.emit('event', { type: 'conversation_rewound', payload: { sessionId } });
    this.emit('event', {
      type: 'history_snapshot',
      payload: { sessionId, history },
    });
    this.emitState(entry);
    return history;
  }

  async reloadMcpConfiguration(sessionId: number): Promise<void> {
    const entry = this.entries.get(sessionId);
    if (this.starts.has(sessionId) || entry?.run || entry?.state.canInterrupt || entry?.state.subagents.some(agent => agent.status === 'started'))
      throw new BadRequestException('Finish the current response and background tasks before reloading tools. Your configuration is saved.');
    this.stop(sessionId);
  }

  async getMcpSnapshot(sessionId: number): Promise<ClaudeMcpSnapshot> {
    const entry = this.entries.get(sessionId);
    if (!entry?.client) return { servers: [], diagnostics: [], summary: { connected: 0, needsAuth: 0, failed: 0, disabled: 0, malformed: 0, total: 0 }, lastUpdatedAt: new Date().toISOString() };
    const [statuses, config] = await Promise.all([
      entry.client!.mcp.status(),
      entry.client!.config.get(),
    ]);
    const servers: ClaudeMcpSnapshot['servers'] = Object.entries(
      statuses.data ?? {},
    ).map(([name, status]) => {
      const definition = config.data?.mcp?.[name];
      const transport =
        definition && 'type' in definition && definition.type === 'local'
          ? 'stdio'
          : 'http';
      const connectionStatus =
        status.status === 'needs_auth' ||
        status.status === 'needs_client_registration'
          ? 'needs-auth'
          : ['connected', 'failed', 'disabled'].includes(status.status) ? status.status as 'connected' | 'failed' | 'disabled' : 'unknown';
      return {
        entryId: name,
        name,
        scope: 'runtime',
        transport,
        configLocation: 'OpenCode configuration',
        enabled: status.status !== 'disabled',
        connectionStatus,
        configStatus: 'valid',
        ...('error' in status ? { error: status.error } : {}),
        actions: {
          canToggle: true,
          canRecheck: true,
          canAuth: connectionStatus === 'needs-auth',
          canReauth: transport === 'http' && !!definition && 'oauth' in definition && !!definition.oauth,
          canViewTools: false,
        },
      };
    });
    return {
      servers,
      diagnostics: [],
      summary: {
        connected: servers.filter((s) => s.connectionStatus === 'connected')
          .length,
        needsAuth: servers.filter((s) => s.connectionStatus === 'needs-auth')
          .length,
        failed: servers.filter((s) => s.connectionStatus === 'failed').length,
        disabled: servers.filter((s) => !s.enabled).length,
        malformed: 0,
        total: servers.length,
      },
      lastUpdatedAt: new Date().toISOString(),
    };
  }
  async recheckMcpServer(sessionId: number, name: string) {
    const entry = await this.ensure(sessionId);
    await entry.client!.mcp.connect({ name });
    return this.getMcpSnapshot(sessionId);
  }
  async startMcpAuth(sessionId: number, name: string) {
    const entry = await this.ensure(sessionId);
    const result = (await entry.client!.mcp.auth.start({ name })).data!;
    return {
      serverName: name,
      url: result.authorizationUrl,
      mode: 'external' as const,
      authUrl: result.authorizationUrl,
      message: 'Authorize this MCP server in your browser.',
    };
  }

  onClientAttached(sessionId: number): void {
    this.clients.set(sessionId, (this.clients.get(sessionId) ?? 0) + 1);
    const entry = this.entries.get(sessionId);
    if (entry?.idleTimer) clearTimeout(entry.idleTimer);
  }
  onClientDetached(sessionId: number): void {
    const count = Math.max(0, (this.clients.get(sessionId) ?? 1) - 1);
    if (count) this.clients.set(sessionId, count);
    else this.clients.delete(sessionId);
    this.scheduleIdle(sessionId);
  }
  /**
   * True when stopping the session's server would interrupt nothing: no run of
   * ours, no turn the server is running on its own (`session.status` busy sets
   * canInterrupt), and no attached client.
   */
  private isIdle(sessionId: number, entry: RuntimeEntry): boolean {
    return (
      !entry.run && !entry.state.canInterrupt && !this.clients.has(sessionId)
    );
  }
  private scheduleIdle(sessionId: number): void {
    const entry = this.entries.get(sessionId);
    if (!entry || !this.isIdle(sessionId, entry)) return;
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => this.stopIfIdle(sessionId), 5 * 60_000);
    entry.idleTimer.unref();
    const idle = [...this.entries.entries()]
      .filter(([id, item]) => this.isIdle(id, item))
      .sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
    for (const [id] of idle.slice(0, Math.max(0, idle.length - 6)))
      this.stop(id);
  }
  // Idleness is re-checked when the timer fires: the server can start a turn
  // on its own after the timer was armed, and stopping then would kill it.
  // Its next idle status re-arms the timer.
  private stopIfIdle(sessionId: number): void {
    const entry = this.entries.get(sessionId);
    if (!entry) return;
    entry.idleTimer = null;
    if (this.isIdle(sessionId, entry)) this.stop(sessionId);
  }
  private stop(sessionId: number): void {
    const entry = this.entries.get(sessionId);
    if (!entry) return;
    this.entries.delete(sessionId);
    entry.controller.abort();
    entry.server.close();
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.state.warmState = 'cold';
    entry.state.canInterrupt = false;
    if (entry.state.runPhase !== 'error') entry.state.runPhase = 'idle';
  }
  async cleanupSession(sessionId: number): Promise<void> {
    this.turnChanges?.cancelSession(sessionId);
    this.generations.set(sessionId, (this.generations.get(sessionId) ?? 0) + 1);
    this.stop(sessionId);
    await this.starts.get(sessionId)?.catch(() => undefined);
    this.states.delete(sessionId);
    this.clients.delete(sessionId);
    this.selectionChanged.delete(sessionId);
    this.interruptions.delete(sessionId);
    this.interrupts.delete(sessionId);
  }
}
