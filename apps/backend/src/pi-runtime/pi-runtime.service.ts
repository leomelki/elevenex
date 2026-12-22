import { applyPiActivity } from './pi-activity.js';
import { transcriptNotice } from '../agent-runtime/transcript-notice.js';
import {
  candidatePiAgentTurn, markSessionAgentTurn, PI_AGENT_TURN_MARKER, piAgentTurnCandidate,
} from '../sessions/session-agent-message.js';
import type { PiMcpStatus } from './pi-mcp-bridge.js';
import { piThinkingLevels } from './pi-thinking-levels.js';
import type { ClaudeMcpSnapshot } from '../claude-runtime/claude-runtime.types.js';
import { elevenexMcpUrl } from '../mcp/session-tool-context.js';
import { contextPercentage } from '../agent-runtime/context-usage.js';
import { TurnChangesService, type TurnChangeCapture } from '../agent-runtime/turn-changes.service.js';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { EventEmitter } from 'events';
import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { piSessionBefore, piSessionBranch } from './pi-session-branch.js';
import { readablePiProviderError } from './pi-provider-error.js';
import { savedPromptImage } from '../agent-runtime/prompt-image.js';
import { buildMetaAgentPrompt } from '../elevenex-agent/meta-agent-prompt.js';
import { McpAgentTokenService } from '../mcp/identity/mcp-agent-token.service.js';
import { SessionsService } from '../sessions/sessions.service.js';
import type { SessionAgentSelection } from '../database/schema/index.js';
import type {
  AgentForkConversationRequest,
  AgentForkConversationResult,
  AgentImageInput,
  AgentPromptOptions,
} from '../agent-runtime/agent-runtime.types.js';
import type { AgentProviderModelCatalogPayload } from '../agent-runtime/agent-runtime.types.js';
import { QueuedPromptDispatches } from '../agent-runtime/queued-prompt-dispatches.js';
import {
  orderReasoningEfforts,
  resolveAgentStartupSelection,
} from '../agent-runtime/agent-model-defaults.js';
import { canonicalizeAgentTool } from '../agent-runtime/agent-tool-normalization.js';
import { SettingsService } from '../settings/settings.service.js';
import {
  ClaudeHooksService,
  type ClaudeSessionActivity,
} from '../claude-hooks/claude-hooks.service.js';
import { SessionTitleService } from '../session-title/session-title.service.js';
import type {
  ClaudeAutocompleteItem,
  ClaudeModelOption,
  ClaudeTranscriptItem,
  ClaudeUserInputRequest,
} from '../claude-runtime/claude-runtime.types.js';
import { PiAuthService } from './pi-auth.service.js';
import { PiCommandRejected, PiSessionRuntime } from './pi-session-runtime.js';
import type {
  PiAuthStatus,
  PiRpcExtensionUiRequest,
  PiRuntimeSessionMetadata,
  PiRuntimeState,
  PiRuntimeStatePayload,
  PiSessionRuntimeEvent,
  PiSessionSnapshotPayload,
} from './pi-runtime.types.js';

const DEFAULT_IDLE_SHUTDOWN_MS = 5 * 60 * 1000;
const DEFAULT_IDLE_RUNTIME_CAP = 20;
const MODELS_CACHE_TTL_MS = 5 * 60 * 1000;
const MODELS_BACKGROUND_REFRESH_MS = 10 * 60 * 1000;

interface PiActiveRun {
  completionPromise: Promise<void>;
  resolveCompletion: () => void;
  interruptRequested: boolean;
  promptAccepted: boolean;
  agentEnded: boolean;
  waitForSettled: boolean;
  assistantError?: string;
  agentEventVersion: number;
  steeringSends: number;
  userInputRequests: Map<
    string,
    {
      request: ClaudeUserInputRequest;
      rpcRequestId: string;
      method: string;
    }
  >;
}

/** Pi 0.80.4 introduced the RPC settlement event after retries and follow-ups. */
function supportsAgentSettled(version?: string | null): boolean {
  const parts = version?.match(/^(\d+)\.(\d+)\.(\d+)/);
  return !!parts && (Number(parts[1]) > 0 || Number(parts[2]) > 80 ||
    (Number(parts[2]) === 80 && Number(parts[3]) >= 4));
}

function assistantFailure(message: Record<string, unknown>): string | undefined {
  if (message.stopReason !== 'error') return;
  return typeof message.errorMessage === 'string' && message.errorMessage.trim()
    ? readablePiProviderError(message.errorMessage) : 'Pi could not complete the request.';
}

interface PiRuntimeEntry {
  runtime: PiSessionRuntime;
  sessionId: number;
  worktreePath: string;
  attachedClients: number;
  idleTimer: NodeJS.Timeout | null;
  lastIdleAt: number;
  agentConfigDir?: string;
  modelsReadAt?: number;
  modelsRead?: Promise<void>;
  thinkingCapabilities?: { model: string };
}

@Injectable()
export class PiRuntimeService
  extends EventEmitter
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(PiRuntimeService.name);
  private readonly mcpStatuses = new Map<number, PiMcpStatus[]>();
  private readonly activeRuns = new Map<number, PiActiveRun>();
  private readonly rewinding = new Set<number>();
  private readonly initializingRuns = new Set<number>();
  private readonly interruptedInitializations = new Set<number>();
  private readonly runtimeStates = new Map<number, PiRuntimeState>();
  private readonly queuedDispatches = new QueuedPromptDispatches();
  /** Queues holding a message the user sent while the previous turn was stopping. */
  private readonly sentAfterStop = new WeakSet<PiRuntimeState>();
  private readonly runtimes = new Map<number, PiRuntimeEntry>();
  private readonly runtimeStarts = new Map<number, Promise<PiSessionRuntime>>();
  // Cleanup invalidates work before awaiting it; reopening starts a new owner.
  private readonly sessionGenerations = new Map<number, number>();
  private readonly promptTasks = new Map<number, Promise<void>>();
  private readonly cleanups = new Map<number, Promise<void>>();
  // Socket ownership survives runtime replacement and ends on detach.
  private readonly clientCounts = new Map<number, number>();
  private readonly idleShutdownMs =
    Number(process.env.PI_RUNTIME_IDLE_MS) || DEFAULT_IDLE_SHUTDOWN_MS;
  private readonly idleRuntimeCap =
    Number(process.env.PI_RUNTIME_IDLE_CAP) || DEFAULT_IDLE_RUNTIME_CAP;

  // Global, cross-session cache of the models Pi currently reports as
  // available for the authenticated account(s). This lets the UI show the
  // real model list immediately (e.g. in the model picker) without waiting
  // for a per-session Pi RPC process to spawn on first prompt. The cache is
  // warmed at startup, refreshed periodically in the background, and
  // refreshed whenever auth credentials change.
  private modelsCache: ClaudeModelOption[] | null = null;
  private modelsCacheAt = 0;
  private modelsCacheFromGlobalProbe = false;
  private modelsRefreshError: string | null = null;
  private modelsRefreshPromise: Promise<ClaudeModelOption[]> | null = null;
  private forcedModelsRefreshPromise: Promise<ClaudeModelOption[]> | null =
    null;
  private modelsRefreshDestroyed = false;
  private modelsRefreshTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly sessionsService: SessionsService,
    private readonly authService: PiAuthService,
    private readonly hooksService: ClaudeHooksService,
    private readonly titleService: SessionTitleService,
    private readonly settingsService: SettingsService,
    private readonly mcpAgentTokens: McpAgentTokenService,
    @Optional() private readonly turnChanges?: TurnChangesService,
  ) {
    super();
    this.authService.on('status', (status: PiAuthStatus) => {
      void this.handleAuthStatusChange(status);
    });
  }

  /**
   * Session-independent model catalog for the settings pickers. Pi only knows
   * its models once a signed-in CLI has reported them, so an empty list is a
   * normal state that the UI explains rather than an error.
   */
  async getModelCatalog(
    refresh = false,
  ): Promise<AgentProviderModelCatalogPayload> {
    if (refresh) await this.refreshGlobalModels('manual', true);
    else if (!this.modelsCache?.length) await this.refreshGlobalModels('cold_on_read');
    else this.refreshGlobalModelsIfStale();
    const models = this.modelsCache ? [...this.modelsCache] : [];
    return {
      models,
      reasoningEfforts: orderReasoningEfforts(
        models.flatMap((model) => model.reasoningEfforts ?? []),
      ),
      providerDefaultModelId: null,
      supportsModelSelection: true,
      unavailableReason:
        this.modelsRefreshError ??
        (models.length
          ? null
          : 'Pi has not reported any models yet — check that its CLI is installed and signed in.'),
    };
  }

  onModuleInit(): void {
    // Warm the model list cache in the background so it is ready before any
    // session runtime needs it, and keep it fresh without any user action.
    this.refreshGlobalModels('startup').catch(() => undefined);
    this.modelsRefreshTimer = setInterval(() => {
      this.refreshGlobalModels('interval').catch(() => undefined);
    }, MODELS_BACKGROUND_REFRESH_MS);
    this.modelsRefreshTimer.unref?.();
  }

  private async handleAuthStatusChange(status: PiAuthStatus): Promise<void> {
    if (status.isAuthenticating) return;
    // Credentials changed: the model list may have changed too (new provider,
    // different account, etc.), so force a background refresh of the global
    // cache regardless of whether any session runtime is currently active.
    this.refreshGlobalModels('auth_status_change', true).catch(() => undefined);
    const sessionIds = Array.from(this.runtimes.keys());
    if (sessionIds.length === 0) return;
    await Promise.all(
      sessionIds.map(async (sessionId) => {
        const state = this.ensureRuntimeState(sessionId);
        const previous = state.authStatus;
        const credentialsChanged =
          (status.authenticated && !previous?.authenticated) ||
          (status.authenticated &&
            previous?.authenticated &&
            previous.authMethod !== status.authMethod);
        state.authStatus = status;

        // The Pi child process reads ~/.pi/agent/auth.json at startup, so an
        // already-running runtime keeps reporting "not logged in" even after
        // the user authenticates via the UI. Stop the runtime so the next
        // prompt respawns it with the fresh credentials.
        if (credentialsChanged && this.runtimes.has(sessionId)) {
          if (this.activeRuns.has(sessionId)) {
            this.logger.log(
              `Skipping Pi runtime restart after auth change because a run is active session=${sessionId}`,
            );
          } else {
            try {
              await this.stopRuntime(sessionId);
            } catch (error) {
              this.logger.warn(
                `Failed to stop Pi runtime after auth change session=${sessionId}: ${String(error)}`,
              );
            }
            this.emitRunState(sessionId);
            return;
          }
        }

        try {
          await this.refreshModels(sessionId, true);
          this.emitRunState(sessionId);
        } catch (error) {
          this.logger.warn(
            `Failed to refresh models after auth change session=${sessionId}: ${String(error)}`,
          );
        }
      }),
    );
  }

  async getHistory(sessionId: number, options?: { changeDetails?: 'summary' }): Promise<ClaudeTranscriptItem[]> {
    const history = await this.loadProviderHistory(sessionId);
    if (!this.turnChanges) return history;
    const session = await this.sessionsService.findOne(sessionId);
    return this.turnChanges.attachHistory(sessionId, 'pi', session.piSessionPath, history, options?.changeDetails);
  }

  private async loadProviderHistory(sessionId: number): Promise<ClaudeTranscriptItem[]> {
    const session = await this.sessionsService.findOne(sessionId);
    const state = this.ensureRuntimeState(sessionId, session.piSessionPath, session.agentSelection);

    if (state.piSessionPath) {
      try {
        const persisted = await this.readHistoryFromSessionFile(
          state.piSessionPath,
        );
        return this.overlayLiveItems(state, persisted);
      } catch (error) {
        // Pi only writes its session file once the first assistant message of
        // the session completes, so during the first turn the recorded path
        // legitimately does not exist on disk yet. Fall back to the live RPC
        // process instead of reporting an empty transcript while the run is
        // still streaming.
        this.logger.warn(
          `Pi session file not readable session=${sessionId} path=${JSON.stringify(state.piSessionPath)}: ${String(error)}`,
        );
      }
    }

    return this.readLiveHistory(sessionId, state);
  }

  async getRuntimeState(sessionId: number): Promise<PiRuntimeStatePayload> {
    const session = await this.sessionsService.findOne(sessionId);
    const state = this.ensureRuntimeState(sessionId, session.piSessionPath, session.agentSelection);
    state.cachedWorktreePath = session.worktreePath;
    state.authStatus = await this.authService.getStatus();

    // No live Pi RPC process for this session yet (e.g. before the first
    // prompt is sent): fall back to the globally cached model list instead
    // of showing an empty picker until a runtime spawns.
    if (!state.availableModels.length && this.modelsCache?.length) {
      state.availableModels = this.modelsCache;
    }
    if (!this.runtimes.has(sessionId)) {
      this.refreshGlobalModelsIfStale();
    }

    return this.toRuntimeStatePayload(sessionId, state);
  }

  async getSnapshot(sessionId: number): Promise<PiSessionSnapshotPayload> {
    const [history, runtimeState] = await Promise.all([
      this.getHistory(sessionId),
      this.getRuntimeState(sessionId),
    ]);
    return { ...runtimeState, history };
  }

  async getAutocompleteItems(
    sessionId: number,
  ): Promise<ClaudeAutocompleteItem[]> {
    // Only query a runtime that is already running. Spawning one here via
    // ensureRuntime() would persist a real piSessionPath before the user
    // ever sends a prompt (the composer calls this on every session open),
    // which makes submitPrompt() think the session already has history and
    // permanently skips auto-generating its title.
    const entry = this.runtimes.get(sessionId);
    if (!entry) return [];
    try {
      return await this.readRuntimeCommands(entry.runtime);
    } catch (error) {
      this.logger.warn(
        `Failed to load Pi autocomplete session=${sessionId}: ${String(error)}`,
      );
      return [];
    }
  }

  async getComposerCommands(sessionId: number, signal: AbortSignal): Promise<ClaudeAutocompleteItem[]> {
    const { worktreePath } = await this.sessionsService.findOne(sessionId);
    signal.throwIfAborted();
    const active = this.runtimes.get(sessionId);
    if (active) return this.readRuntimeCommands(active.runtime);
    // Ask Pi to resolve its own project, user and package skills without
    // creating a transcript or loading executable extensions during discovery.
    const probe = new PiSessionRuntime({ cwd: worktreePath, discoverSkills: true, timeoutMs: 7_500 });
    let stopping: Promise<void> | undefined;
    const stop = () => { stopping ??= probe.stop(); };
    signal.addEventListener('abort', stop, { once: true });
    try {
      return (await this.readRuntimeCommands(probe)).filter(item => item.kind === 'skill');
    } finally {
      signal.removeEventListener('abort', stop);
      stop();
      await stopping;
    }
  }

  private async readRuntimeCommands(runtime: PiSessionRuntime): Promise<ClaudeAutocompleteItem[]> {
    const response = await runtime.send<{ commands?: unknown[] }>({ type: 'get_commands' });
    return (Array.isArray(response?.commands) ? response.commands : [])
      .map(command => this.toAutocompleteItem(command))
      .filter((item): item is ClaudeAutocompleteItem => item !== null);
  }

  async forkConversation(
    request: AgentForkConversationRequest,
  ): Promise<AgentForkConversationResult> {
    if (!request.anchorMessageId || !request.anchorMessageKind) {
      throw new BadRequestException('A Pi fork anchor message is required.');
    }
    const anchorMessageId = request.anchorMessageId;
    const anchorMessageKind = request.anchorMessageKind;
    const session = await this.sessionsService.findOne(request.parentSessionId);
    const sessionPath = session.piSessionPath;
    if (!sessionPath || sessionPath === '-1') {
      throw new NotFoundException('Pi session file not found.');
    }

    const records = await this.readPiSessionRecords(sessionPath);
    const targetIndex = records.findIndex((entry, index) =>
      this.isForkAnchorEntry(entry, index, anchorMessageId, anchorMessageKind),
    );
    if (targetIndex === -1) {
      throw new NotFoundException('Message not found in Pi session.');
    }

    const target = records[targetIndex];
    const draft =
      anchorMessageKind === 'user'
        ? this.stripInjectedWorktreeContext(
            this.contentToText(asRecord(target.message)?.content),
          )
        : null;
    const anchorExcerpt =
      anchorMessageKind === 'user'
        ? draft
        : this.contentToText(asRecord(target.message)?.content);
    const retainedRecords = anchorMessageKind === 'user'
      ? piSessionBefore(records, targetIndex)
      : [...(records[0]?.type === 'session' && Object.hasOwn(records[targetIndex], 'parentId') ? [records[0]] : []),
        ...piSessionBranch(records, targetIndex).map(index => records[index])];

    if (retainedRecords.length === 0) {
      return {
        providerSessionId: null,
        draft,
        anchorExcerpt,
      };
    }

    const forkPath = await this.writePiSessionBranch(sessionPath, retainedRecords);

    return {
      providerSessionId: forkPath,
      draft,
      anchorExcerpt,
    };
  }

  async rewindConversation(
    sessionId: number,
    messageId: string,
  ): Promise<ClaudeTranscriptItem[]> {
    const trimmedMessageId = messageId.trim();
    if (!trimmedMessageId) {
      throw new BadRequestException('A messageId is required.');
    }
    this.assertNotRewinding(sessionId);
    if (
      this.activeRuns.has(sessionId) ||
      this.initializingRuns.has(sessionId)
    ) {
      throw new ConflictException(
        'Cannot edit a message while Pi is actively running.',
      );
    }

    const current = this.runtimeStates.get(sessionId);
    if (current && (current.pendingPrompts.length || this.queuedDispatches.current(current).length))
      throw new ConflictException('Resolve queued messages before editing.');
    this.rewinding.add(sessionId);
    try {
      return await this.rewindIdleConversation(sessionId, trimmedMessageId);
    } finally {
      this.rewinding.delete(sessionId);
    }
  }

  private assertNotRewinding(sessionId: number): void {
    if (this.rewinding.has(sessionId))
      throw new ConflictException('A Pi message edit is already in progress.');
  }

  private async rewindIdleConversation(sessionId: number, messageId: string): Promise<ClaudeTranscriptItem[]> {
    const generation = this.sessionGeneration(sessionId);
    await this.runtimeStarts.get(sessionId)?.catch(() => undefined);
    const session = await this.sessionsService.findOne(sessionId);
    const sessionPath = session.piSessionPath;
    if (!sessionPath || sessionPath === '-1') {
      throw new NotFoundException('Pi session file not found.');
    }

    const records = await this.readPiSessionRecords(sessionPath);
    const targetIndex = records.findIndex((entry, index) =>
      this.isEditAnchorEntry(entry, index, messageId),
    );
    if (targetIndex === -1) {
      if (
        records.some((entry, index) =>
          this.isMessageAnchorEntry(entry, index, messageId),
        )
      ) {
        throw new BadRequestException('Only user messages can be edited.');
      }
      throw new NotFoundException('Message not found in Pi session.');
    }

    const retainedRecords = piSessionBefore(records, targetIndex);
    const hasRetainedConversation = retainedRecords.some((entry) => {
      const role = asRecord(entry.message)?.role;
      return role === 'user' || role === 'assistant';
    });
    const rewoundPath = hasRetainedConversation
      ? await this.writePiSessionBranch(sessionPath, retainedRecords)
      : null;

    // A warm Pi RPC process owns the original session file and retains its
    // full in-memory history. Restart it on the next prompt so the new,
    // truncated file is the only source of conversation state.
    try {
      await this.stopRuntime(sessionId);
      this.assertSessionOwner(sessionId, generation);
      const timestamp = records[targetIndex].timestamp ?? asRecord(records[targetIndex].message)?.timestamp;
      this.sessionsService.replaceEditedConversation(sessionId, 'pi', sessionPath, rewoundPath ?? '-1',
        typeof timestamp === 'string' || typeof timestamp === 'number' ? timestamp : undefined);
    } catch (error) {
      if (rewoundPath) await fs.unlink(rewoundPath).catch(() => undefined);
      throw error;
    }

    const state = this.ensureRuntimeState(sessionId);
    state.piSessionPath = rewoundPath;
    state.runPhase = 'idle';
    state.sessionState = 'idle';
    state.canInterrupt = false;
    state.pendingPrompts = [];
    state.queuePaused = false;
    state.liveItems = [];
    state.streamingAssistantMessageId = null;
    state.pendingUserInputRequest = null;
    state.lastError = null;
    state.contextUsage = null;
    this.emitEvent({ type: 'conversation_rewound', payload: { sessionId } });
    this.emitRunState(sessionId);
    this.emitEvent({ type: 'complete', payload: { sessionId } });

    return rewoundPath ? this.transcriptItemsFromEntries(retainedRecords) : [];
  }

  async setSelectedModel(
    sessionId: number,
    model: string | null,
  ): Promise<PiRuntimeStatePayload> {
    const session = await this.sessionsService.findOne(sessionId);
    const state = this.ensureRuntimeState(sessionId, session.piSessionPath, session.agentSelection);
    const parsed = this.parseModelRef(model);
    if (parsed) {
      const runtime = await this.ensureRuntime(sessionId);
      await runtime.send({
        type: 'set_model',
        provider: parsed.provider,
        modelId: parsed.modelId,
      });
      await this.refreshStateFromRpc(sessionId);
    }
    if (session.agentSelection?.provider === 'pi')
      this.sessionsService.updateSessionAgentSelection(sessionId, 'pi', { model });
    state.selectedModel = model;
    this.emitRunState(sessionId);
    return this.toRuntimeStatePayload(sessionId, state);
  }

  async setReasoningEffort(
    sessionId: number,
    effort: string | null,
  ): Promise<PiRuntimeStatePayload> {
    const session = await this.sessionsService.findOne(sessionId);
    const state = this.ensureRuntimeState(sessionId, session.piSessionPath, session.agentSelection);
    const entry = this.runtimes.get(sessionId);
    if (effort !== null && entry) {
      await entry.runtime.send({ type: 'set_thinking_level', level: effort });
      if (this.runtimes.get(sessionId) !== entry)
        throw new Error('Pi runtime was replaced.');
    }
    if (session.agentSelection?.provider === 'pi')
      this.sessionsService.updateSessionAgentSelection(sessionId, 'pi', { reasoningEffort: effort });
    state.reasoningEffort = effort;
    if (entry) await this.refreshStateFromRpc(sessionId);
    this.emitRunState(sessionId);
    return this.toRuntimeStatePayload(sessionId, state);
  }

  async setAgentAutonomy(
    sessionId: number,
    mode: string,
  ): Promise<PiRuntimeStatePayload> {
    await this.runtimeStarts.get(sessionId);
    const configDir = this.runtimes.get(sessionId)?.agentConfigDir;
    if (configDir) {
      await fs.writeFile(
        join(configDir, 'prompt.txt'),
        buildMetaAgentPrompt(mode),
        'utf8',
      );
    }
    return this.getRuntimeState(sessionId);
  }

  async setFastMode(
    sessionId: number,
    enabled: boolean,
  ): Promise<PiRuntimeStatePayload> {
    const session = await this.sessionsService.findOne(sessionId);
    const state = this.ensureRuntimeState(sessionId, session.piSessionPath, session.agentSelection);
    state.fastMode = enabled;
    if (state.sessionMetadata) {
      state.sessionMetadata = {
        ...state.sessionMetadata,
        fastModeState: enabled ? 'on' : 'off',
      };
    }
    this.emitRunState(sessionId);
    return this.toRuntimeStatePayload(sessionId, state);
  }

  async submitPrompt(
    sessionId: number,
    prompt: string,
    titlePrompt?: string,
    images?: AgentImageInput[],
    options: AgentPromptOptions = {},
  ): Promise<void> {
    this.assertNotRewinding(sessionId);
    const trimmedPrompt = prompt.trim();
    const normalizedImages = this.normalizeImages(images);
    if (!trimmedPrompt && normalizedImages.length === 0) return;
    const generation = this.sessionGeneration(sessionId);
    this.assertSessionOwner(sessionId, generation);

    const state = this.runtimeStates.get(sessionId);
    if (
      (options.preferSteering || options.requireSteering) && !options.queue &&
      this.activeRuns.has(sessionId) && !state?.queuePaused && (options.requireSteering || !state?.pendingPrompts.length)
    ) {
      const disposition = await this.steerActivePrompt(
        sessionId, trimmedPrompt, normalizedImages, options.agentMessage, options.beforeDispatch,
      );
      if (disposition) {
        options.onAccepted?.(disposition);
        return;
      }
      this.assertSessionOwner(sessionId, generation);
    }
    if (options?.requireSteering)
      throw new ConflictException('No active turn can accept live steering.');
    if (
      this.activeRuns.has(sessionId) ||
      this.initializingRuns.has(sessionId) ||
      this.runtimeStates.get(sessionId)?.queuePaused
    ) {
      options.beforeDispatch?.('queued');
      this.queuePendingPrompt(sessionId, trimmedPrompt, images, options.agentMessage, options.human);
      options.onAccepted?.('queued');
      return;
    }

    this.initializingRuns.add(sessionId);
    let owned = false;
    let onAccepted: (() => void) | undefined;
    const receipt = options.waitForCompletion === false
      ? new Promise<void>(resolve => {
          onAccepted = () => {
            owned = true;
            options.onAccepted?.('running');
            resolve();
          };
        })
      : undefined;
    const task = this.runPrompt(
      sessionId,
      markSessionAgentTurn(trimmedPrompt, options.agentMessage),
      titlePrompt,
      normalizedImages,
      generation,
      onAccepted,
      options.beforeDispatch,
      options.onRejected,
    );
    // The previous turn can still be saving its change evidence. Cleanup waits
    // for both before the checkout is reused.
    const tracked: Promise<void> = Promise.allSettled([this.promptTasks.get(sessionId), task]).then(() => {
      if (this.promptTasks.get(sessionId) === tracked)
        this.promptTasks.delete(sessionId);
    });
    this.promptTasks.set(sessionId, tracked);
    return receipt ? Promise.race([receipt, task.then(() => {
      if (!owned) throw new ConflictException('Pi stopped before accepting the message.');
    })]) : task;
  }

  private async steerActivePrompt(
    sessionId: number,
    message: string,
    images: Array<Record<string, string>>,
    agentMessage?: true,
    beforeDispatch?: AgentPromptOptions['beforeDispatch'],
  ): Promise<'steered' | 'running' | undefined> {
    const run = this.activeRuns.get(sessionId);
    const runtime = this.runtimes.get(sessionId)?.runtime;
    if (!runtime || !run?.promptAccepted || run.agentEnded || run.interruptRequested)
      return;
    beforeDispatch?.('steered');
    run.steeringSends++;
    try {
      const receipt = await runtime.send<{ disposition?: string } | undefined>({
        type: 'prompt',
        message: agentMessage ? candidatePiAgentTurn(message, randomUUID()) : message,
        streamingBehavior: 'steer',
        ...(images.length ? { images } : {}),
      });
      return receipt?.disposition === 'started' ? 'running' : 'steered';
    } finally {
      // Pi may start a new native run if the old one ends during admission.
      // Keep ownership until the receipt can be reconciled with the stream.
      if (run.agentEnded && !run.interruptRequested && this.activeRuns.get(sessionId) === run) {
        const version = run.agentEventVersion;
        const state = await runtime.send<{ isStreaming?: boolean }>({ type: 'get_state' })
          .catch(() => undefined);
        if (state?.isStreaming && run.agentEventVersion === version) run.agentEnded = false;
      }
      run.steeringSends--;
      if (run.agentEnded && !run.steeringSends) run.resolveCompletion();
    }
  }

  private async runPrompt(
    sessionId: number,
    trimmedPrompt: string,
    titlePrompt: string | undefined,
    normalizedImages: Array<Record<string, string>>,
    generation: number,
    onAccepted?: () => void,
    beforeDispatch?: () => void,
    onRejected?: () => void,
  ): Promise<void> {
    const ownsSession = () => this.ownsSession(sessionId, generation);
    let state: PiRuntimeState | null = null;
    let runRegistered = false;
    try {
      const session = await this.sessionsService.findOne(sessionId);
      if (!ownsSession()) return;
      if (session.status === 'archived')
        throw new ConflictException('Pi session is closed.');
      const isNewSession =
        (!session.piSessionPath || session.piSessionPath === '-1') &&
        this.titleService.isAutoGeneratedName(session.name);
      this.logger.log(
        `Pi session title eligibility checked session=${sessionId} hasPiSessionPath=${Boolean(session.piSessionPath && session.piSessionPath !== '-1')} currentName=${JSON.stringify(session.name)} shouldGenerate=${isNewSession}`,
      );

      state = this.ensureRuntimeState(sessionId, session.piSessionPath, session.agentSelection);
      state.cachedWorktreePath = session.worktreePath;
      state.runPhase = 'running';
      state.sessionState = 'running';
      state.canInterrupt = true;
      state.lastError = null;
      state.liveItems = [];
      state.streamingAssistantMessageId = null;
      this.emitRunState(sessionId);

      const runtime = await this.ensureRuntime(sessionId);
      if (!ownsSession()) return;

      // A runtime deadline (or manual stop) can arrive before a cold runtime
      // is ready. Do not dispatch its prompt after that stop has been requested.
      if (this.interruptedInitializations.delete(sessionId)) {
        this.initializingRuns.delete(sessionId);
        this.finalizeInterruptedRun(sessionId);
        this.scheduleIdleShutdown(sessionId);
        if (!state.queuePaused) this.dispatchQueuedPrompt(sessionId, state);
        return;
      }

      if (isNewSession) {
        const effectiveTitlePrompt = (titlePrompt ?? trimmedPrompt).trim();
        if (effectiveTitlePrompt) {
          this.logger.log(
            `Pi session title generation scheduled session=${sessionId} worktreePath=${JSON.stringify(session.worktreePath)} promptLength=${effectiveTitlePrompt.length}`,
          );
          setImmediate(() => {
            void this.generateAndSaveSessionTitle(
              sessionId,
              session.worktreePath,
              effectiveTitlePrompt,
              generation,
            );
          });
        } else {
          this.logger.warn(
            `Pi session title generation skipped session=${sessionId} reason=empty_prompt`,
          );
        }
      }

      let resolveCompletion = () => {};
      const completionPromise = new Promise<void>((resolve) => {
        resolveCompletion = resolve;
      });
      const run: PiActiveRun = {
        completionPromise,
        resolveCompletion,
        interruptRequested: false,
        promptAccepted: false,
        agentEnded: false,
        waitForSettled: supportsAgentSettled(state.authStatus?.version),
        agentEventVersion: 0,
        steeringSends: 0,
        userInputRequests: new Map(),
      };
      this.activeRuns.set(sessionId, run);
      runRegistered = true;
      this.initializingRuns.delete(sessionId);

      let changeCapture: TurnChangeCapture | undefined;
      let completed = false;
      let accepted = false;
      try {
        changeCapture = await this.turnChanges?.begin(
          sessionId,
          'pi',
          session.worktreePath,
        );
        if (
          !ownsSession() ||
          this.activeRuns.get(sessionId) !== run ||
          run.interruptRequested
        )
          return;
        await this.sessionsService.updateStatus(sessionId, 'active');
        if (
          !ownsSession() ||
          this.activeRuns.get(sessionId) !== run ||
          run.interruptRequested
        )
          return;
        beforeDispatch?.();
        await runtime.send({
          type: 'prompt',
          message: trimmedPrompt,
          ...(state.fastMode ? { fastMode: true } : {}),
          ...(normalizedImages.length ? { images: normalizedImages } : {}),
        });
        accepted = true;
        run.promptAccepted = true;
        onAccepted?.();
        await completionPromise;
        if (!ownsSession() || this.activeRuns.get(sessionId) !== run) return;
        if (run.interruptRequested) { this.finalizeInterruptedRun(sessionId); return; }
        if (run.assistantError) throw new Error(run.assistantError);
        this.finishRun(sessionId);
        completed = !state.lastError;
      } catch (error) {
        if (!ownsSession() || this.activeRuns.get(sessionId) !== run) return;
        if (run?.interruptRequested) {
          this.finalizeInterruptedRun(sessionId);
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        this.queuedDispatches.clear(state);
        state.lastError = message;
        if (state.pendingPrompts.length) state.queuePaused = true;
        state.runPhase = 'error';
        state.sessionState = 'idle';
        state.canInterrupt = false;
        this.emitEvent({ type: 'error', payload: { sessionId, message } });
        this.emitRunState(sessionId);
        if (!accepted && error instanceof PiCommandRejected) onRejected?.();
        if (onAccepted && !accepted) throw error;
      } finally {
        if (completed && ownsSession() && this.activeRuns.get(sessionId) === run && !run.interruptRequested) {
          try {
            await this.sessionsService.markCompletionUnreviewed(sessionId, 'completed');
          } catch (error) {
            this.logger.warn(`Failed to record Pi completion for session ${sessionId}: ${String(error)}`);
          }
        }
        if (this.activeRuns.get(sessionId) === run)
          this.activeRuns.delete(sessionId);
        if (ownsSession()) this.scheduleIdleShutdown(sessionId);
        if (
          ownsSession() &&
          !state.lastError &&
          !state.queuePaused &&
          state.pendingPrompts.length > 0
        ) {
          this.dispatchQueuedPrompt(sessionId, state);
        }
        // Diffing a large checkout can take far longer than the turn. The
        // session is already free for the next message while it runs.
        await this.publishTurnChanges(sessionId, state, changeCapture, ownsSession);
      }
    } catch (error) {
      if (!ownsSession()) return;
      this.initializingRuns.delete(sessionId);
      this.interruptedInitializations.delete(sessionId);
      if (!runRegistered && state) {
        const message = error instanceof Error ? error.message : String(error);
        state.lastError = message;
        state.runPhase = 'error';
        state.sessionState = 'idle';
        state.canInterrupt = false;
        this.emitEvent({ type: 'error', payload: { sessionId, message } });
        this.emitRunState(sessionId);
      }
      throw error;
    } finally {
      if (ownsSession()) this.initializingRuns.delete(sessionId);
    }
  }

  private async publishTurnChanges(
    sessionId: number, state: PiRuntimeState, capture: TurnChangeCapture | undefined, ownsSession: () => boolean,
  ): Promise<void> {
    try {
      const changes = await this.turnChanges?.finish(capture, state.piSessionPath);
      if (!changes || !ownsSession()) return;
      if (!this.activeRuns.has(sessionId) && !this.initializingRuns.has(sessionId)) this.pushItem(sessionId, changes);
      // The saved marker belongs to the turn before the one now streaming.
      else this.emitEvent({ type: 'message_start', payload: { sessionId, item: changes, historyChanged: true } });
    } catch (error) {
      this.logger.warn(`Could not publish Pi changes for session ${sessionId}: ${String(error)}`);
    }
  }

  private queuePendingPrompt(
    sessionId: number,
    prompt: string,
    images?: AgentImageInput[],
    agentMessage?: true,
    human?: boolean,
  ): void {
    const state = this.ensureRuntimeState(sessionId);
    state.pendingPrompts = [
      ...state.pendingPrompts,
      {
        id: randomUUID(),
        prompt,
        ...(agentMessage ? { agentMessage } : {}),
        queuedAt: new Date().toISOString(),
        ...(images?.length ? { images } : {}),
      },
    ];
    if (
      this.activeRuns.get(sessionId)?.interruptRequested ||
      this.interruptedInitializations.has(sessionId)
    ) {
      // Stop holds earlier and automatic messages. One the user sends after
      // pressing Stop is their next instruction, so it follows the stopped turn.
      if (human && !state.queuePaused) this.sentAfterStop.add(state);
      else state.queuePaused = true;
    }
    this.emitRunState(sessionId);
  }

  async interrupt(sessionId: number): Promise<void> {
    const state = this.ensureRuntimeState(sessionId);
    this.sentAfterStop.delete(state);
    if (state.pendingPrompts.length > 0) {
      state.queuePaused = true;
      this.emitRunState(sessionId);
    }
    const run = this.activeRuns.get(sessionId);
    if (!run) {
      if (this.initializingRuns.has(sessionId)) {
        this.interruptedInitializations.add(sessionId);
      }
      return;
    }
    run.interruptRequested = true;
    const runtime = this.runtimes.get(sessionId)?.runtime;
    for (const request of run.userInputRequests.values()) {
      runtime?.respondToExtensionUi({
        type: 'extension_ui_response',
        id: request.rpcRequestId,
        cancelled: true,
      });
    }
    run.userInputRequests.clear();
    await runtime?.send({ type: 'abort' }).catch(() => undefined);
  }

  async cancelPendingPrompt(sessionId: number, id: string): Promise<void> {
    const state = this.ensureRuntimeState(sessionId);
    state.pendingPrompts = state.pendingPrompts.filter(
      (prompt) => prompt.id !== id,
    );
    if (state.pendingPrompts.length === 0) state.queuePaused = false;
    this.emitRunState(sessionId);
  }

  async steerPendingPrompt(sessionId: number, id: string): Promise<void> {
    const state = this.ensureRuntimeState(sessionId);
    const selected = state.pendingPrompts.find((prompt) => prompt.id === id);
    if (!selected || this.queuedDispatches.current(state).some(prompt => prompt.id === id)) return;

    if (this.activeRuns.has(sessionId)) {
      const finishDispatch = this.queuedDispatches.begin(state, selected);
      state.pendingPrompts = state.pendingPrompts.filter(prompt => prompt !== selected);
      try {
        const disposition = await this.steerActivePrompt(
          sessionId, selected.prompt, this.normalizeImages(selected.images), selected.agentMessage,
        );
        if (!disposition)
          throw new ConflictException('No active Pi turn can accept live steering.');
        await this.cancelPendingPrompt(sessionId, id);
      } catch (error) {
        if (finishDispatch() && this.runtimeStates.get(sessionId) === state) {
          state.pendingPrompts = [selected, ...state.pendingPrompts];
          state.queuePaused = true;
          this.emitRunState(sessionId);
        }
        throw error;
      }
      return;
    }
    state.pendingPrompts = [
      selected,
      ...state.pendingPrompts.filter((prompt) => prompt.id !== id),
    ];
    await this.resumePendingPrompts(sessionId);
  }

  resumePendingPrompts(sessionId: number): Promise<void> {
    const state = this.ensureRuntimeState(sessionId);
    if (!state.pendingPrompts.length) return Promise.resolve();
    state.queuePaused = false;
    state.lastError = null;
    if (
      this.activeRuns.has(sessionId) ||
      this.initializingRuns.has(sessionId)
    ) {
      this.emitRunState(sessionId);
      return Promise.resolve();
    }
    this.dispatchQueuedPrompt(sessionId, state);
    return Promise.resolve();
  }

  private dispatchQueuedPrompt(sessionId: number, state: PiRuntimeState): void {
    const [next, ...rest] = state.pendingPrompts;
    if (!next) return;
    const generation = this.sessionGeneration(sessionId);
    this.sentAfterStop.delete(state);
    state.pendingPrompts = rest;
    const finishDispatch = this.queuedDispatches.begin(state, next);
    this.emitRunState(sessionId);
    let unsent = true;
    setImmediate(() => {
      if (this.runtimeStates.get(sessionId) !== state || !this.ownsSession(sessionId, generation)) return;
      void this.submitPrompt(
        sessionId,
        next.prompt,
        undefined,
        next.images,
        {
          ...(next.agentMessage ? { agentMessage: true as const } : {}),
          beforeDispatch: () => { unsent = false; },
          onRejected: () => { unsent = true; },
        },
      ).catch((error) => {
        this.logger.error(
          `Queued Pi prompt failed session=${sessionId}: ${String(error)}`,
        );
      }).finally(() => {
        // Put back a message that provably never reached Pi, for the user to resume.
        if (unsent && this.runtimeStates.get(sessionId) === state && this.ownsSession(sessionId, generation)) {
          state.pendingPrompts = [next, ...state.pendingPrompts];
          state.queuePaused = true;
          this.emitRunState(sessionId);
        }
        if (finishDispatch() && this.runtimeStates.get(sessionId) === state)
          this.emitRunState(sessionId);
      });
    });
  }

  clearPendingPrompts(sessionId: number): Promise<void> {
    const state = this.ensureRuntimeState(sessionId);
    if (!state.pendingPrompts.length && !state.queuePaused && !this.queuedDispatches.current(state).length)
      return Promise.resolve();
    this.queuedDispatches.clear(state);
    state.pendingPrompts = [];
    state.queuePaused = false;
    this.emitRunState(sessionId);
    return Promise.resolve();
  }

  async answerUserInput(
    sessionId: number,
    requestId: string,
    action: 'accept' | 'decline' | 'cancel' = 'accept',
    content?: Record<string, string | number | boolean | string[]>,
  ): Promise<void> {
    const run = this.activeRuns.get(sessionId);
    const pending = run?.userInputRequests.get(requestId);
    if (!pending) return;
    if (!run) return;
    run.userInputRequests.delete(requestId);
    const state = this.ensureRuntimeState(sessionId);
    state.pendingUserInputRequest = null;
    this.emitRunState(sessionId);

    const runtime = this.runtimes.get(sessionId)?.runtime;
    if (!runtime) return;
    runtime.respondToExtensionUi(
      this.toExtensionUiResponse(
        pending.rpcRequestId,
        pending.method,
        action,
        content,
      ),
    );
  }

  cleanupSession(sessionId: number): Promise<void> {
    const pending = this.cleanups.get(sessionId);
    if (pending) return pending;
    this.sessionGenerations.set(
      sessionId,
      this.sessionGeneration(sessionId) + 1,
    );
    this.turnChanges?.cancelSession(sessionId);
    this.initializingRuns.delete(sessionId);
    this.interruptedInitializations.delete(sessionId);
    const start = this.runtimeStarts.get(sessionId);
    const prompt = this.promptTasks.get(sessionId);
    const cleanup = (async () => {
      try {
        await this.stopRuntime(sessionId);
      } finally {
        await Promise.allSettled([start, prompt]);
        this.activeRuns.delete(sessionId);
        this.runtimeStates.delete(sessionId);
        this.mcpStatuses.delete(sessionId);
      }
    })().finally(() => {
      if (this.cleanups.get(sessionId) === cleanup)
        this.cleanups.delete(sessionId);
    });
    this.cleanups.set(sessionId, cleanup);
    return cleanup;
  }

  onClientAttached(sessionId: number): void {
    if (this.modelsRefreshDestroyed) return;
    this.clientCounts.set(
      sessionId,
      (this.clientCounts.get(sessionId) ?? 0) + 1,
    );
    const entry = this.runtimes.get(sessionId);
    if (!entry) return;
    entry.attachedClients = this.clientCounts.get(sessionId) ?? 0;
    this.clearIdleTimer(entry);
  }

  onClientDetached(sessionId: number): void {
    const count = Math.max(0, (this.clientCounts.get(sessionId) ?? 0) - 1);
    if (count) this.clientCounts.set(sessionId, count);
    else this.clientCounts.delete(sessionId);
    const entry = this.runtimes.get(sessionId);
    if (!entry) return;
    entry.attachedClients = this.clientCounts.get(sessionId) ?? 0;
    this.scheduleIdleShutdown(sessionId);
  }

  async onModuleDestroy(): Promise<void> {
    this.modelsRefreshDestroyed = true;
    if (this.modelsRefreshTimer) {
      clearInterval(this.modelsRefreshTimer);
      this.modelsRefreshTimer = null;
    }
    await Promise.all(
      [
        ...new Set([
          ...this.runtimes.keys(),
          ...this.runtimeStarts.keys(),
          ...this.promptTasks.keys(),
        ]),
      ].map((id) => this.cleanupSession(id)),
    );
    this.clientCounts.clear();
  }

  async reloadMcpConfiguration(sessionId: number): Promise<void> {
    if (this.activeRuns.has(sessionId) || this.initializingRuns.has(sessionId) || this.runtimeStarts.has(sessionId))
      throw new ConflictException('Finish the current response before reloading tools. Your configuration is saved.');
    await this.stopRuntime(sessionId);
    this.mcpStatuses.delete(sessionId);
  }

  async getMcpSnapshot(sessionId: number): Promise<ClaudeMcpSnapshot> {
    const servers: ClaudeMcpSnapshot['servers'] = (this.mcpStatuses.get(sessionId) ?? []).map(server => ({
      entryId: `pi:runtime:${server.name}`, name: server.name, scope: 'runtime', transport: 'unknown',
      configLocation: 'Pi extension', enabled: server.status !== 'disabled', connectionStatus: server.status,
      configStatus: 'valid', error: server.error, tools: server.tools,
      counts: { tools: server.tools.length, resources: 0, prompts: 0, loadedContextTools: server.tools.length },
      actions: { canToggle: false, canRecheck: false, canAuth: false, canReauth: false, canViewTools: server.tools.length > 0 },
    }));
    return { servers, diagnostics: [], summary: { connected: servers.filter(s => s.connectionStatus === 'connected').length, needsAuth: servers.filter(s => s.connectionStatus === 'needs-auth').length, failed: servers.filter(s => s.connectionStatus === 'failed').length, disabled: servers.filter(s => !s.enabled).length, malformed: 0, total: servers.length }, lastUpdatedAt: new Date().toISOString() };
  }

  private async ensureRuntime(sessionId: number): Promise<PiSessionRuntime> {
    this.assertNotRewinding(sessionId);
    const generation = this.sessionGeneration(sessionId);
    this.assertSessionOwner(sessionId, generation);
    const pending = this.runtimeStarts.get(sessionId);
    if (pending) return pending;
    const start = this.createRuntime(sessionId, generation).finally(() => {
      if (this.runtimeStarts.get(sessionId) === start) {
        this.runtimeStarts.delete(sessionId);
      }
    });
    this.runtimeStarts.set(sessionId, start);
    return start;
  }

  private sessionGeneration(sessionId: number): number {
    return this.sessionGenerations.get(sessionId) ?? 0;
  }

  private ownsSession(sessionId: number, generation: number): boolean {
    return (
      !this.modelsRefreshDestroyed &&
      !this.cleanups.has(sessionId) &&
      this.sessionGeneration(sessionId) === generation
    );
  }

  private assertSessionOwner(sessionId: number, generation: number): void {
    if (!this.ownsSession(sessionId, generation))
      throw new ConflictException('Pi session is closed.');
  }

  private async createRuntime(
    sessionId: number,
    generation: number,
  ): Promise<PiSessionRuntime> {
    const existing = this.runtimes.get(sessionId);
    if (existing) {
      this.clearIdleTimer(existing);
      return existing.runtime;
    }

    const session = await this.sessionsService.findOne(sessionId);
    this.assertSessionOwner(sessionId, generation);
    if (session.status === 'archived')
      throw new ConflictException('Pi session is closed.');
    const state = this.ensureRuntimeState(sessionId, session.piSessionPath, session.agentSelection);
    state.cachedWorktreePath = session.worktreePath;
    let agentConfigDir: string | undefined;
    let entry: PiRuntimeEntry | undefined;
    try {
      const token = await this.mcpAgentTokens.ensureToken(sessionId);
      this.assertSessionOwner(sessionId, generation);
      if (session.surface === 'agent') {
        agentConfigDir = await fs.mkdtemp(join(tmpdir(), 'elevenex-pi-agent-'));
        this.assertSessionOwner(sessionId, generation);
        await fs.writeFile(
          join(agentConfigDir, 'prompt.txt'),
          buildMetaAgentPrompt(session.agentAutonomyMode),
          'utf8',
        );
        this.assertSessionOwner(sessionId, generation);
      }
      const agentEnv: NodeJS.ProcessEnv = {
        ELEVENEX_AGENT_TOKEN: token,
        ELEVENEX_AGENT_PROMPT: agentConfigDir
          ? join(agentConfigDir, 'prompt.txt')
          : '',
        ELEVENEX_MCP_URL: elevenexMcpUrl(),
        ELEVENEX_MCP_CWD: session.worktreePath,
      };
      const extensionPath = await this.agentExtensionPath();
      this.assertSessionOwner(sessionId, generation);
      const runtime = new PiSessionRuntime({
        cwd: session.worktreePath,
        sessionPath: state.piSessionPath,
        // The extension reports native context usage for both coding and mission sessions.
        extensionPath,
        waitForAgentReady: true,
        env: agentEnv,
      });
      entry = {
        runtime,
        sessionId,
        worktreePath: session.worktreePath,
        attachedClients: this.clientCounts.get(sessionId) ?? 0,
        idleTimer: null,
        lastIdleAt: Date.now(),
        agentConfigDir,
      };
      this.runtimes.set(sessionId, entry);

      runtime.on('event', (event: PiSessionRuntimeEvent) => {
        if (this.runtimes.get(sessionId) !== entry) return;
        this.handlePiEvent(sessionId, event);
      });
      runtime.on('extension_ui_request', (request: PiRpcExtensionUiRequest) => {
        if (this.runtimes.get(sessionId) !== entry) return;
        this.handleExtensionUiRequest(sessionId, request);
      });
      runtime.on('exit', (details: { message?: string; stderr?: string }) => {
        if (this.runtimes.get(sessionId) !== entry) return;
        this.handleRuntimeExit(sessionId, details);
      });

      await runtime.start();
      this.assertSessionOwner(sessionId, generation);
      if (this.runtimes.get(sessionId) !== entry)
        throw new Error('Pi runtime was replaced.');
      await this.applyConfiguredDefaultModel(sessionId, runtime, session.agentSelection);
      this.assertSessionOwner(sessionId, generation);
      if (this.runtimes.get(sessionId) !== entry)
        throw new Error('Pi runtime was replaced.');
      if (state.reasoningEffort !== null) {
        await runtime.send({
          type: 'set_thinking_level',
          level: state.reasoningEffort,
        });
        this.assertSessionOwner(sessionId, generation);
        if (this.runtimes.get(sessionId) !== entry)
          throw new Error('Pi runtime was replaced.');
      }
      await this.refreshStateFromRpc(sessionId);
      this.assertSessionOwner(sessionId, generation);
      if (this.runtimes.get(sessionId) !== entry)
        throw new Error('Pi runtime was replaced.');
    } catch (error) {
      if (entry && this.runtimes.get(sessionId) === entry)
        await this.stopRuntime(sessionId);
      else if (agentConfigDir)
        await fs.rm(agentConfigDir, { recursive: true, force: true });
      throw error;
    }
    this.enforceIdleRuntimeCap();
    return entry.runtime;
  }

  /**
   * Pi only changes model on an explicit `set_model` RPC, so the configured
   * default has to be pushed to a freshly started process — seeding runtime
   * state alone would display a model the process isn't actually using.
   * Resuming an existing Pi session keeps whatever model it was left on.
   */
  private async applyConfiguredDefaultModel(
    sessionId: number,
    runtime: PiSessionRuntime,
    agentSelection?: SessionAgentSelection | null,
  ): Promise<void> {
    const state = this.ensureRuntimeState(sessionId);
    const pinned = agentSelection?.provider === 'pi' ? agentSelection.model : undefined;
    if (state.piSessionPath && pinned === undefined) {
      return;
    }

    const configured = pinned === undefined
      ? this.settingsService.getAgentProviderDefaults('pi').model
      : pinned;
    const parsed = this.parseModelRef(configured);
    if (!parsed) {
      return;
    }

    try {
      await runtime.send({
        type: 'set_model',
        provider: parsed.provider,
        modelId: parsed.modelId,
      });
    } catch (error) {
      if (pinned !== undefined) throw error;
      // A default that Pi rejects (renamed/unavailable model) must not stop the
      // session from starting; it just falls back to Pi's own choice.
      this.logger.warn(
        `Could not apply the default Pi model session=${sessionId} model=${JSON.stringify(configured)}: ${String(error)}`,
      );
    }
  }

  private async agentExtensionPath(): Promise<string> {
    const bundled = join(__dirname, 'pi-agent-extension.mjs');
    try {
      await fs.access(bundled);
      return bundled;
    } catch {
      return join(__dirname, 'pi-agent-extension.js');
    }
  }

  private async refreshStateFromRpc(sessionId: number): Promise<void> {
    const entry = this.runtimes.get(sessionId);
    const runtime = entry?.runtime;
    if (!runtime) return;
    const state = this.ensureRuntimeState(sessionId);
    const rpcState = await runtime.send<Record<string, unknown>>({
      type: 'get_state',
    });
    if (this.runtimes.get(sessionId) !== entry) return;
    const sessionFile =
      typeof rpcState.sessionFile === 'string' ? rpcState.sessionFile : null;
    if (sessionFile && state.piSessionPath !== sessionFile) {
      state.piSessionPath = sessionFile;
      this.emitEvent({
        type: 'session_created',
        payload: { sessionId, claudeSessionId: sessionFile },
      });
      await this.sessionsService.updatePiSessionPath(sessionId, sessionFile);
      if (this.runtimes.get(sessionId) !== entry) return;
    }
    const model = this.modelRefFromModelObject(rpcState.model);
    if (model) state.selectedModel = model;
    if (typeof rpcState.thinkingLevel === 'string')
      state.reasoningEffort = rpcState.thinkingLevel;
    state.authStatus = await this.authService.getStatus();
    if (this.runtimes.get(sessionId) !== entry) return;
    this.emitSessionMetadata(sessionId);
    await this.refreshModels(sessionId);
    if (
      this.runtimes.get(sessionId) !== entry ||
      !model ||
      state.selectedModel !== model ||
      entry.thinkingCapabilities?.model === model
    ) return;
    const capabilities = { model };
    entry.thinkingCapabilities = capabilities;
    // Older Pi CLIs may not implement this read. Retain model metadata then.
    const thinking = await runtime
      .send<{ levels?: unknown }>({ type: 'get_available_thinking_levels' })
      .catch(() => null);
    if (
      this.runtimes.get(sessionId) !== entry ||
      entry.thinkingCapabilities !== capabilities ||
      state.selectedModel !== model
    ) return;
    if (Array.isArray(thinking?.levels)) {
      const levels = thinking.levels.filter(
        (level): level is string =>
          typeof level === 'string' && level.length > 0,
      );
      state.availableModels = state.availableModels.map((option) =>
        option.id === model
          ? {
              ...option,
              reasoningEfforts: levels,
              supportsEffort: levels.length > 0,
            }
          : option,
      );
    }
  }

  private async generateAndSaveSessionTitle(
    sessionId: number,
    worktreePath: string,
    prompt: string,
    generation = this.sessionGeneration(sessionId),
  ): Promise<void> {
    if (!this.ownsSession(sessionId, generation)) return;
    try {
      this.logger.log(
        `Pi session title generation started session=${sessionId} worktreePath=${JSON.stringify(worktreePath)} promptLength=${prompt.length}`,
      );
      const title = await this.titleService.generate(
        worktreePath,
        prompt,
        'pi',
      );
      if (!this.ownsSession(sessionId, generation)) return;
      if (!title) {
        this.logger.warn(
          `Pi session title generation produced no title session=${sessionId}`,
        );
        return;
      }
      const updated = await this.sessionsService.renameFromGeneratedTitle(
        sessionId,
        title,
      );
      this.logger.log(
        `Pi session title generation saved session=${sessionId} title=${JSON.stringify(title)} persistedName=${JSON.stringify(updated?.name ?? null)}`,
      );
    } catch (error) {
      this.logger.warn(
        `Session title generation failed session=${sessionId}: ${String(error)}`,
      );
    }
  }

  private refreshModels(sessionId: number, force = false): Promise<void> {
    const entry = this.runtimes.get(sessionId);
    if (!entry) return Promise.resolve();
    if (entry.modelsRead) return entry.modelsRead;
    if (!force && Date.now() - (entry.modelsReadAt ?? -Infinity) < MODELS_CACHE_TTL_MS)
      return Promise.resolve();
    entry.modelsRead = this.readRuntimeModels(entry).finally(() => {
      entry.modelsReadAt = Date.now();
      entry.modelsRead = undefined;
    });
    return entry.modelsRead;
  }

  private async readRuntimeModels(entry: PiRuntimeEntry): Promise<void> {
    const { sessionId, runtime } = entry;
    const state = this.ensureRuntimeState(sessionId);
    try {
      const response = await runtime.send<{ models?: unknown[] }>({
        type: 'get_available_models',
      });
      if (this.runtimes.get(sessionId) !== entry) return;
      if (!Array.isArray(response?.models)) return;
      const models = response.models
        .map((model) => this.toModelOption(model))
        .filter((model): model is ClaudeModelOption => Boolean(model));
      entry.thinkingCapabilities = undefined;
      state.availableModels = models;
      // A warm process can seed a cold cache. Once a current CLI probe has
      // succeeded, older/project-specific processes must not replace it.
      if (models.length && !this.modelsCacheFromGlobalProbe) {
        this.modelsCache = models;
        this.modelsCacheAt = Date.now();
      }
    } catch {
      if (this.runtimes.get(sessionId) !== entry) return;
      if (!state.availableModels.length && this.modelsCache)
        state.availableModels = [...this.modelsCache];
    }
  }

  /**
   * Refreshes the process-wide model list cache by spawning a short-lived Pi
   * RPC process, independent of any session's worktree/runtime. Concurrent
   * calls are coalesced into a single in-flight refresh.
   */
  private refreshGlobalModels(
    reason: string,
    force = false,
  ): Promise<ClaudeModelOption[]> {
    if (this.modelsRefreshDestroyed)
      return Promise.resolve(this.modelsCache ?? []);
    if (this.forcedModelsRefreshPromise) return this.forcedModelsRefreshPromise;
    if (!force) return this.loadGlobalModels(reason);
    // A probe started before an installation/credential change cannot satisfy
    // an explicit reload. Queue one fresh probe after it, coalescing callers.
    this.forcedModelsRefreshPromise = (async () => {
      await this.modelsRefreshPromise;
      if (this.modelsRefreshDestroyed) return this.modelsCache ?? [];
      return this.loadGlobalModels(reason, true);
    })().finally(() => {
      this.forcedModelsRefreshPromise = null;
    });
    return this.forcedModelsRefreshPromise;
  }

  private async loadGlobalModels(
    reason: string,
    force = false,
  ): Promise<ClaudeModelOption[]> {
    if (this.modelsRefreshPromise) return this.modelsRefreshPromise;
    if (!force && Date.now() - this.modelsCacheAt < MODELS_CACHE_TTL_MS) {
      return this.modelsCache ?? [];
    }

    const refreshPromise = (async () => {
      const runtime = new PiSessionRuntime({
        cwd: tmpdir(),
        timeoutMs: 15_000,
      });
      try {
        await runtime.start();
        const response = await runtime.send<{ models?: unknown[] }>({
          type: 'get_available_models',
        });
        const models = (Array.isArray(response?.models) ? response.models : [])
          .map((model) => this.toModelOption(model))
          .filter((model): model is ClaudeModelOption => Boolean(model));
        if (models.length) {
          this.modelsCacheFromGlobalProbe = true;
          const changed =
            JSON.stringify(this.modelsCache) !== JSON.stringify(models);
          this.modelsCache = models;
          if (changed) {
            for (const [sessionId, state] of this.runtimeStates) {
              const merged = new Map(models.map((model) => [model.id, model]));
              for (const model of state.availableModels) {
                merged.set(model.id, { ...merged.get(model.id), ...model });
              }
              state.availableModels = [...merged.values()];
              this.emitRunState(sessionId);
            }
          }
        }
        this.modelsRefreshError = models.length
          ? null
          : 'Pi did not report any models. Check that its CLI is installed and signed in.';
        this.modelsCacheAt = Date.now();
        this.logger.debug(
          `Refreshed Pi models cache reason=${reason} count=${models.length}`,
        );
        return this.modelsCache ?? [];
      } catch (error) {
        this.modelsRefreshError =
          'Could not refresh Pi models. Check that its CLI is installed and signed in.';
        // Keep serving the last known-good list rather than clearing it out
        // on a transient failure (e.g. Pi CLI briefly unavailable).
        this.modelsCacheAt = Date.now();
        this.logger.debug(
          `Failed to refresh Pi models cache reason=${reason}: ${String(error)}`,
        );
        return this.modelsCache ?? [];
      } finally {
        await runtime.stop().catch(() => undefined);
      }
    })();

    this.modelsRefreshPromise = refreshPromise.finally(() => {
      this.modelsRefreshPromise = null;
    });
    return this.modelsRefreshPromise;
  }

  private refreshGlobalModelsIfStale(): void {
    if (Date.now() - this.modelsCacheAt < MODELS_CACHE_TTL_MS) return;
    this.refreshGlobalModels('stale_on_read').catch(() => undefined);
  }

  private handlePiEvent(sessionId: number, event: PiSessionRuntimeEvent): void {
    const state = this.ensureRuntimeState(sessionId);
    state.activity ??= { retry: null, compact: null, notifications: [] };
    if (applyPiActivity(state.activity, event)) { this.emitRunState(sessionId); return; }
    switch (event.type) {
      case 'agent_start': {
        const run = this.activeRuns.get(sessionId);
        if (run) {
          run.agentEnded = false;
          run.agentEventVersion++;
        }
        state.activity.retry = null;
        return;
      }
      case 'agent_end': {
        const run = this.activeRuns.get(sessionId);
        if (run && Array.isArray(event.messages)) {
          const assistant = event.messages.findLast(message => message?.role === 'assistant');
          if (assistant) run.assistantError = assistantFailure(assistant);
        }
        if (!run || run.waitForSettled || event.willRetry === true) return;
        this.resolveActiveRun(sessionId);
        return;
      }
      case 'agent_settled': {
        const run = this.activeRuns.get(sessionId);
        if (!run) return;
        if (event.aborted === true) run.interruptRequested = true;
        this.resolveActiveRun(sessionId);
        return;
      }
      case 'message_start':
      case 'message_end':
        this.handleMessageEvent(sessionId, event);
        return;
      case 'message_update':
        this.handleMessageUpdate(sessionId, event);
        return;
      case 'tool_execution_start': {
        const toolUseId = String(event.toolCallId ?? randomUUID());
        const toolName = String(event.toolName ?? 'Tool');
        const providerToolInput = this.normalizePiToolInput(
          toolName,
          event.args,
        );
        const canonicalTool = canonicalizeAgentTool(
          toolName,
          providerToolInput,
        );
        const capture = this.turnChanges?.forSession(sessionId, 'pi');
        if (canonicalTool.toolKind === 'bash')
          void this.turnChanges?.startCommand(capture, toolUseId, toolName);
        else if (canonicalTool.toolKind === 'write' || canonicalTool.toolKind === 'edit')
          void this.turnChanges?.startEditor(capture, toolUseId, canonicalTool.toolKind === 'edit' ? 'Edit' : 'Write',
            canonicalTool.toolInput);
        this.pushItem(
          sessionId,
          {
            id: `${toolUseId}:tool_use`,
            kind: 'tool_use',
            toolUseId,
            toolName,
            providerToolName: toolName,
            toolKind: canonicalTool.toolKind,
            toolDisplayName: canonicalTool.toolDisplayName,
            toolInput: canonicalTool.toolInput,
            providerToolInput,
            sourceMessageId: toolUseId,
            timestamp: new Date().toISOString(),
            receivedAt: new Date().toISOString(),
          },
          'tool_use',
        );
        return;
      }
      case 'tool_execution_update':
        return;
      case 'tool_execution_end':
        if (typeof event.toolCallId === 'string')
          this.turnChanges?.piToolEnd(this.turnChanges.forSession(sessionId, 'pi'), event.toolCallId, event.result, Boolean(event.isError));
        this.pushItem(
          sessionId,
          {
            id: `${String(event.toolCallId ?? randomUUID())}:tool_result`,
            kind: 'tool_result',
            toolUseId: String(event.toolCallId ?? ''),
            toolName: String(event.toolName ?? 'Tool'),
            content: this.stringifyToolResult(event.result),
            ...(String(event.toolName ?? '').startsWith('mcp__elevenex__') ? { providerToolResult: event.result } : {}),
            isError: Boolean(event.isError),
            timestamp: new Date().toISOString(),
            authoredAt: new Date().toISOString(),
          },
          'tool_result',
        );
        return;
      case 'extension_error':
        this.emitError(
          sessionId,
          `Pi extension error: ${String(event.error ?? 'unknown error')}`,
        );
        return;
      case 'error':
        this.emitError(sessionId, String(event.message ?? 'Pi runtime error'));
        return;
      default:
        return;
    }
  }

  private handleMessageEvent(
    sessionId: number,
    event: PiSessionRuntimeEvent,
  ): void {
    const message = event.message as Record<string, unknown> | undefined;
    if (!message) return;
    const state = this.ensureRuntimeState(sessionId);
    if (event.type === 'message_start') {
      // Pi's RPC/JSON mode strips `message` from `message_update` (Pi 1.x
      // toJsonEvent), so the assistant `message_start` partial is the only
      // streamed event carrying the native timestamp the saved session uses.
      // Key the stream here so live and saved items share one identity.
      if (message.role === 'assistant' && !state.streamingAssistantMessageId)
        state.streamingAssistantMessageId = this.liveMessageId(state, message);
      return;
    }
    if (event.type !== 'message_end') return;
    // Reuse the streamed identity when publishing the final message.
    const id = message.role === 'assistant' && state.streamingAssistantMessageId
      ? state.streamingAssistantMessageId : this.liveMessageId(state, message);
    for (const row of this.messageToTranscriptItems(message, id)) {
      const stateMarker = state.agentTurnCandidate;
      const item = this.confirmAgentTurn(row, stateMarker);
      if (item !== row) state.agentTurnCandidate = undefined;
      const type =
        item.kind === 'tool_result'
          ? 'tool_result'
          : item.kind === 'tool_use'
            ? 'tool_use'
            : item.kind === 'thinking'
              ? 'thinking_start'
              : 'message_start';
      this.pushItem(sessionId, item, type);
    }
    if (message.role === 'assistant') {
      state.streamingAssistantMessageId = null;
      const run = this.activeRuns.get(sessionId);
      if (run) run.assistantError = assistantFailure(message);
    }
  }

  private handleMessageUpdate(
    sessionId: number,
    event: PiSessionRuntimeEvent,
  ): void {
    const update = event.assistantMessageEvent as
      | Record<string, unknown>
      | undefined;
    if (!update) return;
    const message = event.message as Record<string, unknown> | undefined;
    const state = this.ensureRuntimeState(sessionId);
    // Assign the id once per streamed assistant message and reuse it for
    // every subsequent update (and the final message_end snapshot). Calling
    // messageId(message) again on every event would mint a fresh random
    // fallback id whenever the provider doesn't attach a stable signature
    // (e.g. non-Anthropic reasoning), breaking delta accumulation and
    // leaving both a stale streamed item and a duplicate final item.
    const sourceMessageId =
      state.streamingAssistantMessageId ??
      (state.streamingAssistantMessageId = this.liveMessageId(state, message));
    const contentIndex = Number(update.contentIndex ?? 0);
    const itemId = `${sourceMessageId}:${update.type}:${contentIndex}`;

    if (update.type === 'text_start') {
      this.pushItem(sessionId, {
        id: itemId,
        kind: 'assistant',
        content: '',
        sourceMessageId,
        timestamp: this.timestampFromMessage(message),
        receivedAt: new Date().toISOString(),
      });
      return;
    }
    if (update.type === 'thinking_start') {
      this.pushItem(
        sessionId,
        {
          id: itemId,
          kind: 'thinking',
          content: '',
          sourceMessageId,
          timestamp: this.timestampFromMessage(message),
          receivedAt: new Date().toISOString(),
        },
        'thinking_start',
      );
      return;
    }
    if (update.type === 'text_delta' && typeof update.delta === 'string') {
      this.appendDelta(
        sessionId,
        itemId.replace('text_delta', 'text_start'),
        update.delta,
        'message_delta',
      );
      return;
    }
    if (update.type === 'thinking_delta' && typeof update.delta === 'string') {
      this.appendDelta(
        sessionId,
        itemId.replace('thinking_delta', 'thinking_start'),
        update.delta,
        'thinking_delta',
      );
      return;
    }
    if (update.type === 'toolcall_end') {
      const toolCall = update.toolCall as Record<string, unknown> | undefined;
      if (!toolCall) return;
      const toolUseId = String(toolCall.id ?? randomUUID());
      const toolName = String(toolCall.name ?? 'Tool');
      const providerToolInput = this.normalizePiToolInput(
        toolName,
        toolCall.arguments,
      );
      const canonicalTool = canonicalizeAgentTool(toolName, providerToolInput);
      this.pushItem(
        sessionId,
        {
          id: `${toolUseId}:tool_use`,
          kind: 'tool_use',
          toolUseId,
          toolName,
          providerToolName: toolName,
          toolKind: canonicalTool.toolKind,
          toolDisplayName: canonicalTool.toolDisplayName,
          toolInput: canonicalTool.toolInput,
          providerToolInput,
          sourceMessageId,
          timestamp: this.timestampFromMessage(message),
          receivedAt: new Date().toISOString(),
        },
        'tool_use',
      );
    }
  }

  private handleExtensionUiRequest(
    sessionId: number,
    request: PiRpcExtensionUiRequest,
  ): void {
    if (request.method === 'setStatus' && request.statusKey === PI_AGENT_TURN_MARKER) {
      if (typeof request.statusText === 'string')
        this.ensureRuntimeState(sessionId).agentTurnCandidate = request.statusText;
      return;
    }
    if (request.method === 'setStatus' && request.statusKey === 'elevenex_mcp_servers') {
      try {
        const statuses = JSON.parse(String(request.statusText));
        if (Array.isArray(statuses)) this.mcpStatuses.set(sessionId, statuses);
      } catch { this.logger.debug(`Invalid Pi MCP status session=${sessionId}`); }
      return;
    }
    if (
      request.method === 'setStatus' &&
      request.statusKey === 'elevenex_context_usage'
    ) {
      try {
        const payload = JSON.parse(String(request.statusText)) as {
          model: string | null;
          usage: { tokens: number | null; contextWindow: number } | null;
          apiUsage?: {
            input: number;
            output: number;
            cacheRead: number;
            cacheWrite: number;
          } | null;
        };
        const state = this.ensureRuntimeState(sessionId);
        const reported = payload.apiUsage;
        const apiUsage =
          reported &&
          [
            reported.input,
            reported.output,
            reported.cacheRead,
            reported.cacheWrite,
          ].every((value) => Number.isFinite(value) && value >= 0)
            ? reported
            : null;
        const totalTokens = payload.usage?.tokens;
        const maxTokens = payload.usage?.contextWindow;
        const percentage =
          typeof totalTokens === 'number' && typeof maxTokens === 'number'
            ? contextPercentage(totalTokens, maxTokens)
            : null;
        state.contextUsage =
          percentage === null
            ? null
            : {
                model: payload.model,
                totalTokens: totalTokens!,
                maxTokens: maxTokens!,
                percentage,
                inputTokens:
                  (apiUsage?.input ?? 0) +
                  (apiUsage?.cacheRead ?? 0) +
                  (apiUsage?.cacheWrite ?? 0),
                outputTokens: apiUsage?.output ?? 0,
                cacheCreationInputTokens: apiUsage?.cacheWrite ?? 0,
                cacheReadInputTokens: apiUsage?.cacheRead ?? 0,
                tokenBreakdownAvailable: apiUsage !== null,
                memoryFiles: [],
                mcpTools: [],
              };
        this.emitRunState(sessionId);
      } catch {
        this.logger.debug(`Invalid Pi context usage session=${sessionId}`);
      }
      return;
    }
    const run = this.activeRuns.get(sessionId);
    if (!run) return;
    if (request.method === 'notify') {
      const message =
        typeof request.message === 'string'
          ? request.message
          : 'Pi notification';
      this.emitEvent({
        type: 'notification',
        payload: {
          sessionId,
          notification: {
            key: request.id,
            text: message,
            priority: request.notifyType === 'error' ? 'high' : 'low',
            timestamp: new Date().toISOString(),
          },
        },
      });
      return;
    }
    if (!['select', 'confirm', 'input', 'editor'].includes(request.method)) {
      return;
    }
    const now = new Date().toISOString();
    const uiRequest: ClaudeUserInputRequest = {
      requestId: request.id,
      serverName: 'pi',
      message: this.extensionUiMessage(request),
      mode: 'form',
      title: typeof request.title === 'string' ? request.title : 'Pi input',
      displayName: 'Pi',
      description: request.method,
      requestedSchema: this.extensionUiSchema(request),
      createdAt: now,
    };
    run.userInputRequests.set(request.id, {
      request: uiRequest,
      rpcRequestId: request.id,
      method: request.method,
    });
    const state = this.ensureRuntimeState(sessionId);
    state.pendingUserInputRequest = uiRequest;
    state.runPhase = 'waiting';
    state.sessionState = 'requires_action';
    this.emitRunState(sessionId);
    this.emitEvent({
      type: 'user_input_request',
      payload: { sessionId, request: uiRequest },
    });
  }

  private resolveActiveRun(sessionId: number): void {
    this.refreshStateFromRpc(sessionId).catch(() => undefined);
    const run = this.activeRuns.get(sessionId);
    if (!run) return;
    run.agentEnded = true;
    run.agentEventVersion++;
    if (!run.steeringSends || run.interruptRequested) run.resolveCompletion();
  }

  private finishRun(sessionId: number): void {
    const state = this.ensureRuntimeState(sessionId);
    this.queuedDispatches.clear(state);
    state.runPhase = state.lastError ? 'error' : 'idle';
    state.sessionState = 'idle';
    state.canInterrupt = false;
    state.pendingUserInputRequest = null;
    this.emitRunState(sessionId);
    this.emitEvent({ type: 'complete', payload: { sessionId } });
  }

  private finalizeInterruptedRun(sessionId: number): void {
    const state = this.ensureRuntimeState(sessionId);
    this.queuedDispatches.clear(state);
    state.runPhase = 'idle';
    state.sessionState = 'idle';
    state.canInterrupt = false;
    state.lastError = null;
    state.queuePaused = state.pendingPrompts.length > 0 && !this.sentAfterStop.has(state);
    state.pendingUserInputRequest = null;
    this.emitRunState(sessionId);
    this.emitEvent({ type: 'complete', payload: { sessionId } });
  }

  private handleRuntimeExit(
    sessionId: number,
    details: { message?: string; stderr?: string },
  ): void {
    const entry = this.runtimes.get(sessionId);
    if (entry) this.clearIdleTimer(entry);
    const configDir = this.runtimes.get(sessionId)?.agentConfigDir;
    if (configDir) {
      void fs
        .rm(configDir, { recursive: true, force: true })
        .catch(() => undefined);
    }
    this.runtimes.delete(sessionId);
    const state = this.ensureRuntimeState(sessionId);
    if (this.activeRuns.has(sessionId)) {
      const message =
        details.stderr?.trim() || details.message || 'Pi RPC process exited';
      state.lastError = message;
      state.runPhase = 'error';
      state.sessionState = 'idle';
      state.canInterrupt = false;
      this.emitError(sessionId, message);
      this.activeRuns.get(sessionId)?.resolveCompletion();
    }
    this.emitRunState(sessionId);
  }

  private async stopRuntime(sessionId: number): Promise<void> {
    const entry = this.runtimes.get(sessionId);
    if (!entry) return;
    this.clearIdleTimer(entry);
    this.runtimes.delete(sessionId);
    this.mcpStatuses.delete(sessionId);
    const run = this.activeRuns.get(sessionId);
    if (run) {
      run.interruptRequested = true;
      run.resolveCompletion();
    }
    try {
      await entry.runtime.stop();
    } finally {
      if (entry.agentConfigDir) {
        await fs.rm(entry.agentConfigDir, { recursive: true, force: true });
      }
    }
  }

  private scheduleIdleShutdown(sessionId: number): void {
    const entry = this.runtimes.get(sessionId);
    if (!entry) return;
    if (this.activeRuns.has(sessionId) || entry.attachedClients > 0) return;
    this.clearIdleTimer(entry);
    entry.lastIdleAt = Date.now();
    entry.idleTimer = setTimeout(() => {
      this.stopRuntime(sessionId).catch((error) =>
        this.logger.warn(
          `Failed to stop idle Pi runtime ${sessionId}: ${String(error)}`,
        ),
      );
    }, this.idleShutdownMs);
    this.enforceIdleRuntimeCap();
  }

  private enforceIdleRuntimeCap(): void {
    const idleDetached = [...this.runtimes.values()]
      .filter(
        (entry) =>
          !this.activeRuns.has(entry.sessionId) && entry.attachedClients === 0,
      )
      .sort((a, b) => a.lastIdleAt - b.lastIdleAt);
    const excess = idleDetached.length - this.idleRuntimeCap;
    if (excess <= 0) return;
    for (const entry of idleDetached.slice(0, excess)) {
      this.stopRuntime(entry.sessionId).catch(() => undefined);
    }
  }

  private clearIdleTimer(entry: PiRuntimeEntry): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  private ensureRuntimeState(
    sessionId: number,
    piSessionPath?: string | null,
    agentSelection?: SessionAgentSelection | null,
  ): PiRuntimeState {
    const selection = agentSelection?.provider === 'pi' ? agentSelection : undefined;
    const existing = this.runtimeStates.get(sessionId);
    if (existing) {
      if (piSessionPath && piSessionPath !== '-1')
        existing.piSessionPath = piSessionPath;
      if (selection && !existing.persistedSelectionLoaded)
        Object.assign(existing, this.startupModelSettings(existing.availableModels, selection));
      return existing;
    }
    const availableModels = this.modelsCache ? [...this.modelsCache] : [];
    const state: PiRuntimeState = {
      piSessionPath:
        piSessionPath && piSessionPath !== '-1' ? piSessionPath : null,
      cachedWorktreePath: null,
      runPhase: 'idle',
      sessionState: 'idle',
      canInterrupt: false,
      pendingPrompts: [],
      queuePaused: false,
      liveItems: [],
      messageIds: new Map(),
      streamingAssistantMessageId: null,
      pendingUserInputRequest: null,
      lastError: null,
      ...this.startupModelSettings(availableModels, selection),
      availableModels,
      contextUsage: null,
      sessionMetadata: null,
      authStatus: null,
    };
    this.runtimeStates.set(sessionId, state);
    return state;
  }

  private startupModelSettings(
    availableModels: readonly PiRuntimeState['availableModels'][number][],
    selection?: SessionAgentSelection,
  ) {
    const defaults = this.settingsService.getAgentProviderDefaults('pi');
    const startup = resolveAgentStartupSelection(defaults, availableModels, null, selection);
    return {
      ...startup,
      persistedSelectionLoaded: selection !== undefined,
      fastMode: defaults.fastMode === true &&
        availableModels.find(model => model.id === startup.selectedModel)?.supportsFastMode === true,
    };
  }

  private emitSessionMetadata(sessionId: number): void {
    const state = this.ensureRuntimeState(sessionId);
    const metadata: PiRuntimeSessionMetadata = {
      cwd: state.cachedWorktreePath ?? '',
      model: state.selectedModel ?? 'default',
      permissionMode: 'default',
      piVersion: state.authStatus?.version ?? 'unknown',
      authMethod: state.authStatus?.authMethod ?? 'unknown',
      outputStyle: 'default',
      tools: ['Bash', 'Read', 'Write', 'Edit', 'Grep', 'Find', 'Ls'],
      slashCommands: [],
      skills: [],
      fastModeState: state.fastMode ? 'on' : 'off',
      mcpServers: [],
      agents: [],
      plugins: [],
    };
    state.sessionMetadata = metadata;
    this.emitEvent({
      type: 'session_metadata',
      payload: { sessionId, metadata: metadata as never },
    });
  }

  private emitRunState(sessionId: number): void {
    const state = this.ensureRuntimeState(sessionId);
    this.hooksService.updateRuntimeActivity(
      sessionId,
      this.toSidebarActivity(state),
      { authoritative: true, provider: 'pi' },
    );
    this.emitEvent({
      type: 'run_state',
      payload: {
        sessionId,
        runPhase: state.runPhase,
        sessionState: state.sessionState,
        canInterrupt: state.canInterrupt,
        lastError: state.lastError,
        selectedModel: state.selectedModel,
        reasoningEffort: state.reasoningEffort,
        fastMode: state.fastMode,
        permissionMode: null,
        planMode: false,
        availableModels: state.availableModels,
        contextUsage: state.contextUsage,
        pendingPermissionRequest: null,
        pendingUserInputRequest: state.pendingUserInputRequest,
        pendingPrompts: state.pendingPrompts,
        dispatchingPrompts: this.queuedDispatches.current(state),
        queuePaused: state.queuePaused,
      },
    });
  }

  private toSidebarActivity(state: PiRuntimeState): ClaudeSessionActivity {
    if (state.pendingUserInputRequest) {
      return {
        activityStatus: 'waiting',
        actionKind: 'user_input',
        actionLabel: 'Input needed',
        backgroundActive: false,
      };
    }
    return {
      activityStatus:
        state.runPhase === 'running' || state.runPhase === 'waiting'
          ? state.runPhase
          : 'idle',
      actionKind: null,
      actionLabel: null,
      backgroundActive: false,
    };
  }

  private toRuntimeStatePayload(
    sessionId: number,
    state: PiRuntimeState,
  ): PiRuntimeStatePayload {
    return {
      sessionId,
      claudeSessionId: state.piSessionPath,
      runPhase: state.runPhase,
      sessionState: state.sessionState,
      canInterrupt: state.canInterrupt,
      pendingPermissionRequest: null,
      pendingUserInputRequest: state.pendingUserInputRequest,
      pendingPrompts: state.pendingPrompts,
      queuePaused: state.queuePaused,
      liveItems: state.liveItems,
      dispatchingPrompts: this.queuedDispatches.current(state),
      lastError: state.lastError,
      selectedModel: state.selectedModel,
      reasoningEffort: state.reasoningEffort,
      fastMode: state.fastMode,
      permissionMode: null,
      planMode: false,
      availableModels: state.availableModels,
      contextUsage: state.contextUsage,
      sessionMetadata: state.sessionMetadata,
      runtimeStatus: null,
      authStatus: state.authStatus,
      rateLimit: null,
      notifications: state.activity?.notifications ?? [],
      hooks: [],
      recentHookEvents: [],
      tasks: [],
      taskLifecycle: [],
      subagents: [],
      latestToolProgress: null,
      latestToolSummary: null,
      latestApiRetry: state.activity?.retry ?? null,
      latestPluginInstall: null,
      latestMemoryRecall: null,
      latestFilesPersisted: null,
      latestElicitationCompletion: null,
      latestPromptSuggestion: null,
      latestCompactBoundary: state.activity?.compact ?? null,
      latestMirrorError: null,
      warmState: this.runtimes.has(sessionId) ? 'warm' : 'cold',
      lastWarmedAt: this.runtimes.has(sessionId)
        ? new Date(this.runtimes.get(sessionId)!.lastIdleAt).toISOString()
        : null,
      lastPromptTiming: null,
    };
  }

  private pushItem(
    sessionId: number,
    item: ClaudeTranscriptItem,
    eventType:
      | 'message_start'
      | 'thinking_start'
      | 'tool_use'
      | 'tool_result' = 'message_start',
  ): void {
    const state = this.ensureRuntimeState(sessionId);
    const position = state.liveItems.findIndex(existing => existing.id === item.id);
    state.liveItems = position < 0 ? [...state.liveItems, item] : state.liveItems.with(position, item);
    this.emitEvent({
      type: eventType,
      payload: { sessionId, item },
    });
  }

  private appendDelta(
    sessionId: number,
    itemId: string,
    delta: string,
    eventType: 'message_delta' | 'thinking_delta',
  ): void {
    const state = this.ensureRuntimeState(sessionId);
    state.liveItems = state.liveItems.map((item) =>
      item.id === itemId
        ? { ...item, content: `${item.content ?? ''}${delta}` }
        : item,
    );
    this.emitEvent({
      type: eventType,
      payload: { sessionId, itemId, delta },
    });
  }

  private emitError(sessionId: number, message: string): void {
    const state = this.ensureRuntimeState(sessionId);
    state.lastError = message;
    state.runPhase = 'error';
    state.sessionState = 'idle';
    state.canInterrupt = false;
    this.emitEvent({ type: 'error', payload: { sessionId, message } });
    this.emitRunState(sessionId);
  }

  private emitEvent(event: Record<string, unknown>): void {
    this.emit('event', event);
  }

  private async readHistoryFromSessionFile(
    path: string,
  ): Promise<ClaudeTranscriptItem[]> {
    if (!path || path === '-1') return [];
    const entries = await this.readPiSessionRecords(path);
    return this.transcriptItemsFromEntries(entries);
  }

  /**
   * Recovers history for a session whose file is missing (pi defers the
   * first write until an assistant message completes) or whose path is not
   * recorded yet: reads the in-memory entries from the already-running RPC
   * process and overlays whatever is currently streaming. Never spawns a
   * runtime on its own.
   */
  private async readLiveHistory(
    sessionId: number,
    state: PiRuntimeState,
  ): Promise<ClaudeTranscriptItem[]> {
    const runtime = this.runtimes.get(sessionId)?.runtime;
    if (!runtime) return this.overlayLiveItems(state, []);
    try {
      const response = await runtime.send<{ entries?: unknown; leafId?: string | null }>({
        type: 'get_entries',
      });
      const entries = Array.isArray(response?.entries)
        ? (response.entries as Record<string, unknown>[])
        : [];
      return this.overlayLiveItems(
        state,
        this.transcriptItemsFromEntries(entries, response?.leafId),
      );
    } catch (error) {
      this.logger.warn(
        `Pi live entries unavailable session=${sessionId}: ${String(error)}`,
      );
      return this.overlayLiveItems(state, []);
    }
  }

  /**
   * Overlays in-memory streamed items on persisted history. The session file
   * lags the stream while a run is active (pi appends entries as messages
   * complete), and streamed items deliberately reuse the ids of their
   * persisted counterparts so the final message_end snapshot reconciles with
   * the in-progress one. Merging by id with the live copy winning therefore
   * yields one copy of each item with the freshest content. Unlike the old
   * behavior this never clears `liveItems`: reattaching clients receive them
   * through runtime snapshots, and clearing them mid-run would blank the
   * in-flight assistant message until the next delta arrives.
   */
  private overlayLiveItems(
    state: PiRuntimeState,
    history: ClaudeTranscriptItem[],
  ): ClaudeTranscriptItem[] {
    if (!state.liveItems.length) return history;
    const byId = new Map(history.map((item) => [item.id, item]));
    for (const item of state.liveItems) {
      const saved = byId.get(item.id);
      byId.set(item.id, saved ? { ...saved, ...item, transcriptMessageId: saved.transcriptMessageId,
        sourceMessageId: saved.sourceMessageId } : item);
    }
    return [...byId.values()];
  }

  private transcriptItemsFromEntries(
    entries: Record<string, unknown>[],
    leafId?: string | null,
  ): ClaudeTranscriptItem[] {
    const result: ClaudeTranscriptItem[] = [];
    const messageIds = new Map<string, number>();
    let agentTurnCandidate: string | undefined;
    const leaf = leafId === undefined ? entries.length - 1
      : leafId === null ? -1 : entries.findIndex(entry => entry.id === leafId);
    for (const index of piSessionBranch(entries, leaf)) {
      const entry = entries[index];
      const type = entry.type;
      const entryId = this.piEntryAnchorId(entry, index);
      if (type === 'custom' && entry.customType === PI_AGENT_TURN_MARKER && typeof entry.data === 'string') {
        agentTurnCandidate = entry.data;
        continue;
      }
      if (type === 'compaction' || type === 'branch_summary') {
        const detail = type === 'compaction' && typeof entry.tokensBefore === 'number' && Number.isSafeInteger(entry.tokensBefore)
          ? entry.tokensBefore + ' tokens before compaction' : '';
        result.push({
          id: 'pi-context:' + entryId,
          timestamp: this.timestampFromMessage(entry),
          transcriptMessageId: entryId,
          ...transcriptNotice(type === 'compaction' ? 'compaction' : 'notification',
            type === 'compaction' ? 'Context compacted' : 'Conversation branch summarized', detail),
        });
        continue;
      }
      if (type === 'custom_message' && entry.display === true) {
        const content = this.contentToText(entry.content);
        if (content.trim()) result.push({
          id: 'pi-notice:' + entryId,
          timestamp: this.timestampFromMessage(entry),
          transcriptMessageId: entryId,
          ...transcriptNotice('notification', 'Pi extension message', content),
        });
        continue;
      }
      // Accept both Pi SDK format ("message") and Claude Code CLI format ("user"/"assistant").
      if (type !== 'message' && type !== 'user' && type !== 'assistant')
        continue;
      const rawMessage = asRecord(entry.message);
      if (!rawMessage) continue;
      // Claude Code CLI entries carry timestamp on the top-level entry, not inside message.
      const message =
        typeof entry.timestamp === 'string' && !rawMessage['timestamp']
          ? { ...rawMessage, timestamp: entry.timestamp }
          : rawMessage;
      const id = uniquePiMessageId(this.messageId(message, entryId), messageIds);
      for (const row of this.messageToTranscriptItems(message, id, entryId)) {
        const item = this.confirmAgentTurn(row, agentTurnCandidate);
        if (item !== row) agentTurnCandidate = undefined;
        result.push(item);
      }
    }
    return result;
  }

  private confirmAgentTurn(item: ClaudeTranscriptItem, candidate?: string): ClaudeTranscriptItem {
    if (!candidate || item.kind !== 'user' || !item.content || piAgentTurnCandidate(item.content) !== candidate)
      return item;
    return { ...item, content: markSessionAgentTurn(item.content, true) };
  }

  private async readPiSessionRecords(
    path: string,
  ): Promise<Record<string, unknown>[]> {
    const content = await fs.readFile(path, 'utf8');
    return content
      .split(/\r?\n/)
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  private async writePiSessionBranch(source: string, records: readonly Record<string, unknown>[]): Promise<string> {
    const id = randomUUID();
    const timestamp = new Date().toISOString();
    const path = join(dirname(source), `${timestamp.replace(/[:.]/g, '-')}-fork-${id}.jsonl`);
    const entries = records[0]?.type === 'session'
      ? [{ ...records[0], id, timestamp, parentSession: source }, ...records.slice(1)]
      : records;
    const serialized =
      entries.map((record) => JSON.stringify(record)).join('\n') + '\n';
    await fs.writeFile(path, serialized, { encoding: 'utf8', flag: 'wx' });
    return path;
  }

  private isForkAnchorEntry(
    entry: Record<string, unknown>,
    index: number,
    anchorMessageId: string,
    anchorKind: 'user' | 'assistant',
  ): boolean {
    if (entry.type !== 'message') return false;
    if (this.piEntryAnchorId(entry, index) !== anchorMessageId) return false;
    const role = asRecord(entry.message)?.role;
    return role === anchorKind;
  }

  private isEditAnchorEntry(
    entry: Record<string, unknown>,
    index: number,
    messageId: string,
  ): boolean {
    if (!this.isMessageAnchorEntry(entry, index, messageId)) return false;
    return asRecord(entry.message)?.role === 'user';
  }

  private isMessageAnchorEntry(
    entry: Record<string, unknown>,
    index: number,
    messageId: string,
  ): boolean {
    if (entry.type !== 'message') return false;
    const entryId = this.piEntryAnchorId(entry, index);
    if (entryId === messageId) return true;
    const message = asRecord(entry.message);
    return !!message && this.messageId(message, entryId) === messageId;
  }

  private piEntryAnchorId(
    entry: Record<string, unknown>,
    index: number,
  ): string {
    if (typeof entry.id === 'string' && entry.id) return entry.id;
    // Claude Code CLI entries use "uuid" rather than "id".
    if (typeof entry.uuid === 'string' && entry.uuid) return entry.uuid;
    return `pi-entry:${index}`;
  }

  private messageToTranscriptItems(
    message: Record<string, unknown>,
    id: string,
    transcriptMessageId?: string,
  ): ClaudeTranscriptItem[] {
    const timestamp = this.timestampFromMessage(message);
    if (message.role === 'user') {
      const imageBlocks = Array.isArray(message.content)
        ? message.content.map(asRecord).filter(part => part?.type === 'image') : [];
      const images = imageBlocks.flatMap(part => {
        const image = savedPromptImage(part?.mimeType, part?.data);
        return image ? [image] : [];
      });
      return [
        {
          id: `${id}:user`,
          kind: 'user',
          content: this.stripInjectedWorktreeContext(
            this.contentToText(message.content),
          ),
          ...(images.length ? { images } : {}),
          ...(images.length !== imageBlocks.length ? { editUnsupported: true as const } : {}),
          // Persisted Pi entry ids are stable across history reads and are
          // also the anchors used for forks and rewinds. In particular,
          // Claude-compatible entries may store timestamps as strings, which
          // cannot safely participate in the generated fallback id.
          sourceMessageId: transcriptMessageId ?? id,
          transcriptMessageId,
          timestamp,
          authoredAt: timestamp,
        },
      ];
    }
    if (message.role === 'assistant') {
      const content = Array.isArray(message.content) ? message.content : [];
      const items: ClaudeTranscriptItem[] = [];
      content.forEach((part, index) => {
        if (!part || typeof part !== 'object') return;
        const block = part as Record<string, unknown>;
        if (block.type === 'text') {
          items.push({
            // Id must match the streaming `text_start` item id
            // (`${sourceMessageId}:text_start:${contentIndex}`) so that the
            // final message_end snapshot replaces the in-progress streamed
            // item instead of being appended as a duplicate transcript entry.
            id: `${id}:text_start:${index}`,
            kind: 'assistant',
            content: typeof block.text === 'string' ? block.text : '',
            sourceMessageId: id,
            transcriptMessageId,
            timestamp,
            receivedAt: timestamp,
          });
        } else if (block.type === 'thinking') {
          items.push({
            // Same rationale as the text block above: align with the
            // streaming `thinking_start` item id so message_end reconciles
            // the streamed reasoning instead of duplicating it.
            id: `${id}:thinking_start:${index}`,
            kind: 'thinking',
            content: typeof block.thinking === 'string' ? block.thinking : '',
            sourceMessageId: id,
            transcriptMessageId,
            timestamp,
            receivedAt: timestamp,
          });
        } else if (block.type === 'toolCall' || block.type === 'tool_use') {
          const toolUseId = String(block.id ?? `${id}:${index}`);
          const toolName = String(block.name ?? 'Tool');
          // Pi SDK uses "arguments"; Claude Code CLI uses "input".
          const rawInput =
            block.type === 'tool_use' ? block['input'] : block['arguments'];
          const providerToolInput = this.normalizePiToolInput(
            toolName,
            rawInput,
          );
          const canonicalTool = canonicalizeAgentTool(
            toolName,
            providerToolInput,
          );
          items.push({
            id: `${toolUseId}:tool_use`,
            kind: 'tool_use',
            toolUseId,
            toolName,
            providerToolName: toolName,
            toolKind: canonicalTool.toolKind,
            toolDisplayName: canonicalTool.toolDisplayName,
            toolInput: canonicalTool.toolInput,
            providerToolInput,
            sourceMessageId: id,
            transcriptMessageId,
            timestamp,
            receivedAt: timestamp,
          });
        }
      });
      if (message.stopReason === 'aborted') items.push({
        id: id + ':interrupted', timestamp, sourceMessageId: id, transcriptMessageId,
        ...transcriptNotice('interruption', 'Pi stopped'),
      });
      const error = assistantFailure(message);
      if (error) items.push({
        id: id + ':error', timestamp, sourceMessageId: id, transcriptMessageId, kind: 'error', isError: true,
        content: error,
      });
      return items;
    }
    if (message.role === 'toolResult') {
      const toolUseId = String(message.toolCallId ?? id);
      return [
        {
          id: `${toolUseId}:tool_result`,
          kind: 'tool_result',
          toolUseId,
          toolName:
            typeof message.toolName === 'string' ? message.toolName : undefined,
          content: this.contentToText(message.content),
          ...(typeof message.toolName === 'string' && message.toolName.startsWith('mcp__elevenex__') ? { providerToolResult: { details: message.details } } : {}),
          isError: Boolean(message.isError),
          sourceMessageId: id,
          transcriptMessageId,
          timestamp,
          authoredAt: timestamp,
        },
      ];
    }
    return [];
  }

  private messageId(
    message?: Record<string, unknown>,
    fallback: string = randomUUID(),
  ): string {
    // Pi saves the same native timestamp it uses for events. A text signature
    // can first appear at message_end, so it cannot key a native stream.
    if ((message?.role === 'assistant' || message?.role === 'user') &&
        typeof message.timestamp === 'number' && Number.isFinite(message.timestamp))
      return `pi:${message.role}:${message.timestamp}`;
    const signature = asRecord(Array.isArray(message?.content) ? message.content[0] : null)?.textSignature;
    if (typeof signature === 'string' && signature) return signature;
    const timestamp =
      typeof message?.timestamp === 'number' ? message.timestamp : Date.now();
    return `${fallback}-${timestamp}`;
  }

  private liveMessageId(state: PiRuntimeState, message?: Record<string, unknown>): string {
    const id = uniquePiMessageId(this.messageId(message), state.messageIds);
    if (state.messageIds.size > 512) state.messageIds.delete(state.messageIds.keys().next().value!);
    return id;
  }

  private timestampFromMessage(message?: Record<string, unknown>): string {
    if (typeof message?.timestamp === 'number') {
      return new Date(message.timestamp).toISOString();
    }
    if (typeof message?.timestamp === 'string' && message.timestamp) {
      return message.timestamp;
    }
    return new Date().toISOString();
  }

  private contentToText(content: unknown): string {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content
      .map((part) => {
        if (!part || typeof part !== 'object') return '';
        const block = part as Record<string, unknown>;
        if (block.type === 'text')
          return typeof block.text === 'string' ? block.text : '';
        if (block.type === 'image') return '[image]';
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }

  private stripInjectedWorktreeContext(text: string): string {
    const trimmed = text.trimStart();
    const openTag = '<elevenex-worktree-context>';
    const closeTag = '</elevenex-worktree-context>';
    if (!trimmed.startsWith(openTag)) {
      return text;
    }
    const closingIndex = trimmed.indexOf(closeTag);
    if (closingIndex === -1) {
      return text;
    }
    const afterClose = trimmed.slice(closingIndex + closeTag.length);
    return afterClose.replace(/^\s+/, '');
  }

  private stringifyToolResult(result: unknown): string {
    if (!result || typeof result !== 'object') return String(result ?? '');
    const record = result as Record<string, unknown>;
    if (Array.isArray(record.content))
      return this.contentToText(record.content);
    try {
      return JSON.stringify(result, null, 2);
    } catch {
      return String(result);
    }
  }

  private normalizeImages(
    images?: AgentImageInput[],
  ): Array<Record<string, string>> {
    return (images ?? []).map((image) => ({
      type: 'image',
      data: image.data,
      mimeType: image.mediaType,
    }));
  }

  private toAutocompleteItem(command: unknown): ClaudeAutocompleteItem | null {
    if (!command || typeof command !== 'object') return null;
    const record = command as Record<string, unknown>;
    const name = typeof record.name === 'string' ? record.name : '';
    if (!name) return null;
    return {
      id: `pi:${name}`,
      kind: name.startsWith('skill:') ? 'skill' : 'command',
      trigger: '/',
      label: name,
      insertText: `/${name}`,
      description:
        typeof record.description === 'string'
          ? record.description
          : 'Pi command',
      source: 'runtime',
    };
  }

  private toModelOption(model: unknown): ClaudeModelOption | null {
    if (!model || typeof model !== 'object') return null;
    const record = model as Record<string, unknown>;
    const provider = typeof record.provider === 'string' ? record.provider : '';
    const id = typeof record.id === 'string' ? record.id : '';
    if (!provider || !id) return null;
    const modelRef = `${provider}/${id}`;
    return {
      id: modelRef,
      displayName:
        typeof record.name === 'string' && record.name.trim()
          ? record.name
          : modelRef,
      description: `${provider} model`,
      supportsEffort: record.reasoning === true,
      reasoningEfforts: piThinkingLevels(record),
    };
  }

  private modelRefFromModelObject(model: unknown): string | null {
    if (!model || typeof model !== 'object') return null;
    const record = model as Record<string, unknown>;
    const provider = typeof record.provider === 'string' ? record.provider : '';
    const id = typeof record.id === 'string' ? record.id : '';
    return provider && id ? `${provider}/${id}` : null;
  }

  private parseModelRef(
    model: string | null,
  ): { provider: string; modelId: string } | null {
    if (!model) return null;
    const slash = model.indexOf('/');
    if (slash <= 0 || slash === model.length - 1) return null;
    return {
      provider: model.slice(0, slash),
      modelId: model.slice(slash + 1),
    };
  }

  private extensionUiMessage(request: PiRpcExtensionUiRequest): string {
    if (typeof request.message === 'string' && request.message.trim()) {
      return request.message;
    }
    if (typeof request.title === 'string' && request.title.trim()) {
      return request.title;
    }
    return 'Pi is requesting input.';
  }

  private extensionUiSchema(
    request: PiRpcExtensionUiRequest,
  ): Record<string, unknown> {
    if (request.method === 'select' && Array.isArray(request.options)) {
      return {
        type: 'object',
        properties: {
          value: {
            type: 'string',
            enum: request.options.filter(
              (option) => typeof option === 'string',
            ),
          },
        },
        required: ['value'],
      };
    }
    if (request.method === 'confirm') {
      return {
        type: 'object',
        properties: { confirmed: { type: 'boolean' } },
        required: ['confirmed'],
      };
    }
    return {
      type: 'object',
      properties: { value: { type: 'string' } },
      required: ['value'],
    };
  }

  private normalizePiToolInput(toolName: string, args: unknown): unknown {
    if (!args || typeof args !== 'object' || Array.isArray(args)) return args;
    const normalized = toolName.toLowerCase().replace(/[_\-\s]/g, '');
    const input = args as Record<string, unknown>;
    if (
      normalized === 'read' ||
      normalized === 'readfile' ||
      normalized === 'fileread'
    ) {
      return {
        ...input,
        file_path:
          typeof input['file_path'] === 'string'
            ? input['file_path']
            : input['path'],
      };
    }
    if (
      normalized === 'write' ||
      normalized === 'create' ||
      normalized === 'filewrite'
    ) {
      return {
        ...input,
        file_path:
          typeof input['file_path'] === 'string'
            ? input['file_path']
            : input['path'],
      };
    }
    if (
      normalized === 'bash' ||
      normalized === 'shell' ||
      normalized === 'shellcommand'
    ) {
      return {
        ...input,
        command:
          typeof input['command'] === 'string'
            ? input['command']
            : typeof input['cmd'] === 'string'
              ? input['cmd']
              : input['input'],
      };
    }
    if (normalized !== 'edit' && normalized !== 'multiedit') return args;
    const edits = input['edits'];
    if (!Array.isArray(edits) || edits.length === 0) return args;
    const filePath =
      typeof input['path'] === 'string' ? input['path'] : input['file_path'];
    if (edits.length === 1) {
      const edit = edits[0] as Record<string, unknown>;
      return {
        file_path: filePath,
        old_string: typeof edit['oldText'] === 'string' ? edit['oldText'] : '',
        new_string: typeof edit['newText'] === 'string' ? edit['newText'] : '',
      };
    }
    return {
      file_path: filePath,
      edits: edits.map((edit) => {
        const e = edit as Record<string, unknown>;
        return {
          old_string: typeof e['oldText'] === 'string' ? e['oldText'] : '',
          new_string: typeof e['newText'] === 'string' ? e['newText'] : '',
        };
      }),
    };
  }

  private toExtensionUiResponse(
    id: string,
    method: string,
    action: 'accept' | 'decline' | 'cancel',
    content?: Record<string, string | number | boolean | string[]>,
  ): Record<string, unknown> {
    if (action === 'cancel') {
      return { type: 'extension_ui_response', id, cancelled: true };
    }
    if (method === 'confirm') {
      return {
        type: 'extension_ui_response',
        id,
        confirmed: action === 'accept' && content?.confirmed !== false,
      };
    }
    const value =
      typeof content?.value === 'string'
        ? content.value
        : action === 'accept'
          ? ''
          : undefined;
    return value === undefined
      ? { type: 'extension_ui_response', id, cancelled: true }
      : { type: 'extension_ui_response', id, value };
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : null;
}

function uniquePiMessageId(base: string, seen: Map<string, number>): string {
  const occurrence = (seen.get(base) ?? 0) + 1;
  seen.set(base, occurrence);
  return occurrence === 1 ? base : `${base}:${occurrence}`;
}
