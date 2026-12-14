import { mergeTranscriptRows } from '../agent-runtime/transcript-order.js';
import { codexImageResult, codexImageViewInput, codexImageViewResult } from './codex-image-result.js';
import { codexUserMessage } from './codex-user-message.js';
import { nativeArtefactDirectoryInstructions } from '../mcp/artefact-instructions.js';
import { resolveNativeArtefactDirectory } from '../task-artefacts/task-artefact-target.js';
import { codexSkillInput, listCodexSkills, type CodexTurnInput } from './codex-skills.js';
import {
  elevenexMcpUrl,
  SESSION_TOOL_INSTRUCTIONS,
} from '../mcp/session-tool-context.js';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Inject,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import type {
  ApprovalMode,
  SandboxMode,
  ThreadEvent,
  ThreadItem,
  Usage,
} from '@openai/codex-sdk';
import { EventEmitter } from 'events';
import { codexContextUsage } from './codex-context-usage.js';
import { codexWebSearchInput } from './codex-web-search.js';
import { TurnChangesService, type TurnChangeCapture } from '../agent-runtime/turn-changes.service.js';
import { randomUUID } from 'crypto';
import { and, eq } from 'drizzle-orm';
import { DRIZZLE, type DrizzleDB } from '../database/database.provider.js';
import { claudeToolInteractions, type SessionAgentSelection } from '../database/schema/index.js';
import {
  coordinatorPolicy,
  orchestratorThreadConfig,
  requireCoordinatorPolicy,
} from './codex-orchestrator-policy.js';
import { OrchestratorCheckout } from '../orchestrators/checkout.service.js';
import { ORCHESTRATOR_INSTRUCTIONS } from '../orchestrators/instructions.js';
import { PARALLEL_INSTRUCTIONS } from '../orchestrators/parallel-tools.js';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { SessionsService } from '../sessions/sessions.service.js';
import type {
  AgentHistoryOptions,
  AgentImageInput,
  AgentPromptOptions,
} from '../agent-runtime/agent-runtime.types.js';
import { markSessionAgentTurn } from '../sessions/session-agent-message.js';
import { QueuedPromptDispatches } from '../agent-runtime/queued-prompt-dispatches.js';
import type {
  AgentForkConversationRequest,
  AgentForkConversationResult,
  AgentPlanUsage,
  AgentProviderModelCatalogPayload,
} from '../agent-runtime/agent-runtime.types.js';
import {
  orderReasoningEfforts,
  resolveAgentStartupSelection,
} from '../agent-runtime/agent-model-defaults.js';
import { canonicalizeAgentTool } from '../agent-runtime/agent-tool-normalization.js';
import { SettingsService } from '../settings/settings.service.js';
import {
  buildMetaAgentPrompt,
  permissionModeForAutonomy,
} from '../elevenex-agent/meta-agent-prompt.js';
import { McpAgentTokenService } from '../mcp/identity/mcp-agent-token.service.js';
import {
  ClaudeHooksService,
  type ClaudeSessionActivity,
} from '../claude-hooks/claude-hooks.service.js';
import { SessionTitleService } from '../session-title/session-title.service.js';
import type {
  ClaudeContextUsage,
  ClaudeModelOption,
  ClaudePermissionRequest,
  ClaudeTranscriptItem,
  ClaudeToolInteractionSummary,
  ClaudeUserInputRequest,
} from '../claude-runtime/claude-runtime.types.js';
import {
  CodexAppServerClient,
  CodexAppServerNotification,
  CodexAppServerRequest,
  CodexAppServerResponseError,
} from './codex-app-server.js';
import {
  CodexModelCatalogRetry,
  CODEX_MODEL_CATALOG_TTL_MS,
} from './codex-model-catalog-retry.js';
import { CodexAuthService } from './codex-auth.service.js';
import { CodexBackgroundTerminals } from './codex-background-terminals.js';
import { CodexHistoryService } from './codex-history.service.js';
import {
  codexAsyncQuestionAnswers,
  codexAsyncQuestionCall,
  codexAsyncQuestionResult,
} from './codex-async-questions.js';
import {
  CodexSubagentTracker,
  codexAgentTaskTitle,
  collaborationTool,
  readableCollaborationInput,
  executionStatus,
  isAgentActive,
  record,
  subagentThreadMetadata,
  textValue,
} from './codex-subagents.js';
import { CodexSubagentMetadataLoader } from './codex-subagent-metadata.js';
import { codexAgentMessage, codexAgentPaths, codexAssistantPhase, hasReadableCodexAgentMessage, isCodexAgentMessage, linkCodexMessage } from './codex-agent-message.js';
import { codexInterruption, codexModelReroute, codexPlanUpdate, codexSubagentActivity } from './codex-transcript-notices.js';
import { TranscriptNoticeTail, transcriptNotice } from '../agent-runtime/transcript-notice.js';
import type {
  ClaudeSubagentState,
  ClaudeSubagentHistoryPayload,
} from '../claude-runtime/claude-runtime.types.js';
import type {
  CodexActiveRunState,
  CodexPermissionMode,
  CodexRuntimeEvent,
  CodexRuntimeSessionMetadata,
  CodexRuntimeState,
  CodexRuntimeStatePayload,
  CodexSessionSnapshotPayload,
} from './codex-runtime.types.js';

// The app-server carries assistant phases and user receipts beyond the SDK event shape.
type CodexThreadItem = ThreadItem & Pick<ClaudeTranscriptItem, 'assistantPhase'>;
type CodexTurnEvent =
  | Exclude<ThreadEvent, { item: ThreadItem }>
  | { type: 'item.started' | 'item.updated' | 'item.completed'; item: CodexThreadItem }
  | { type: 'user.message'; message: { id: string; text: string } }
  | { type: 'transcript.notice'; item: ClaudeTranscriptItem; liveOnly?: true }
  | { type: 'turn.interrupted' };

const CODEX_STOP_UNCONFIRMED_MESSAGE =
  'Codex has not confirmed that the previous turn stopped. Retry stopping it before continuing.';
const CODEX_MODEL_REFRESH_TTL_MS = CODEX_MODEL_CATALOG_TTL_MS;
const CODEX_MODEL_REFRESH_RETRY_MS = 3_000;
const CODEX_MODEL_LIST_TIMEOUT_MS = 8_000;
const CODEX_PREWARM_COOLDOWN_MS = 30_000;
const CODEX_PLAN_USAGE_TTL_MS = 60_000;
const CODEX_PLAN_USAGE_MAX_BACKOFF_MS = 15 * 60_000;
interface CodexAppServerModel {
  id?: unknown;
  model?: unknown;
  displayName?: unknown;
  description?: unknown;
  supportedReasoningEfforts?: unknown;
  additionalSpeedTiers?: unknown;
  serviceTiers?: unknown;
  isDefault?: unknown;
}

interface CodexModelListResult {
  data?: unknown;
}

interface CodexReasoningEffortDescriptor {
  reasoningEffort?: unknown;
}

interface CodexThreadStartResult {
  thread?: {
    id?: unknown;
  };
}

interface CodexThreadHistoryResult {
  thread?: {
    id: string;
    path?: string | null;
    historyMode?: string;
    turns: { id: string; status: string; items: { type: string }[] }[];
  };
}

interface CodexTurnStartResult {
  turn?: {
    id?: unknown;
  };
}

interface CodexRateLimitWindow {
  usedPercent?: unknown;
  resetsAt?: unknown;
  windowDurationMins?: unknown;
}

interface CodexRateLimitSnapshot {
  planType?: unknown;
  limitId?: unknown;
  limitName?: unknown;
  primary?: CodexRateLimitWindow | null;
  secondary?: CodexRateLimitWindow | null;
  credits?: {
    balance?: unknown;
    hasCredits?: unknown;
    unlimited?: unknown;
  } | null;
}

interface CodexRateLimitsResponse {
  ordinaryUsageAllowed?: unknown;
  rateLimits?: CodexRateLimitSnapshot;
  rateLimitsByLimitId?: Record<string, CodexRateLimitSnapshot> | null;
}

@Injectable()
export class CodexRuntimeService
  extends EventEmitter
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger('CodexRuntimeService');
  private readonly activeRuns = new Map<number, CodexActiveRunState>();
  // Keep unconfirmed server turns addressable even after the local stream ends.
  private readonly unconfirmedStops = new Map<number, CodexActiveRunState>();
  private readonly rewindingSessions = new Set<number>();
  private readonly runtimeStates = new Map<number, CodexRuntimeState>();
  private readonly queuedDispatches = new QueuedPromptDispatches();
  private readonly subagentTrackers = new Map<number, CodexSubagentTracker>();
  private readonly subagentMetadata = new CodexSubagentMetadataLoader();
  private readonly subagentRestores = new Map<number, Promise<void>>();
  private readonly subagentHistoryReads = new Map<
    string,
    Promise<ClaudeSubagentHistoryPayload>
  >();
  private readonly backgroundRefs = new Set<number>();
  private readonly backgroundTerminals: CodexBackgroundTerminals;
  private readonly restoredSubagents = new WeakSet<CodexSubagentTracker>();
  private readonly delegatedRequests = new Map<
    number,
    Pick<CodexActiveRunState, 'permissionRequests' | 'userInputRequests'>
  >();
  private unsubscribeSubagentRequests: (() => void) | null = null;
  private readonly resolvedDelegatedRequests = new Set<string>();
  private readonly invalidatedSessions = new Set<number>();
  private readonly sessionGenerations = new Map<number, number>();
  private codexModels: ClaudeModelOption[] = [];
  private codexDefaultModel: string | null = null;
  private lastModelRefreshAt = 0;
  private lastModelRefreshAttemptAt = 0;
  private modelRefreshInFlight: Promise<void> | null = null;
  private modelRefreshRevision = 0;
  private modelRefreshError: string | null = null;
  private forcedModelRefresh: Promise<void> | null = null;
  private modelCatalogDestroyed = false;
  private readonly modelCatalogRetry = new CodexModelCatalogRetry(() => {
    void this.refreshModelCatalogIfStale();
  });
  private readonly prewarmInFlight = new Map<number, Promise<void>>();
  private readonly lastPrewarmAt = new Map<number, number>();
  private codexPlanUsage: AgentPlanUsage | null = null;
  private codexPlanSnapshot: CodexRateLimitSnapshot | null = null;
  private planUsageRefreshInFlight: Promise<void> | null = null;
  private lastPlanUsageObservedAt = -Infinity;
  private nextPlanUsageReadAt = -Infinity;
  private planUsageReadFailures = 0;
  private planUsageRevision = 0;
  private unsubscribePlanUsageNotifications: (() => void) | null = null;
  constructor(
    private readonly sessionsService: SessionsService,
    private readonly authService: CodexAuthService,
    private readonly historyService: CodexHistoryService,
    private readonly appServer: CodexAppServerClient,
    private readonly hooksService: ClaudeHooksService,
    private readonly titleService: SessionTitleService,
    private readonly settingsService: SettingsService,
    private readonly mcpAgentTokens: McpAgentTokenService,
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    @Optional() private readonly turnChanges?: TurnChangesService,
    @Optional() private readonly leadCheckout?: OrchestratorCheckout,
  ) {
    super();
    this.backgroundTerminals = new CodexBackgroundTerminals(
      appServer,
      (sessionId) => this.publishBackgroundWork(sessionId, true),
    );
  }

  /**
   * Session-independent model catalog for the settings pickers. Like the Pi
   * catalog probe, the first/stale read waits for Codex itself to report the
   * models available to the current account. Subsequent reads use the cache.
   */
  async getModelCatalog(
    refresh = false,
  ): Promise<AgentProviderModelCatalogPayload> {
    await (refresh
      ? this.forceRefreshModelCatalog()
      : this.refreshModelCatalogIfStale(false, true));
    const models = [...this.codexModels];
    // Codex reports supported efforts per model; the provider-wide list is the
    // union so the picker still offers everything reachable by some model.
    const reported = new Set<string>();
    for (const model of models) {
      for (const effort of model.reasoningEfforts ?? []) {
        reported.add(effort);
      }
    }

    return {
      models,
      reasoningEfforts: orderReasoningEfforts([...reported]),
      providerDefaultModelId: this.codexDefaultModel,
      supportsModelSelection: true,
      unavailableReason: this.modelRefreshError,
    };
  }

  onModuleInit(): void {
    this.modelCatalogRetry.start();
    this.unsubscribePlanUsageNotifications = this.appServer.onNotification(
      (notification) => {
        this.handleSubagentNotification(notification);
        if (notification.method === 'account/updated') {
          this.planUsageRevision++;
          this.lastPlanUsageObservedAt = -Infinity;
          this.codexPlanSnapshot = null;
          this.publishPlanUsage(null);
        } else if (notification.method === 'account/rateLimits/updated') {
          const response = record(notification.params) as CodexRateLimitsResponse;
          const snapshot = this.planUsageSnapshot(response);
          if (snapshot) {
            this.observePlanUsage(snapshot, response.ordinaryUsageAllowed, true);
          }
        }
      },
    );
    this.unsubscribeSubagentRequests = this.appServer.onRequest(
      async (request) => {
        const params = record(request.params);
        const threadId = textValue(params.threadId);
        if (!threadId) return false;
        const owner = [...this.subagentTrackers].find(
          ([id, tracker]) =>
            !this.invalidatedSessions.has(id) && tracker.agents.has(threadId),
        );
        if (!owner) return false;
        const [sessionId] = owner;
        let response: unknown;
        if (
          [
            'item/commandExecution/requestApproval',
            'item/fileChange/requestApproval',
            'item/permissions/requestApproval',
          ].includes(request.method)
        ) {
          response = await this.requestCodexPermission(
            sessionId,
            request.method,
            request.id,
            params,
          );
        } else if (request.method === 'item/tool/requestUserInput')
          response = await this.requestCodexToolUserInput(
            sessionId,
            request.id,
            params,
          );
        else if (request.method === 'mcpServer/elicitation/request')
          response = await this.requestCodexMcpElicitation(
            sessionId,
            request.id,
            params,
          );
        else return false;
        if (!this.resolvedDelegatedRequests.delete(String(request.id)))
          this.appServer.respondToRequest(request.id, response);
        return true;
      },
    );
  }

  onModuleDestroy(): void {
    this.subagentMetadata.dispose();
    this.backgroundTerminals.clear(false);
    this.unsubscribeSubagentRequests?.();
    for (const requests of this.delegatedRequests.values())
      this.resolvePendingCodexRequests(requests);
    this.delegatedRequests.clear();
    for (const sessionId of this.backgroundRefs) this.appServer.release();
    this.backgroundRefs.clear();
    this.unsubscribePlanUsageNotifications?.();
    this.unsubscribePlanUsageNotifications = null;
    this.planUsageRevision++;
    this.modelCatalogDestroyed = true;
    this.modelRefreshRevision++;
    this.modelCatalogRetry.stop();
  }

  async getHistory(
    sessionId: number,
    options?: AgentHistoryOptions,
  ): Promise<ClaudeTranscriptItem[]> {
    options?.signal?.throwIfAborted();
    const saved = await this.loadProviderHistory(sessionId, options?.signal);
    options?.signal?.throwIfAborted();
    const state = this.runtimeStates.get(sessionId);
    const history = state?.notices.merge(saved, state.liveItems) ?? saved;
    if (!this.turnChanges) return history;
    const session = await this.sessionsService.findOne(sessionId);
    return this.turnChanges.attachHistory(sessionId, 'codex', session.codexSessionId, history, options?.changeDetails);
  }

  private async loadProviderHistory(
    sessionId: number,
    signal?: AbortSignal,
  ): Promise<ClaudeTranscriptItem[]> {
    const session = await this.sessionsService.findOne(sessionId);
    const codexSessionId = session.codexSessionId ?? null;
    if (!codexSessionId || codexSessionId === '-1') {
      return [];
    }
    const [history, denials] = await Promise.all([
      this.historyService.getHistory(codexSessionId, signal),
      this.db
        .select()
        .from(claudeToolInteractions)
        .where(
          and(
            eq(claudeToolInteractions.sessionId, sessionId),
            eq(claudeToolInteractions.decision, 'denied'),
          ),
        ),
    ]);
    return this.attachToolDenials(history, denials, codexSessionId);
  }

  private attachToolDenials(
    history: ClaudeTranscriptItem[],
    denials: Array<typeof claudeToolInteractions.$inferSelect>,
    codexSessionId: string,
  ): ClaudeTranscriptItem[] {
    const callsById = new Map<string, ClaudeTranscriptItem>();
    for (const item of history) {
      if (item.kind !== 'tool_use') continue;
      if (item.toolUseId) callsById.set(item.toolUseId, item);
      if (item.sourceMessageId) callsById.set(item.sourceMessageId, item);
    }
    const addedCalls: ClaudeTranscriptItem[] = [];
    for (const row of denials) {
      const interaction: ClaudeToolInteractionSummary = {
        kind: 'permission',
        decision: 'denied',
        decisionLabel: 'Deny',
        decisionTone: 'warn',
        remember: false,
        content: row.responseContent ? JSON.parse(row.responseContent) : null,
        requestSnapshot: JSON.parse(row.requestSnapshot),
        createdAt: row.createdAt,
        resolvedAt: row.resolvedAt,
      };
      if (
        interaction.requestSnapshot?.['codexSessionId'] &&
        interaction.requestSnapshot['codexSessionId'] !== codexSessionId
      )
        continue;
      const call = callsById.get(row.toolUseId);
      if (call) {
        call.interaction = interaction;
      } else {
        if (interaction.requestSnapshot?.['codexSessionId'] !== codexSessionId)
          continue;
        // Some approvals (e.g. extra permissions) have no tool item in the
        // provider's transcript. Keep their human decision in history too.
        addedCalls.push({
          id: `${row.toolUseId}:tool_use`,
          kind: 'tool_use',
          toolUseId: row.toolUseId,
          toolName: row.toolName,
          toolInput: interaction.requestSnapshot?.['input'],
          interaction,
          timestamp: row.createdAt,
        });
      }
    }
    if (!addedCalls.length) return history;
    // Insert receipts for missing calls while retaining the native order of
    // the rollout, which can record a tool's completion after later prose.
    addedCalls.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    const merged: ClaudeTranscriptItem[] = [];
    let next = 0;
    for (const item of history) {
      while (next < addedCalls.length && addedCalls[next].timestamp < item.timestamp)
        merged.push(addedCalls[next++]);
      merged.push(item);
    }
    return merged.concat(addedCalls.slice(next));
  }

  async getRuntimeState(sessionId: number): Promise<CodexRuntimeStatePayload> {
    const session = await this.sessionsService.findOne(sessionId);
    const persistedPlanMode =
      session.planMode ??
      (await this.recoverLegacyPlanMode(sessionId, session.codexSessionId));
    const state = this.ensureRuntimeState(
      sessionId,
      session.codexSessionId,
      persistedPlanMode,
      session.agentSelection,
    );
    state.cachedWorktreePath = session.worktreePath;
    await this.restoreSubagents(sessionId, state);
    // Hydration must also repair the sidebar's independently streamed status.
    this.hooksService.updateRuntimeActivity(
      sessionId,
      this.toSidebarActivity(state, sessionId),
      { authoritative: true, provider: 'codex' },
    );
    await this.refreshAuthStatusFast(state, sessionId);
    if (state.authStatus?.authMethod === 'oauth') {
      void this.refreshCodexPlanUsage();
    }
    void this.refreshModelCatalogIfStale();
    return this.toRuntimeStatePayload(sessionId, state);
  }

  private async recoverLegacyPlanMode(
    sessionId: number,
    codexSessionId: string | null,
  ): Promise<boolean> {
    if (!codexSessionId || codexSessionId === '-1') {
      await this.sessionsService.updatePlanMode(sessionId, false);
      return false;
    }

    try {
      const history = await this.historyService.getHistory(codexSessionId);
      const latestConversationItem = history
        .slice()
        .reverse()
        .find((item) => item.kind === 'user' || item.kind === 'assistant');
      const recovered =
        latestConversationItem?.kind === 'assistant' &&
        latestConversationItem.contentType === 'plan' &&
        Boolean(latestConversationItem.content?.trim());
      await this.sessionsService.updatePlanMode(sessionId, recovered);
      return recovered;
    } catch (error) {
      this.logger.warn(
        `Could not recover persisted Codex plan mode for session ${sessionId}: ${String(error)}`,
      );
      return false;
    }
  }

  async getSnapshot(sessionId: number): Promise<CodexSessionSnapshotPayload> {
    const [history, runtimeState] = await Promise.all([
      this.getHistory(sessionId),
      this.getRuntimeState(sessionId),
    ]);
    return { ...runtimeState, history };
  }

  private tracker(sessionId: number): CodexSubagentTracker {
    let tracker = this.subagentTrackers.get(sessionId);
    if (!tracker)
      this.subagentTrackers.set(
        sessionId,
        (tracker = new CodexSubagentTracker()),
      );
    return tracker;
  }

  private requestStore(sessionId: number, threadId?: string) {
    if (threadId && this.tracker(sessionId).agents.has(threadId)) {
      let requests = this.delegatedRequests.get(sessionId);
      if (!requests)
        this.delegatedRequests.set(
          sessionId,
          (requests = {
            permissionRequests: new Map(),
            userInputRequests: new Map(),
          }),
        );
      return requests;
    }
    return this.activeRuns.get(sessionId);
  }

  private pushRequestItem(
    sessionId: number,
    item: ClaudeTranscriptItem,
    eventType: 'tool_use' | 'tool_result',
    threadId?: string,
  ): void {
    const tracker = this.tracker(sessionId);
    if (!threadId || !tracker.agents.has(threadId)) {
      this.pushItem(sessionId, item, eventType);
      return;
    }
    tracker.storeItem(threadId, item);
  }

  private storeForRequest(sessionId: number, requestId: string) {
    const delegated = this.delegatedRequests.get(sessionId);
    return delegated?.permissionRequests.has(requestId) ||
      delegated?.userInputRequests.has(requestId)
      ? delegated
      : this.activeRuns.get(sessionId);
  }

  private restoreSubagents(
    sessionId: number,
    state: CodexRuntimeState,
  ): Promise<void> {
    const pending = this.subagentRestores.get(sessionId);
    if (pending) return pending;
    const rootId = state.codexSessionId;
    if (!rootId || rootId === '-1') return Promise.resolve();
    const tracker = this.tracker(sessionId);
    if (this.restoredSubagents.has(tracker)) return Promise.resolve();
    const restore = (async () => {
      // Rollouts survive process death and can end with task_started. Only live
      // notifications can establish activity in this backend's app-server.
      const historical = new WeakSet<ClaudeSubagentState>();
      let rootFound = false;
      const queue = [{ id: rootId, prompt: undefined as string | undefined }];
      const seen = new Set<string>();
      while (queue.length) {
        const batch = queue.splice(0, 4).filter(({ id }) => !seen.has(id));
        batch.forEach(({ id }) => seen.add(id));
        const snapshots = await Promise.all(
          batch.map(async ({ id, prompt }) => ({
            id,
            snapshot: await this.historyService
              .getSubagentSnapshot(id, prompt)
              .catch(() => null),
          })),
        );
        if (
          this.invalidatedSessions.has(sessionId) ||
          this.runtimeStates.get(sessionId) !== state ||
          state.codexSessionId !== rootId
        )
          return;
        for (const { id, snapshot } of snapshots) {
          if (!snapshot) continue;
          if (id === rootId) rootFound = true;
          const current = tracker.agents.get(id);
          if (current) {
            if (snapshot.displayName)
              current.displayName = snapshot.displayName;
            if (snapshot.agentType) current.agentType = snapshot.agentType;
            if (snapshot.agentPath) current.agentPath = snapshot.agentPath;
            if (snapshot.model) current.model = snapshot.model;
            if (snapshot.reasoningEffort)
              current.reasoningEffort = snapshot.reasoningEffort;
            this.applySubagentContextUsage(current, snapshot);
            current.transcriptPath = snapshot.path;
            if (
              snapshot.executionStatus &&
              snapshot.timestamp &&
              snapshot.timestamp >= current.timestamp
            ) {
              const updated = tracker.upsert(
                id,
                {
                  executionStatus: snapshot.executionStatus,
                  lastAssistantMessage:
                    snapshot.lastAssistantMessage ??
                    current.lastAssistantMessage,
                },
                snapshot.timestamp,
              );
              if (historical.has(current)) historical.add(updated);
            }
            if (
              snapshot.updatedAt &&
              snapshot.updatedAt > tracker.agents.get(id)!.timestamp
            ) {
              const before = tracker.agents.get(id)!;
              const updated = tracker.upsert(
                id,
                {
                  lastAssistantMessage:
                    snapshot.lastAssistantMessage ??
                    current.lastAssistantMessage,
                },
                snapshot.updatedAt,
              );
              if (historical.has(before)) historical.add(updated);
            }
          }
          for (const agent of snapshot.subagents) {
            if (agent.agentId === rootId || seen.has(agent.agentId)) continue;
            const old = tracker.agents.get(agent.agentId);
            if (!old || old.timestamp <= agent.timestamp) {
              const restored = {
                ...old,
                ...agent,
                parentAgentId: id === rootId ? undefined : id,
              };
              tracker.agents.set(agent.agentId, restored);
              if (!old || historical.has(old)) historical.add(restored);
            }
            queue.push({ id: agent.agentId, prompt: agent.prompt });
          }
        }
      }
      const timestamp = new Date().toISOString();
      const stopped = [...tracker.agents.values()]
        .filter((agent) => historical.has(agent) && isAgentActive(agent))
        .map((agent) =>
          tracker.upsert(
            agent.agentId,
            { executionStatus: 'interrupted' },
            timestamp,
          ),
        );
      if (stopped.length) this.publishSubagents(sessionId, stopped);
      if (rootFound) this.restoredSubagents.add(tracker);
    })().finally(() => {
      if (this.subagentRestores.get(sessionId) === restore)
        this.subagentRestores.delete(sessionId);
    });
    this.subagentRestores.set(sessionId, restore);
    return restore;
  }

  async getSubagentHistory(
    sessionId: number,
    agentId: string,
  ): Promise<ClaudeSubagentHistoryPayload> {
    const session = await this.sessionsService.findOne(sessionId);
    const state = this.ensureRuntimeState(sessionId, session.codexSessionId, undefined, session.agentSelection);
    const tracker = this.tracker(sessionId);
    if (!tracker.agents.has(agentId))
      await this.restoreSubagents(sessionId, state);
    const agent = tracker.agents.get(agentId);
    if (!agent)
      throw new NotFoundException('Codex subagent not found in this session.');
    const key = `${sessionId}:${state.codexSessionId}:${this.sessionGenerations.get(sessionId) ?? 0}:${agentId}`;
    const pending = this.subagentHistoryReads.get(key);
    if (pending) return pending;
    const read = (async (): Promise<ClaudeSubagentHistoryPayload> => {
      try {
        const snapshot = await this.historyService.getSubagentSnapshot(
          agentId,
          agent.prompt,
        );
        if (
          this.runtimeStates.get(sessionId) !== state ||
          state.codexSessionId !== session.codexSessionId
        )
          throw new NotFoundException('Codex session changed.');
        if (snapshot?.displayName) agent.displayName = snapshot.displayName;
        if (snapshot?.agentType) agent.agentType = snapshot.agentType;
        if (snapshot?.agentPath) agent.agentPath = snapshot.agentPath;
        if (snapshot?.model) agent.model = snapshot.model;
        if (snapshot?.reasoningEffort)
          agent.reasoningEffort = snapshot.reasoningEffort;
        if (snapshot && this.applySubagentContextUsage(agent, snapshot))
          this.publishSubagents(sessionId, [agent]);
        if (
          snapshot?.timestamp &&
          snapshot.executionStatus &&
          snapshot.timestamp > agent.timestamp
        ) {
          Object.assign(
            agent,
            tracker.upsert(
              agentId,
              {
                executionStatus: snapshot.executionStatus,
                lastAssistantMessage:
                  snapshot.lastAssistantMessage ?? agent.lastAssistantMessage,
              },
              snapshot.timestamp,
            ),
          );
          this.publishSubagents(sessionId, [agent]);
        }
        if (snapshot?.updatedAt && snapshot.updatedAt > agent.timestamp) {
          Object.assign(
            agent,
            tracker.upsert(
              agentId,
              {
                lastAssistantMessage:
                  snapshot.lastAssistantMessage ?? agent.lastAssistantMessage,
              },
              snapshot.updatedAt,
            ),
          );
          this.publishSubagents(sessionId, [agent]);
        }
        for (const child of snapshot?.subagents ?? []) {
          if (
            child.agentId === state.codexSessionId ||
            child.agentId === agentId ||
            tracker.agents.has(child.agentId)
          )
            continue;
          tracker.agents.set(child.agentId, {
            ...child,
            parentAgentId: agentId,
            // Discovered descendants have no live activity in this runtime.
            ...(isAgentActive(child)
              ? {
                  status: 'stopped',
                  executionStatus: 'interrupted',
                  timestamp: new Date().toISOString(),
                  completedAt: new Date().toISOString(),
                }
              : {}),
          });
          this.publishSubagents(sessionId, [
            tracker.agents.get(child.agentId)!,
          ]);
        }
        const denials = await this.db
          .select()
          .from(claudeToolInteractions)
          .where(
            and(
              eq(claudeToolInteractions.sessionId, sessionId),
              eq(claudeToolInteractions.decision, 'denied'),
            ),
          );
        const durable = this.attachToolDenials(
          [...(snapshot?.history ?? [])],
          denials,
          agentId,
        );
        const live = tracker.liveItems.get(agentId);
        const saved = new Map(durable.map(item => [item.id, item]));
        const toolAliases = new Map<string, ClaudeTranscriptItem | null>();
        for (const item of durable) {
          if (!item.toolUseId || live?.has(item.id)) continue;
          const key = item.kind + ':' + item.toolUseId;
          toolAliases.set(key, toolAliases.has(key) ? null : item);
        }
        const overlay = [...(live?.values() ?? [])].map(item => {
          const key = item.toolUseId ? item.kind + ':' + item.toolUseId : undefined;
          const persisted = saved.get(item.id) ?? (key ? toolAliases.get(key) : undefined);
          if (persisted && key) toolAliases.delete(key);
          // The rollout can contain a final receipt before its notification
          // reaches the tracker. A partial prefix cannot replace that text.
          return persisted?.content && persisted.content.startsWith(item.content ?? '')
            ? { ...item, ...persisted } : { ...persisted, ...item, id: persisted?.id ?? item.id };
        });
        const history = [...mergeTranscriptRows(durable, overlay).rows];
        if (!history.some((item) => item.kind === 'user') && agent.prompt)
          history.unshift({
            id: `${agentId}:assignment`,
            kind: 'user',
            content: agent.prompt,
            timestamp: agent.startedAt ?? agent.timestamp,
          });
        return {
          subagent: { ...agent, taskTitle: codexAgentTaskTitle(agent) },
          history,
          transcriptAvailable: !!snapshot || !!live?.size,
          ...(!snapshot && tracker.partialLiveHistory.has(agentId) ? { retention: 'partial' as const } : {}),
          ...(!snapshot && !live?.size
            ? {
                transcriptError:
                  'The agent transcript has not been saved yet. Try refreshing shortly.',
              }
            : {}),
        };
      } catch (error) {
        if (error instanceof NotFoundException) throw error;
        return {
          subagent: { ...agent, taskTitle: codexAgentTaskTitle(agent) },
          history: [],
          transcriptAvailable: false,
          transcriptError: 'Could not read the saved agent transcript.',
          transcriptState: 'error',
        };
      }
    })().finally(() => {
      if (this.subagentHistoryReads.get(key) === read)
        this.subagentHistoryReads.delete(key);
    });
    this.subagentHistoryReads.set(key, read);
    return read;
  }

  private publishSubagents(
    sessionId: number,
    changed: ClaudeSubagentState[],
    lifecycleChanged = true,
  ): void {
    for (const subagent of changed)
      this.emitEvent({
        type: 'subagent_lifecycle',
        payload: { sessionId, subagent: { ...subagent } },
      });
    const backgroundWork = this.subagentBackgroundWork(sessionId);
    const pendingChildQuestion = [
      ...(this.runtimeStates.get(sessionId)?.asyncUserInputRequests.values() ??
        []),
    ].some((request) => !!request.agentId);
    // Keep the app-server alive for delegated work that outlives its parent turn.
    if (
      (backgroundWork.length || pendingChildQuestion) &&
      !this.backgroundRefs.has(sessionId)
    ) {
      this.backgroundRefs.add(sessionId);
      this.appServer.addRef();
    } else if (
      !backgroundWork.length &&
      !pendingChildQuestion &&
      this.backgroundRefs.delete(sessionId)
    )
      this.appServer.release();
    this.publishBackgroundWork(sessionId, lifecycleChanged);
  }

  private publishBackgroundWork(
    sessionId: number,
    lifecycleChanged: boolean,
  ): void {
    this.emitEvent({
      type: 'background_work',
      payload: { sessionId, backgroundWork: this.backgroundWork(sessionId) },
    });
    // Metadata/preview events already wake the selected-session feed. Repeating
    // an idle parent's run_state would invalidate and reread its durable history.
    if (lifecycleChanged) this.emitRunState(sessionId);
  }

  private backgroundWork(sessionId: number) {
    return [
      ...this.subagentBackgroundWork(sessionId),
      ...this.backgroundTerminals.work(sessionId),
    ];
  }

  private subagentBackgroundWork(sessionId: number) {
    return [...(this.subagentTrackers.get(sessionId)?.agents.values() ?? [])]
      .filter(isAgentActive)
      .map((agent) => ({
        id: `subagent:${agent.agentId}`,
        kind: 'subagent' as const,
        label:
          agent.displayName ??
          agent.agentPath?.split('/').at(-1) ??
          agent.agentType,
        detail: agent.lastAssistantMessage ?? agent.prompt,
        startedAt: agent.startedAt ?? agent.timestamp,
        updatedAt: agent.timestamp,
      }));
  }

  private loadSubagentMetadata(sessionId: number, agentId: string): void {
    const tracker = this.subagentTrackers.get(sessionId);
    const state = this.runtimeStates.get(sessionId);
    if (!tracker || !state) return;
    const rootId = state.codexSessionId;
    const generation = this.sessionGenerations.get(sessionId) ?? 0;
    const current = () =>
      !this.invalidatedSessions.has(sessionId) &&
      this.subagentTrackers.get(sessionId) === tracker &&
      this.runtimeStates.get(sessionId) === state &&
      state.codexSessionId === rootId &&
      (this.sessionGenerations.get(sessionId) ?? 0) === generation &&
      tracker.agents.has(agentId);
    this.subagentMetadata.load(tracker, agentId, current, async (current) => {
      const reply = await this.appServer.request(
        'thread/read',
        {
          threadId: agentId,
          includeTurns: false,
        },
        10_000,
      );
      if (!current()) return;
      const thread = record(record(reply).thread);
      if (thread.id !== agentId)
        throw new Error('Codex child metadata unavailable.');
      const metadata = subagentThreadMetadata(thread);
      const agent = tracker.agents.get(agentId)!;
      // Fill gaps only: notifications received during the read are newer.
      let changed = false;
      for (const field of [
        'displayName',
        'agentType',
        'agentPath',
        'model',
        'reasoningEffort',
      ] as const) {
        const value = metadata[field];
        if (
          value &&
          (!agent[field] ||
            (field === 'agentType' && agent.agentType === 'agent'))
        ) {
          agent[field] = value;
          changed = true;
        }
      }
      if (changed) this.publishSubagents(sessionId, [agent], false);
    });
  }

  /** Usage has its own revision: transcript polling must not overwrite a newer live count. */
  private applySubagentContextUsage(
    agent: ClaudeSubagentState,
    update: Pick<ClaudeSubagentState, 'contextUsage' | 'contextUsageUpdatedAt'>,
  ): boolean {
    if (
      !update.contextUsageUpdatedAt ||
      (agent.contextUsageUpdatedAt &&
        update.contextUsageUpdatedAt <= agent.contextUsageUpdatedAt)
    )
      return false;
    agent.contextUsage = update.contextUsage;
    agent.contextUsageUpdatedAt = update.contextUsageUpdatedAt;
    return true;
  }

  private handleSubagentNotification(
    notification: CodexAppServerNotification,
  ): void {
    const params = record(notification.params);
    const raw = record(params.item);
    const rawResponse = notification.method === 'rawResponseItem/completed';
    const collaborationMessage = isCodexAgentMessage(raw);
    if (rawResponse && !collaborationMessage) return;
    const thread = record(params.thread);
    const threadId = textValue(params.threadId ?? thread.id);
    if (notification.method === 'elevenex:app-server-down')
      this.backgroundTerminals.clear(true);
    if (notification.method === 'thread/closed' && threadId)
      this.backgroundTerminals.threadClosed(threadId);
    const timestamp = new Date().toISOString();
    for (const [sessionId, tracker] of this.subagentTrackers) {
      const state = this.runtimeStates.get(sessionId);
      const rootId =
        this.activeRuns.get(sessionId)?.threadId ?? state?.codexSessionId;
      if (!state || !rootId || this.invalidatedSessions.has(sessionId))
        continue;
      if (notification.method === 'elevenex:app-server-down') {
        const delegated = this.delegatedRequests.get(sessionId);
        if (delegated) {
          for (const id of [
            ...delegated.permissionRequests.keys(),
            ...delegated.userInputRequests.keys(),
          ])
            this.resolvedDelegatedRequests.add(id);
          this.resolvePendingCodexRequests(delegated);
          this.refreshPendingUserInput(sessionId);
        }
        const changed = [...tracker.agents.values()]
          .filter(isAgentActive)
          .map((agent) =>
            tracker.upsert(
              agent.agentId,
              { executionStatus: 'error' },
              timestamp,
            ),
          );
        if (changed.length) this.publishSubagents(sessionId, changed);
        continue;
      }
      // thread/started often precedes the parent's spawn tool result.
      const spawn = record(
        record(record(thread.source).subAgent ?? record(thread.source).subagent)
          .thread_spawn,
      );
      const parent = textValue(spawn.parent_thread_id ?? thread.parentThreadId);
      if (
        notification.method === 'thread/started' &&
        threadId &&
        parent &&
        (parent === rootId || tracker.agents.has(parent))
      ) {
        const agent = tracker.upsert(
          threadId,
          {
            parentAgentId: parent === rootId ? undefined : parent,
            ...subagentThreadMetadata(thread),
            ...(!tracker.agents.has(threadId)
              ? { executionStatus: 'pending' as const }
              : {}),
          },
          timestamp,
        );
        this.publishSubagents(sessionId, [agent]);
        this.loadSubagentMetadata(sessionId, threadId);
        return;
      }
      if (!threadId || (threadId !== rootId && !tracker.agents.has(threadId)))
        continue;
      if ((notification.method === 'item/completed' || rawResponse) && collaborationMessage) {
        const incoming = codexAgentMessage(raw);
        const id = textValue(raw.id);
        if (incoming && id) {
          const item = { ...incoming, id, timestamp, receivedAt: timestamp };
          if (threadId !== rootId) {
            const previous = tracker.liveItems.get(threadId)?.get(id);
            if (!previous || !hasReadableCodexAgentMessage(previous, item))
              tracker.storeItem(threadId, linkCodexMessage(item, codexAgentPaths(tracker.agents.values())));
          } else if (!this.activeRuns.has(sessionId))
            this.publishTranscriptNotice(sessionId, item, false);
        }
        continue;
      }
      if (
        notification.method === 'turn/completed' ||
        (notification.method === 'error' && !params.willRetry)
      )
        this.backgroundTerminals.turnFinished(threadId);
      if (
        notification.method === 'item/started' ||
        notification.method === 'item/completed'
      )
        this.backgroundTerminals.observe(
          sessionId,
          threadId,
          notification.method,
          raw,
        );
      if (
        ['item/started', 'item/completed'].includes(notification.method) &&
        raw.type === 'subAgentActivity'
      ) {
        const id = textValue(raw.agentThreadId);
        if (id && id !== rootId) {
          const old = tracker.agents.get(id);
          const status =
            raw.kind === 'completed'
              ? 'completed'
              : raw.kind === 'failed'
                ? 'error'
              : raw.kind === 'interrupted'
                ? 'interrupted'
                : raw.kind === 'started'
                  ? 'running'
                  : undefined;
          this.publishSubagents(sessionId, [
            tracker.upsert(
              id,
              {
                ...(!old
                  ? {
                      parentAgentId: threadId === rootId ? undefined : threadId,
                      agentType: 'agent',
                    }
                  : {}),
                ...(status ? { executionStatus: status } : {}),
                ...(raw.kind === 'started' && !old?.parentToolUseId ? { parentToolUseId: textValue(raw.id) } : {}),
                ...(textValue(raw.agentPath)
                  ? { agentPath: textValue(raw.agentPath) }
                  : {}),
                ...(textValue(raw.model)
                  ? { model: textValue(raw.model) }
                  : {}),
                ...(textValue(raw.reasoningEffort)
                  ? { reasoningEffort: textValue(raw.reasoningEffort) }
                  : {}),
              },
              timestamp,
            ),
          ]);
          this.loadSubagentMetadata(sessionId, id);
        }
        if (notification.method === 'item/completed') {
          const activity = codexSubagentActivity(raw, timestamp);
          if (activity && threadId === rootId && !this.activeRuns.has(sessionId))
            this.publishTranscriptNotice(sessionId, activity, false);
          else if (activity && threadId !== rootId)
            tracker.storeItem(threadId, activity);
        }
      }
      if (
        ['item/started', 'item/completed'].includes(notification.method) &&
        raw.type === 'collabAgentToolCall'
      ) {
        const changed = tracker.collaboration(raw, timestamp, rootId);
        if (changed.length) this.publishSubagents(sessionId, changed);
        for (const agent of changed)
          this.loadSubagentMetadata(sessionId, agent.agentId);
      }
      const agent = tracker.agents.get(threadId);
      if (!agent) return;
      if (
        notification.method === 'turn/started' ||
        notification.method === 'turn/completed' ||
        notification.method === 'item/started' ||
        notification.method === 'item/completed'
      )
        this.loadSubagentMetadata(sessionId, threadId);
      if (notification.method === 'thread/settings/updated') {
        const settings = record(params.threadSettings);
        const model = textValue(settings.model);
        const reasoningEffort = textValue(settings.effort);
        if (model || reasoningEffort)
          this.publishSubagents(
            sessionId,
            [
              tracker.upsert(
                threadId,
                {
                  ...(model ? { model } : {}),
                  ...(reasoningEffort ? { reasoningEffort } : {}),
                },
                timestamp,
              ),
            ],
            false,
          );
        return;
      }
      if (notification.method === 'thread/tokenUsage/updated') {
        const usage = record(params.tokenUsage);
        if (!Object.keys(record(usage.last)).length) return;
        // Live notifications are ordered; multiple responses may arrive in the same millisecond.
        Object.assign(agent, {
          contextUsage: codexContextUsage(
            agent.model ?? null,
            usage.last,
            usage.modelContextWindow,
          ),
          contextUsageUpdatedAt: timestamp,
        });
        this.publishSubagents(sessionId, [agent], false);
        return;
      }
      if (notification.method === 'item/completed')
        this.receiveCodexAsyncUserInput(sessionId, raw, threadId);
      if (notification.method === 'serverRequest/resolved') {
        const requestId = String(params.requestId);
        const requests = this.delegatedRequests.get(sessionId);
        const input = requests?.userInputRequests.get(requestId);
        const permission = requests?.permissionRequests.get(requestId);
        this.resolvedDelegatedRequests.add(requestId);
        while (this.resolvedDelegatedRequests.size > 1000)
          this.resolvedDelegatedRequests.delete(
            this.resolvedDelegatedRequests.values().next().value!,
          );
        requests?.userInputRequests.delete(requestId);
        requests?.permissionRequests.delete(requestId);
        input?.resolve({ action: 'cancel' });
        permission?.resolve({ approved: false });
        this.refreshPendingUserInput(sessionId);
      }
      let status: ClaudeSubagentState['executionStatus'];
      if (notification.method === 'turn/started') status = 'running';
      else if (notification.method === 'turn/completed')
        status = executionStatus(record(params.turn).status);
      else if (notification.method === 'thread/status/changed') {
        const rawStatus = record(params.status);
        status =
          rawStatus.type === 'active' &&
          Array.isArray(rawStatus.activeFlags) &&
          rawStatus.activeFlags.length
            ? 'waiting'
            : executionStatus(rawStatus.type);
        // notLoaded/idle alone cannot establish whether a restored child completed its assignment.
        if (rawStatus.type === 'idle') status = undefined;
      } else if (notification.method === 'error' && !params.willRetry)
        status = 'error';
      else if (notification.method === 'thread/closed') status = 'closed';
      if (status)
        this.publishSubagents(sessionId, [
          tracker.upsert(threadId, { executionStatus: status }, timestamp),
        ]);
      const items =
        tracker.liveItems.get(threadId) ??
        new Map<string, ClaudeTranscriptItem>();
      tracker.liveItems.set(threadId, items);
      const storeItem = (item: ClaudeTranscriptItem) =>
        tracker.storeItem(threadId, item);
      if (['item/started', 'item/completed'].includes(notification.method)) {
        const message = codexUserMessage(raw);
        if (message) {
          storeItem({ id: message.id, kind: 'user', content: message.text, timestamp });
          if (!agent.prompt)
            this.publishSubagents(
              sessionId,
              [tracker.upsert(threadId, { prompt: message.text }, timestamp)],
              false,
            );
          return;
        }
        const translated = this.translateAppServerItem(
          raw,
          new Map(),
          new Map(),
          new Map(),
          { isFinal: notification.method === 'item/completed' },
        );
        if (translated) {
          const tool = this.toToolUseItem(translated, timestamp);
          if (tool) {
            storeItem(tool);
            if (notification.method === 'item/completed') {
              const result = this.toToolResultItem(translated, timestamp);
              if (result) storeItem(result);
            }
          } else if (record(translated).type === 'collaboration_message') {
            const incoming = translated as unknown as ClaudeTranscriptItem;
            storeItem({
              id: incoming.id,
              kind: 'system',
              content: incoming.content,
              agentMessage: incoming.agentMessage,
              notice: incoming.notice,
              timestamp,
            });
          } else if (
            translated.type === 'agent_message' ||
            translated.type === 'reasoning'
          ) {
            storeItem({
              id: translated.id,
              kind:
                translated.type === 'agent_message' ? 'assistant' : 'thinking',
              content: translated.text,
              ...(translated.assistantPhase ? { assistantPhase: translated.assistantPhase } : {}),
              timestamp,
            });
            if (translated.type === 'agent_message' && translated.text)
              this.publishSubagents(
                sessionId,
                [
                  tracker.upsert(
                    threadId,
                    { lastAssistantMessage: translated.text },
                    timestamp,
                  ),
                ],
                false,
              );
          }
        }
      } else if (
        notification.method === 'item/agentMessage/delta' &&
        typeof params.itemId === 'string' &&
        typeof params.delta === 'string' &&
        !items.get(params.itemId)?.agentMessage
      ) {
        storeItem({
          id: params.itemId,
          kind: 'assistant',
          content: (items.get(params.itemId)?.content ?? '') + params.delta,
          timestamp,
        });
        // Activity needs a small live preview, not a full lifecycle payload per token.
        const preview = items.get(params.itemId)?.content?.slice(0, 240);
        if (
          preview &&
          preview !== agent.lastAssistantMessage &&
          Date.parse(timestamp) - Date.parse(agent.timestamp) >= 250
        )
          this.publishSubagents(
            sessionId,
            [
              tracker.upsert(
                threadId,
                { lastAssistantMessage: preview },
                timestamp,
              ),
            ],
            false,
          );
      }
      return;
    }
  }

  async getAutocompleteItems() {
    return [];
  }

  async getComposerCommands(sessionId: number, signal: AbortSignal) {
    const { worktreePath } = await this.sessionsService.findOne(sessionId);
    signal.throwIfAborted();
    const skills = await listCodexSkills(this.appServer, worktreePath, true);
    return [...skills.values()].map(({ name, description }) => ({
      id: name, kind: 'skill', trigger: '/', label: `/${name}`, insertText: `$${name}`, description,
    }));
  }

  async forkConversation(
    request: AgentForkConversationRequest,
  ): Promise<AgentForkConversationResult> {
    const session = await this.sessionsService.findOne(request.parentSessionId);
    const target = await this.historyService.forkHistory(
      session.codexSessionId,
      request,
    );
    // Forked threads are already loaded by app-server. Give the child its own
    // MCP identity here; a later resume may ignore configuration overrides.
    const token = await this.mcpAgentTokens.ensureToken(request.childSessionId);
    const { threadId: forkedSessionId } = await this.forkAtTurn(
      target,
      this.elevenexMcpConfig(token),
    );
    return {
      providerSessionId: forkedSessionId,
      draft: target.draft,
      anchorExcerpt: target.anchorExcerpt,
    };
  }

  private elevenexMcpConfig(token: string): Record<string, unknown> {
    // Override this server alone; preserve unrelated user MCP configuration.
    return {
      'mcp_servers.elevenex': {
        url: elevenexMcpUrl(),
        http_headers: { Authorization: `Bearer ${token}` },
        tool_timeout_sec: 660,
      },
    };
  }

  async rewindConversation(
    sessionId: number,
    messageId: string,
  ): Promise<ClaudeTranscriptItem[]> {
    this.assertNotRewinding(sessionId);
    if (this.activeRuns.has(sessionId) || this.unconfirmedStops.has(sessionId) || this.backgroundRefs.has(sessionId)) {
      throw new ConflictException(
        'Cannot edit a message while Codex is actively running.',
      );
    }
    const current = this.runtimeStates.get(sessionId);
    if (current && (current.pendingPrompts.length || this.queuedDispatches.current(current).length))
      throw new ConflictException('Resolve queued messages before editing.');

    this.rewindingSessions.add(sessionId);
    try {
      return await this.rewindIdleConversation(sessionId, messageId);
    } finally {
      this.rewindingSessions.delete(sessionId);
    }
  }

  private assertNotRewinding(sessionId: number): void {
    if (this.rewindingSessions.has(sessionId)) {
      throw new ConflictException(
        'A Codex message edit is already in progress.',
      );
    }
  }

  private async rewindIdleConversation(
    sessionId: number,
    messageId: string,
  ): Promise<ClaudeTranscriptItem[]> {
    const generation = this.sessionGenerations.get(sessionId);
    const session = await this.sessionsService.findOne(sessionId);
    const rewindTarget = await this.historyService.rewindHistory(
      session.codexSessionId,
      messageId,
    );
    const token = await this.mcpAgentTokens.ensureToken(sessionId);
    const { threadId: rewoundSessionId, history } =
      await this.forkAtTurn(rewindTarget, this.elevenexMcpConfig(token));
    if (generation !== this.sessionGenerations.get(sessionId))
      throw new ConflictException('The session closed while the message was being edited.');
    this.sessionsService.replaceEditedConversation(sessionId, 'codex', rewindTarget.threadId,
      rewoundSessionId, rewindTarget.promptTimestamp);

    const state = this.ensureRuntimeState(sessionId);
    state.notices.clear();
    state.codexSessionId = rewoundSessionId;
    state.runPhase = 'idle';
    state.sessionState = 'idle';
    state.canInterrupt = false;
    state.pendingPrompts = [];
    state.queuePaused = false;
    state.liveItems = [];
    state.pendingPermissionRequest = null;
    state.pendingUserInputRequest = null;
    state.asyncUserInputRequests.clear();
    state.asyncAnswerPrompts.clear();
    state.lastError = null;
    state.contextUsage = null;
    this.subagentTrackers.delete(sessionId);
    this.emitEvent({ type: 'conversation_rewound', payload: { sessionId } });
    this.emitRunState(sessionId);
    this.emitEvent({ type: 'complete', payload: { sessionId } });

    return history;
  }

  private async forkAtTurn(
    target: {
      threadId: string;
      beforeTurnId?: string;
      lastTurnId?: string;
    },
    config?: Record<string, unknown>,
  ): Promise<{ threadId: string; history: ClaudeTranscriptItem[] }> {
    // Validate the boundary before creating a child, including when a native
    // beforeTurnId fork excludes that turn from its response entirely.
    const source = await this.appServer.request<CodexThreadHistoryResult>(
      'thread/read',
      { threadId: target.threadId, includeTurns: true },
    );
    if (
      source.thread?.id !== target.threadId ||
      !Array.isArray(source.thread.turns)
    ) {
      throw new Error('Codex did not return the source thread history.');
    }
    if (source.thread.historyMode === 'paginated') {
      source.thread.turns = await this.historyService.getThreadTurns(
        target.threadId,
      );
    }
    const index = source.thread.turns.findIndex(
      (turn) => turn.id === (target.beforeTurnId ?? target.lastTurnId),
    );
    if (index < 0)
      throw new Error('The selected Codex turn was not copied into the fork.');
    if (
      target.lastTurnId &&
      source.thread.turns[index].status === 'inProgress'
    ) {
      throw new ConflictException(
        'Cannot fork through a Codex turn that is still running.',
      );
    }
    const retained = source.thread.turns.slice(
      0,
      index + (target.beforeTurnId ? 0 : 1),
    );
    // Current CLIs trim natively and no longer expose thread/rollback. Older
    // CLIs ignore the boundary fields, so only use rollback if the returned
    // child still contains the complete source prefix.
    const fork = await this.appServer.request<CodexThreadHistoryResult>(
      'thread/fork',
      {
        threadId: target.threadId,
        ...(config ? { config } : {}),
        ...(target.beforeTurnId
          ? { beforeTurnId: target.beforeTurnId }
          : { lastTurnId: target.lastTurnId }),
      },
    );
    const thread = fork.thread;
    if (!thread?.id || !Array.isArray(thread.turns)) {
      throw new Error('Codex did not return the forked thread history.');
    }
    if (
      thread.turns.length < retained.length ||
      thread.turns
        .slice(0, retained.length)
        .some((turn, i) => turn.id !== retained[i].id) ||
      (thread.turns.length > retained.length &&
        thread.turns[retained.length].id !==
          source.thread.turns[retained.length]?.id)
    ) {
      throw new Error('Codex did not retain the requested fork history.');
    }
    const numTurns = thread.turns.length - retained.length;
    if (numTurns > 0) {
      const rollback = await this.appServer.request<CodexThreadHistoryResult>(
        'thread/rollback',
        { threadId: thread.id, numTurns },
      );
      if (
        rollback.thread?.id !== thread.id ||
        rollback.thread.turns?.length !== retained.length ||
        rollback.thread.turns.some((turn, i) => turn.id !== retained[i].id)
      ) {
        throw new Error('Codex did not retain the requested fork history.');
      }
    }
    const expectedUserMessages = retained.reduce(
      (count, turn) =>
        count + turn.items.filter((item) => item.type === 'userMessage').length,
      0,
    );
    const history = await this.historyService.waitForHistory(
      thread.id,
      expectedUserMessages,
      thread.path ?? undefined,
    );
    return { threadId: thread.id, history };
  }

  async prewarmSession(sessionId: number): Promise<void> {
    if (this.activeRuns.has(sessionId)) {
      return;
    }
    const now = Date.now();
    const last = this.lastPrewarmAt.get(sessionId) ?? 0;
    if (now - last < CODEX_PREWARM_COOLDOWN_MS) {
      return;
    }
    const existing = this.prewarmInFlight.get(sessionId);
    if (existing) {
      return existing;
    }
    const promise = (async () => {
      const session = await this.sessionsService.findOne(sessionId);
      const state = this.ensureRuntimeState(sessionId, session.codexSessionId, undefined, session.agentSelection);
      state.cachedWorktreePath = session.worktreePath;
      await this.refreshAuthStatusFast(state, sessionId);
      await this.appServer.prewarm();
      if (state.authStatus?.authMethod === 'oauth') {
        await this.refreshCodexPlanUsage();
      }
      this.lastPrewarmAt.set(sessionId, Date.now());
    })()
      .catch((error) => {
        this.logger.debug(
          `Codex prewarm failed session=${sessionId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      })
      .finally(() => {
        this.prewarmInFlight.delete(sessionId);
      });
    this.prewarmInFlight.set(sessionId, promise);
    return promise;
  }

  async setSelectedModel(
    sessionId: number,
    model: string | null,
  ): Promise<CodexRuntimeStatePayload> {
    const session = await this.sessionsService.findOne(sessionId);
    const state = this.ensureRuntimeState(sessionId, session.codexSessionId, undefined, session.agentSelection);
    const lead = session.workspaceRole === 'lead_checkout';
    const option = lead ? this.codexModels.find(option => option.id === model) : undefined;
    const disableFast = option?.supportsFastMode !== true && option !== undefined;
    const effort = option && state.reasoningEffort && !option.reasoningEfforts?.includes(state.reasoningEffort)
      ? option.reasoningEfforts?.[0] ?? null
      : undefined;
    if (session.agentSelection?.provider === 'codex' || lead)
      this.sessionsService.updateSessionAgentSelection(sessionId, 'codex', {
        model, ...(disableFast ? { fastMode: false } : {}),
        ...(effort !== undefined ? { reasoningEffort: effort } : {}),
      });
    state.selectedModel = model;
    state.modelExplicitlySelected = Boolean(model);
    state.pendingFastModeDefault = false;
    if (disableFast) state.fastMode = false;
    if (effort !== undefined) state.reasoningEffort = effort;
    this.emitRunState(sessionId);
    return this.toRuntimeStatePayload(sessionId, state);
  }

  nativeAppLaunchPolicy(sessionId: number): import('../agent-runtime/agent-runtime.types.js').NativeAppLaunchPolicy {
    const state = this.runtimeStates.get(sessionId);
    if (state?.planMode) return 'plan';
    if (state?.selectedPermissionMode !== 'bypassPermissions') return 'request';
    const run = this.activeRuns.get(sessionId);
    return !!run?.turnId && run.unrestrictedExecution === true &&
      !run.interruptRequested && !run.abortController.signal.aborted ? 'launch' : 'request';
  }

  async setPermissionMode(
    sessionId: number,
    mode: CodexPermissionMode | null,
  ): Promise<CodexRuntimeStatePayload> {
    const session = await this.sessionsService.findOne(sessionId);
    const state = this.ensureRuntimeState(sessionId, session.codexSessionId, undefined, session.agentSelection);
    const normalized = this.normalizePermissionModeSelection(
      mode,
      state.selectedPermissionMode,
    );
    state.selectedPermissionMode = normalized.permissionMode;
    if (normalized.planMode !== undefined) {
      state.planMode = normalized.planMode;
      await this.sessionsService.updatePlanMode(sessionId, normalized.planMode);
    }
    if (state.sessionMetadata) {
      state.sessionMetadata = {
        ...state.sessionMetadata,
        permissionMode: state.selectedPermissionMode,
      };
    }
    this.emitRunState(sessionId);
    return this.toRuntimeStatePayload(sessionId, state);
  }

  async setAgentAutonomy(
    sessionId: number,
    mode: string,
  ): Promise<CodexRuntimeStatePayload> {
    const policy = permissionModeForAutonomy(mode);
    await this.setPermissionMode(sessionId, policy.permissionMode);
    return this.setPlanMode(sessionId, policy.planMode);
  }

  async setPlanMode(
    sessionId: number,
    enabled: boolean,
  ): Promise<CodexRuntimeStatePayload> {
    const session = await this.sessionsService.findOne(sessionId);
    const state = this.ensureRuntimeState(
      sessionId,
      session.codexSessionId,
      session.planMode ?? undefined,
      session.agentSelection,
    );
    await this.sessionsService.updatePlanMode(sessionId, enabled);
    state.planMode = enabled;
    this.emitRunState(sessionId);
    return this.toRuntimeStatePayload(sessionId, state);
  }

  private normalizePermissionModeSelection(
    mode: CodexPermissionMode | null,
    current: CodexPermissionMode | null,
  ): { permissionMode: CodexPermissionMode; planMode?: boolean } {
    if (mode === 'plan') {
      return {
        permissionMode: this.normalizeStoredPermissionMode(current),
        planMode: true,
      };
    }
    if (mode === 'planBypass') {
      return { permissionMode: 'bypassPermissions', planMode: true };
    }
    return { permissionMode: mode ?? 'default' };
  }

  private normalizeStoredPermissionMode(
    mode: CodexPermissionMode | null,
  ): CodexPermissionMode {
    return mode && mode !== 'plan' && mode !== 'planBypass' ? mode : 'default';
  }

  async setReasoningEffort(
    sessionId: number,
    effort: string | null,
  ): Promise<CodexRuntimeStatePayload> {
    const session = await this.sessionsService.findOne(sessionId);
    const state = this.ensureRuntimeState(sessionId, session.codexSessionId, undefined, session.agentSelection);
    if (session.agentSelection?.provider === 'codex' || session.workspaceRole === 'lead_checkout')
      this.sessionsService.updateSessionAgentSelection(sessionId, 'codex', { reasoningEffort: effort });
    state.reasoningEffort = effort;
    this.emitRunState(sessionId);
    return this.toRuntimeStatePayload(sessionId, state);
  }

  async setFastMode(
    sessionId: number,
    enabled: boolean,
  ): Promise<CodexRuntimeStatePayload> {
    const session = await this.sessionsService.findOne(sessionId);
    const state = this.ensureRuntimeState(sessionId, session.codexSessionId, undefined, session.agentSelection);
    if (session.workspaceRole === 'lead_checkout')
      this.sessionsService.updateSessionAgentSelection(sessionId, 'codex', { fastMode: enabled });
    state.fastMode = enabled;
    state.pendingFastModeDefault = false;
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
    if (options.waitForCompletion !== false)
      return this.runPrompt(sessionId, prompt, titlePrompt, images, options);
    let owned = false;
    const generation = this.sessionGenerations.get(sessionId) ?? 0;
    let accepted!: () => void;
    const receipt = new Promise<void>((resolve) => { accepted = resolve; });
    const completion = this.runPrompt(sessionId, prompt, titlePrompt, images, {
      ...options,
      onAccepted: (disposition) => {
        owned = true;
        options.onAccepted?.(disposition);
        accepted();
      },
    });
    // Keep runtime ownership and stop/cleanup intact after HTTP acknowledges the send.
    // In particular a late turn-change cleanup failure must still reach the live UI.
    void completion.catch((error: unknown) => {
      if (!owned || this.invalidatedSessions.has(sessionId) ||
          generation !== (this.sessionGenerations.get(sessionId) ?? 0)) return;
      const state = this.ensureRuntimeState(sessionId);
      const message = error instanceof Error ? error.message : String(error);
      state.lastError = message;
      state.runPhase = 'error';
      state.sessionState = 'idle';
      state.canInterrupt = false;
      this.emitEvent({ type: 'error', payload: { sessionId, message } });
      this.emitRunState(sessionId);
      this.logger.error(`Codex run failed session=${sessionId}: ${message}`);
    });
    await Promise.race([receipt, completion]);
  }

  pendingTurnRelease(sessionId: number): Promise<void> | undefined {
    return this.activeRuns.get(sessionId)?.completionPromise;
  }

  private queuePromptIfBusy(
    sessionId: number, prompt: string, images: AgentImageInput[], options: AgentPromptOptions,
  ): boolean {
    if (this.unconfirmedStops.has(sessionId)) {
      this.emitRunState(sessionId);
      throw new ConflictException(CODEX_STOP_UNCONFIRMED_MESSAGE);
    }
    if (
      this.activeRuns.has(sessionId) ||
      this.runtimeStates.get(sessionId)?.queuePaused
    ) {
      options.beforeDispatch?.('queued');
      const state = this.ensureRuntimeState(sessionId);
      state.pendingPrompts = [
        ...state.pendingPrompts,
        {
          id: randomUUID(),
          prompt,
          ...(options.agentMessage ? { agentMessage: true as const } : {}),
          queuedAt: new Date().toISOString(),
          ...(images.length ? { images } : {}),
        },
      ];
      if (this.activeRuns.get(sessionId)?.interruptRequested) {
        state.queuePaused = true;
      }
      this.emitRunState(sessionId);
      return true;
    }
    return false;
  }

  private async runPrompt(
    sessionId: number,
    prompt: string,
    titlePrompt?: string,
    images?: AgentImageInput[],
    options: AgentPromptOptions = {},
  ): Promise<void> {
    const { onAccepted, beforeDispatch } = options;
    const generation = this.sessionGenerations.get(sessionId) ?? 0;
    this.assertNotRewinding(sessionId);
    const trimmedPrompt = prompt.trim();
    const validatedImages = this.validateImageInputs(images);
    if (!trimmedPrompt && !validatedImages.length) return;
    if (
      options.preferSteering &&
      !options.queue &&
      !validatedImages.length &&
      this.activeRuns.has(sessionId)
    ) {
      if (await this.trySteerFollowUp(sessionId, trimmedPrompt, options.requireSteering === true)) {
        onAccepted?.('steered');
        return;
      }
      this.assertNotRewinding(sessionId);
      if (
        this.invalidatedSessions.has(sessionId) ||
        generation !== (this.sessionGenerations.get(sessionId) ?? 0)
      ) {
        throw new ConflictException(
          'This session was closed. Reopen its task before continuing.',
        );
      }
    }
    if (options?.requireSteering)
      throw new ConflictException('No active turn can accept live steering.');
    if (this.queuePromptIfBusy(sessionId, trimmedPrompt, validatedImages, options)) {
      onAccepted?.('queued');
      return;
    }

    // Skip the SQLite round-trip when we already have the session details
    // cached from a prior turn — the worktree path doesn't change across
    // turns and the codex session id is mirrored on the runtime state.
    let cachedState = this.runtimeStates.get(sessionId);
    let worktreePath = cachedState?.cachedWorktreePath ?? null;
    let isNewSession = false;
    const shouldLoadSessionForTitle =
      !worktreePath || !cachedState?.codexSessionId;
    if (shouldLoadSessionForTitle) {
      const hadCachedWorktreePath = Boolean(worktreePath);
      const session = await this.sessionsService.findOne(sessionId);
      if (
        this.invalidatedSessions.has(sessionId) ||
        generation !== (this.sessionGenerations.get(sessionId) ?? 0)
      ) {
        throw new ConflictException(
          'This session was closed. Reopen its task before continuing.',
        );
      }
      worktreePath = session.worktreePath;
      isNewSession =
        (!session.codexSessionId || session.codexSessionId === '-1') &&
        this.titleService.isAutoGeneratedName(session.name);
      cachedState = this.ensureRuntimeState(
        sessionId, session.codexSessionId, session.planMode ?? undefined, session.agentSelection,
      );
      cachedState.cachedWorktreePath = worktreePath;
      this.logger.log(
        `Codex session title eligibility checked session=${sessionId} source=${hadCachedWorktreePath ? 'cached_state_refresh' : 'session_load'} hasCodexSessionId=${Boolean(session.codexSessionId && session.codexSessionId !== '-1')} currentName=${JSON.stringify(session.name)} shouldGenerate=${isNewSession}`,
      );
    } else {
      this.logger.debug(
        `Codex session title generation skipped session=${sessionId} reason=existing_codex_session`,
      );
    }
    if (!worktreePath) {
      throw new BadRequestException(
        `Session ${sessionId} does not have a worktree path`,
      );
    }
    if (
      this.invalidatedSessions.has(sessionId) ||
      generation !== (this.sessionGenerations.get(sessionId) ?? 0)
    ) {
      throw new ConflictException(
        'This session was closed. Reopen its task before continuing.',
      );
    }
    const resolvedWorktreePath = worktreePath;
    this.assertNotRewinding(sessionId);
    // A concurrent cold send can claim the turn while we load its session.
    if (this.queuePromptIfBusy(sessionId, trimmedPrompt, validatedImages, options)) {
      onAccepted?.('queued');
      return;
    }
    const state = cachedState ?? this.ensureRuntimeState(sessionId);
    state.runPhase = 'running';
    state.sessionState = 'running';
    state.canInterrupt = true;
    state.lastError = null;
    state.latestApiRetry = null;
    state.liveItems = [];
    // Both the DB status write and the auth refresh are not on the critical
    // path for streaming the first token — fire them off in the background.
    // The auth refresh spawns `codex --version` (process spawn ~100-500ms),
    // which is the single biggest contributor to per-prompt latency.
    void this.sessionsService
      .updateStatus(sessionId, 'active')
      .catch((error) =>
        this.logger.warn(
          `Failed to mark session ${sessionId} active: ${String(error)}`,
        ),
      );
    void this.refreshAuthStatusFast(state, sessionId).catch(() => undefined);
    this.emitRunState(sessionId);

    if (isNewSession) {
      const effectiveTitlePrompt = (titlePrompt ?? trimmedPrompt).trim();
      if (effectiveTitlePrompt) {
        this.logger.log(
          `Codex session title generation scheduled session=${sessionId} worktreePath=${JSON.stringify(resolvedWorktreePath)} promptLength=${effectiveTitlePrompt.length}`,
        );
        setImmediate(() => {
          void this.generateAndSaveSessionTitle(
            sessionId,
            resolvedWorktreePath,
            effectiveTitlePrompt,
          );
        });
      } else {
        this.logger.warn(
          `Codex session title generation skipped session=${sessionId} reason=empty_prompt`,
        );
      }
    }

    const abortController = new AbortController();
    let resolveCompletion = () => {};
    const completionPromise = new Promise<void>((resolve) => {
      resolveCompletion = resolve;
    });
    let resolveTurnReady = () => {};
    const turnReadyPromise = new Promise<void>((resolve) => {
      resolveTurnReady = resolve;
    });
    const activeRun: CodexActiveRunState = {
      threadId: state.codexSessionId,
      turnId: null,
      turnReadyPromise,
      resolveTurnReady,
      abortController,
      interruptRequested: false,
      completionPromise,
      resolveCompletion,
      startedAtMs: Date.now(),
      permissionRequests: new Map(),
      userInputRequests: new Map(),
    };
    this.activeRuns.set(sessionId, activeRun);
    const ownsSession = () => !this.invalidatedSessions.has(sessionId) &&
      generation === (this.sessionGenerations.get(sessionId) ?? 0) && this.runtimeStates.get(sessionId) === state;

    if (!beforeDispatch) onAccepted?.('running');
    let stagedImageDir: string | null = null;
    let changeCapture: TurnChangeCapture | undefined;
    let completed = false;
    let interrupted = false;
    let confirmedFinal: { promptId: string; text: string } | undefined;
    try {
      changeCapture = await this.turnChanges?.begin(sessionId, 'codex', resolvedWorktreePath);
      if (!ownsSession() || abortController.signal.aborted || activeRun.interruptRequested) return;
      const built = await this.buildCodexInput(
        resolvedWorktreePath, markSessionAgentTurn(trimmedPrompt, options.agentMessage), validatedImages,
      );
      stagedImageDir = built.tempDir;

      for await (const event of this.runTurnOnAppServer(
        sessionId,
        state,
        resolvedWorktreePath,
        built.input,
        abortController.signal,
        changeCapture,
        beforeDispatch,
        beforeDispatch ? () => onAccepted?.('running') : undefined,
        options.onTurnFinal
          ? (promptId, text) => {
              confirmedFinal = { promptId, text };
            }
          : undefined,
        beforeDispatch ? options.onDispatchRejected : undefined,
      )) {
        if (!ownsSession() || this.activeRuns.get(sessionId) !== activeRun) {
          break;
        }
        const run = this.activeRuns.get(sessionId);
        if (run?.interruptRequested) {
          break;
        }
        if (event.type === 'turn.interrupted') { interrupted = true; continue; }
        if (event.type === 'turn.completed') completed = true;
        // Synchronous event handler — no awaits on the hot path. The one
        // historically-async branch (persisting the codex session id) is now
        // fire-and-forget so it can't stall delta delivery.
        this.handleCodexEvent(sessionId, state, event, resolvedWorktreePath);
      }
      if (!ownsSession()) return;
      if (interrupted || abortController.signal.aborted || activeRun.interruptRequested)
        this.finalizeInterruptedRun(sessionId);
      else {
        if (
          completed &&
          confirmedFinal &&
          !state.lastError &&
          this.activeRuns.get(sessionId) === activeRun &&
          !this.unconfirmedStops.has(sessionId)
        ) {
          options.onTurnFinal?.(confirmedFinal.promptId, confirmedFinal.text);
        }
        this.finishRun(sessionId);
      }
    } catch (error) {
      if (!ownsSession()) return;
      const run = this.activeRuns.get(sessionId);
      if (run?.interruptRequested || abortController.signal.aborted) {
        this.finalizeInterruptedRun(sessionId);
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      state.lastError = message;
      state.runPhase = 'error';
      state.sessionState = 'idle';
      state.canInterrupt = false;
      this.emitEvent({ type: 'error', payload: { sessionId, message } });
      this.emitRunState(sessionId);
      this.logger.error(`Codex run failed session=${sessionId}: ${message}`);
    } finally {
      if (ownsSession() && activeRun.threadId && !activeRun.interruptRequested)
        this.backgroundTerminals.turnFinished(activeRun.threadId);
      let changesFinished = false;
      try {
        const changes = await this.turnChanges?.finish(
          changeCapture,
          state.codexSessionId,
        );
        if (changes && ownsSession() && this.activeRuns.get(sessionId) === activeRun)
          this.pushItem(sessionId, changes);
        // Persist after final transcript/change evidence is available. Rewind,
        // interruption, cleanup and a stream without completion are not replies.
        if (
          completed && !interrupted && !state.lastError &&
          !abortController.signal.aborted && !activeRun.interruptRequested &&
          this.activeRuns.get(sessionId) === activeRun && ownsSession()
        ) {
          try {
            await this.sessionsService.markCompletionUnreviewed(sessionId, 'completed');
          } catch (error) {
            this.logger.warn(`Failed to record Codex completion for session ${sessionId}: ${String(error)}`);
          }
        }
        changesFinished = true;
      } finally {
        // Capture failure must not strand the run or unblock automatic dispatch.
        const run = activeRun;
        if (this.activeRuns.get(sessionId) === run) this.activeRuns.delete(sessionId);
        state.asyncAnswerPrompts.clear();
        run.resolveTurnReady();
        run.resolveCompletion();
        if (stagedImageDir) {
          void rm(stagedImageDir, { recursive: true, force: true });
        }
        if (
          changesFinished &&
          ownsSession() &&
          !state.lastError &&
          !state.queuePaused &&
          state.pendingPrompts.length > 0
        ) {
          this.dispatchQueuedPrompt(sessionId, state);
        }
      }
    }
  }

  private async trySteerFollowUp(
    sessionId: number,
    text: string,
    explicit: boolean,
  ): Promise<boolean> {
    const run = this.activeRuns.get(sessionId);
    const state = this.runtimeStates.get(sessionId);
    const turnId = run?.turnId;
    if (
      !run?.threadId ||
      !turnId ||
      run.interruptRequested ||
      run.abortController.signal.aborted ||
      this.unconfirmedStops.has(sessionId) ||
      state?.queuePaused ||
      (!explicit && state?.pendingPrompts.length)
    ) return false;

    try {
      const cwd = state?.cachedWorktreePath;
      const input = cwd ? await codexSkillInput(this.appServer, cwd, text) : [{ type: 'text', text }];
      if (this.activeRuns.get(sessionId) !== run || run.turnId !== turnId ||
          run.interruptRequested || run.abortController.signal.aborted || this.unconfirmedStops.has(sessionId) ||
          state?.queuePaused || (!explicit && state?.pendingPrompts.length)) return false;
      await this.appServer.request('turn/steer', {
        threadId: run.threadId,
        expectedTurnId: turnId,
        input,
      });
      return true;
    } catch (error) {
      // Invalid requests include a turn that settled before the steer arrived.
      // A transport failure has an unknown outcome and must never replay input.
      if (
        error instanceof CodexAppServerResponseError &&
        (error.code === -32600 || error.code === -32601 || error.code === -32602)
      )
        return false;
      throw error;
    }
  }

  async interrupt(sessionId: number): Promise<void> {
    const state = this.ensureRuntimeState(sessionId);
    if (state.pendingPrompts.length > 0) {
      state.queuePaused = true;
      this.emitRunState(sessionId);
    }
    const run =
      this.activeRuns.get(sessionId) ?? this.unconfirmedStops.get(sessionId);
    if (!run) {
      const hadBackgroundWork =
        this.subagentBackgroundWork(sessionId).length > 0;
      await this.interruptSubagents(sessionId);
      if (hadBackgroundWork) this.finalizeInterruptedRun(sessionId);
      return;
    }
    run.interruptRequested = true;
    this.unconfirmedStops.set(sessionId, run);
    this.emitRunState(sessionId);
    this.resolvePendingCodexRequests(run);
    run.abortController.abort();
    // An in-flight turn/start must return its IDs before we can stop it. If
    // initialization was cancelled before dispatch, completion wins instead.
    try {
      await Promise.race([run.turnReadyPromise, run.completionPromise]);
      // Tell the app-server to cancel the in-flight turn so it stops producing
      // model output; the abort signal also closes the local notification loop.
      if (run.threadId && run.turnId) {
        try {
          await this.appServer.request(
            'turn/interrupt',
            { threadId: run.threadId, turnId: run.turnId },
            5_000,
          );
        } catch {
          // A turn may already have completed. Verify its state below; a failed
          // request alone is never evidence that its checkout is safe to reuse.
        }
        await this.confirmTurnStopped(run);
        if (!this.invalidatedSessions.has(sessionId))
          this.backgroundTerminals.turnFinished(run.threadId);
      }
      await this.interruptSubagents(sessionId);
      await run.completionPromise.catch(() => undefined);
    } catch (error) {
      if (this.unconfirmedStops.get(sessionId) === run) {
        const message = error instanceof Error ? error.message : String(error);
        state.lastError = `${CODEX_STOP_UNCONFIRMED_MESSAGE} ${message}`;
        this.emitRunState(sessionId);
        this.emitEvent({
          type: 'error',
          payload: { sessionId, message: state.lastError },
        });
      }
      throw error;
    }
    if (this.unconfirmedStops.get(sessionId) !== run) return;
    this.unconfirmedStops.delete(sessionId);
    if (this.activeRuns.get(sessionId) === run) {
      this.activeRuns.delete(sessionId);
    }
    this.finalizeInterruptedRun(sessionId);
  }

  private async confirmTurnStopped(
    run: Pick<CodexActiveRunState, 'threadId' | 'turnId'>,
  ): Promise<string> {
    const deadline = Date.now() + 5_000;
    do {
      const response = await this.appServer.request<{
        thread?: { turns?: Array<{ id: string; status: string }> };
      }>('thread/read', { threadId: run.threadId, includeTurns: true }, 2_000);
      const turn = response.thread?.turns?.find(
        (turn) => turn.id === run.turnId,
      );
      if (turn && ['completed', 'interrupted', 'failed'].includes(turn.status))
        return turn.status;
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
    } while (Date.now() < deadline);
    throw new ConflictException(
      'Codex has not confirmed that the turn stopped. The task environment remains reserved; retry stopping it.',
    );
  }

  async stopSubagent(sessionId: number, agentId: string): Promise<void> {
    const tracker = this.subagentTrackers.get(sessionId);
    const state = this.runtimeStates.get(sessionId);
    const agent = tracker?.agents.get(agentId);
    if (!state || !agent || !isAgentActive(agent) || agentId === state.codexSessionId)
      throw new ConflictException('This agent is no longer available to stop.');
    await this.interruptSubagents(sessionId, agentId);
    if (this.runtimeStates.get(sessionId) !== state || this.invalidatedSessions.has(sessionId)) return;
    const requests = this.delegatedRequests.get(sessionId);
    for (const store of [this.activeRuns.get(sessionId), requests]) {
      if (!store) continue;
      for (const [id, pending] of store.permissionRequests) if (pending.request.agentId === agentId) {
        pending.resolve({ approved: false, message: 'Interrupted' }); store.permissionRequests.delete(id);
      }
      for (const [id, pending] of store.userInputRequests) if (pending.request.agentId === agentId) {
        pending.resolve({ action: 'cancel' }); store.userInputRequests.delete(id);
      }
    }
    this.refreshPendingUserInput(sessionId);
  }

  private async interruptSubagents(sessionId: number, agentId?: string): Promise<void> {
    const generation = this.sessionGenerations.get(sessionId) ?? 0;
    const tracker = this.subagentTrackers.get(sessionId);
    if (!tracker) return;
    const delegated = this.delegatedRequests.get(sessionId);
    if (delegated && !agentId) this.resolvePendingCodexRequests(delegated);
    const active = [...tracker.agents.values()].filter(agent => isAgentActive(agent) && (!agentId || agent.agentId === agentId));
    for (let index = 0; index < active.length; index += 4) {
      await Promise.all(
        active.slice(index, index + 4).map(async (agent) => {
          const response = await this.appServer.request<{
            thread?: { turns?: Array<{ id: string; status: string }> };
          }>(
            'thread/read',
            { threadId: agent.agentId, includeTurns: true },
            5_000,
          );
          const turns = response.thread?.turns;
          if (!turns)
            throw new ConflictException(
              'Codex has not confirmed that its delegated work stopped. Retry stopping this session.',
            );
          const runningTurns = turns.filter(
            (turn) => turn.status === 'inProgress',
          );
          let finalStatus = executionStatus(turns.at(-1)?.status);
          for (const turn of runningTurns) {
            try {
              await this.appServer.request(
                'turn/interrupt',
                { threadId: agent.agentId, turnId: turn.id },
                5_000,
              );
            } catch {
              // The child may finish between read and interrupt. Confirm its state below.
            }
            finalStatus = executionStatus(
              await this.confirmTurnStopped({
                threadId: agent.agentId,
                turnId: turn.id,
              }),
            );
          }
          // A control finishing after teardown must not recreate runtime state.
          if (this.subagentTrackers.get(sessionId) !== tracker || (this.sessionGenerations.get(sessionId) ?? 0) !== generation) return;
          this.publishSubagents(sessionId, [
            tracker.upsert(
              agent.agentId,
              {
                executionStatus: finalStatus ?? 'interrupted',
                ...(agentId && finalStatus !== 'completed' ? { stoppedByUser: true } : {}),
              },
              new Date().toISOString(),
            ),
          ]);
        }),
      );
    }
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
    if (!selected) return;

    state.lastError = null;
    const run = this.activeRuns.get(sessionId);

    // Codex can inject input into the current turn directly. Interrupting and
    // immediately starting a replacement turn races the app-server's turn
    // cleanup: the new user message is persisted, but no inference starts for
    // it until another follow-up arrives.
    if (run) {
      await Promise.race([run.turnReadyPromise, run.completionPromise]);
      if (this.runtimeStates.get(sessionId) !== state || !state.pendingPrompts.includes(selected)) return;
      if (
        this.activeRuns.get(sessionId) === run &&
        run.threadId &&
        run.turnId &&
        !run.interruptRequested
      ) {
        let stagedImageDir: string | null = null;
        state.pendingPrompts = state.pendingPrompts.filter(
          (prompt) => prompt.id !== id,
        );
        state.queuePaused = true;
        const finishDispatch = this.queuedDispatches.begin(state, selected);
        this.emitRunState(sessionId);
        try {
          const built = await this.buildCodexInput(
            state.cachedWorktreePath,
            selected.prompt,
            selected.images ?? [],
          );
          stagedImageDir = built.tempDir;
          await this.appServer.request('turn/steer', {
            threadId: run.threadId,
            expectedTurnId: run.turnId,
            input: built.input,
          });
          state.queuePaused = false;
          this.emitRunState(sessionId);
          if (!this.activeRuns.has(sessionId)) {
            await this.resumePendingPrompts(sessionId);
          }
          return;
        } catch (error) {
          finishDispatch();
          state.pendingPrompts = [
            selected,
            ...state.pendingPrompts.filter((prompt) => prompt.id !== id),
          ];
          state.queuePaused = false;
          this.emitRunState(sessionId);
          if (!this.activeRuns.has(sessionId)) {
            await this.resumePendingPrompts(sessionId);
            return;
          }
          throw error;
        } finally {
          if (stagedImageDir) {
            void rm(stagedImageDir, { recursive: true, force: true });
          }
        }
      }
    }

    // The turn may have completed while the steer action was in flight. In
    // that case promote the selected message and run it as the next turn.
    state.pendingPrompts = [
      selected,
      ...state.pendingPrompts.filter((prompt) => prompt.id !== id),
    ];
    state.queuePaused = false;
    this.emitRunState(sessionId);
    await this.resumePendingPrompts(sessionId);
  }

  async resumePendingPrompts(sessionId: number): Promise<void> {
    const state = this.ensureRuntimeState(sessionId);
    if (!state.pendingPrompts.length) return;
    if (this.unconfirmedStops.has(sessionId)) {
      this.emitRunState(sessionId);
      throw new ConflictException(
        state.lastError ?? CODEX_STOP_UNCONFIRMED_MESSAGE,
      );
    }
    state.queuePaused = false;
    state.lastError = null;
    if (this.activeRuns.has(sessionId)) {
      this.emitRunState(sessionId);
      return;
    }
    this.emitRunState(sessionId);
    this.dispatchQueuedPrompt(sessionId, state);
  }

  private dispatchQueuedPrompt(
    sessionId: number,
    state: CodexRuntimeState,
  ): void {
    setImmediate(() => {
      if (this.runtimeStates.get(sessionId) !== state) return;
      // Stop can become unconfirmed after scheduling. Leave the item untouched
      // until this final guard passes, immediately before invocation.
      if (this.unconfirmedStops.has(sessionId)) {
        this.emitRunState(sessionId);
        return;
      }
      if (state.queuePaused || this.activeRuns.has(sessionId)) return;
      const [next, ...rest] = state.pendingPrompts;
      if (!next) return;
      state.pendingPrompts = rest;
      const finishDispatch = this.queuedDispatches.begin(state, next);
      this.emitRunState(sessionId);
      void this.submitPrompt(
        sessionId,
        next.prompt,
        undefined,
        next.images,
        ...(next.agentMessage ? [{ agentMessage: true as const }] : []),
      ).catch((error) => {
        this.logger.error(
          `Queued Codex prompt failed session=${sessionId}: ${String(error)}`,
        );
        if (this.runtimeStates.get(sessionId) !== state) return;
        state.queuePaused = true;
        state.runPhase = 'error';
        state.sessionState = 'requires_action';
        if (!this.unconfirmedStops.has(sessionId)) {
          const message = error instanceof Error ? error.message : String(error);
          // submitPrompt spans execution and cleanup. A rejection provides no
          // evidence that native work was not dispatched; never requeue it.
          state.lastError = `Queued Codex prompt failed: ${message}. It may have executed and has not been requeued. Review its result before submitting it again.`;
        }
        this.emitRunState(sessionId);
        this.emitEvent({
          type: 'error',
          payload: { sessionId, message: state.lastError! },
        });
      }).finally(() => {
        if (finishDispatch() && this.runtimeStates.get(sessionId) === state)
          this.emitRunState(sessionId);
      });
    });
  }

  clearPendingPrompts(sessionId: number): Promise<void> {
    const state = this.ensureRuntimeState(sessionId);
    if (!state.pendingPrompts.length && !state.queuePaused)
      return Promise.resolve();
    state.pendingPrompts = [];
    state.queuePaused = false;
    this.emitRunState(sessionId);
    return Promise.resolve();
  }

  async approvePermission(
    sessionId: number,
    requestId: string,
    remember = false,
    content?: Record<string, unknown>,
  ): Promise<void> {
    const run = this.storeForRequest(sessionId, requestId);
    const pending = run?.permissionRequests.get(requestId);
    if (!pending) return;
    run?.permissionRequests.delete(requestId);
    this.clearPendingPermission(sessionId, requestId);
    pending.resolve({ approved: true, remember, content });
  }

  async denyPermission(
    sessionId: number,
    requestId: string,
    message?: string,
  ): Promise<void> {
    const run = this.storeForRequest(sessionId, requestId);
    const pending = run?.permissionRequests.get(requestId);
    if (!pending) return;
    await this.recordToolDenial(sessionId, pending.request, message);
    run?.permissionRequests.delete(requestId);
    this.clearPendingPermission(sessionId, requestId);
    pending.resolve({ approved: false, message });
  }

  private async recordToolDenial(
    sessionId: number,
    request: ClaudePermissionRequest,
    message?: string,
  ): Promise<void> {
    const interaction: ClaudeToolInteractionSummary = {
      kind: 'permission',
      decision: 'denied',
      decisionLabel: 'Deny',
      decisionTone: 'warn',
      remember: false,
      content: message?.trim() ? { message: message.trim() } : null,
      requestSnapshot: {
        title: request.title,
        input: request.input,
        codexSessionId:
          request.agentId ?? this.ensureRuntimeState(sessionId).codexSessionId,
      },
      createdAt: request.createdAt,
      resolvedAt: new Date().toISOString(),
    };
    const values = {
      sessionId,
      toolUseId: request.toolUseId,
      toolName: request.toolName,
      interactionKind: interaction.kind,
      decision: interaction.decision,
      remember: false,
      responseContent: interaction.content
        ? JSON.stringify(interaction.content)
        : null,
      requestSnapshot: JSON.stringify(interaction.requestSnapshot),
      createdAt: interaction.createdAt,
      resolvedAt: interaction.resolvedAt,
    };
    await this.db
      .insert(claudeToolInteractions)
      .values(values)
      .onConflictDoUpdate({
        target: [
          claudeToolInteractions.sessionId,
          claudeToolInteractions.toolUseId,
        ],
        set: values,
      });
    const state = this.ensureRuntimeState(sessionId);
    const existing = state.liveItems.find(
      (item) =>
        item.kind === 'tool_use' && item.toolUseId === request.toolUseId,
    );
    this.pushRequestItem(
      sessionId,
      {
        ...(existing ?? {
          id: `${request.toolUseId}:tool_use`,
          kind: 'tool_use',
          toolUseId: request.toolUseId,
          toolName: request.toolName,
          toolKind: request.toolKind,
          toolDisplayName: request.toolDisplayName,
          toolInput: request.input,
          timestamp: request.createdAt,
        }),
        interaction,
      },
      'tool_use',
      request.agentId,
    );
    this.emitEvent({
      type: 'permission_resolved',
      payload: {
        sessionId,
        requestId: request.requestId,
        toolUseId: request.toolUseId,
        decision: 'denied',
        interaction,
      },
    });
  }

  async answerUserInput(
    sessionId: number,
    requestId: string,
    action: 'accept' | 'decline' | 'cancel' = 'accept',
    content?: Record<string, string | number | boolean | string[]>,
  ): Promise<void> {
    const state = this.ensureRuntimeState(sessionId);
    const asyncRequest = state.asyncUserInputRequests.get(requestId);
    if (asyncRequest) {
      state.asyncUserInputRequests.delete(requestId);
      this.refreshPendingUserInput(sessionId);
      if (asyncRequest.agentId) this.publishSubagents(sessionId, []);
      if (action !== 'accept') return;
      const prompt = (asyncRequest.questions ?? [])
        .map((question) => {
          const value = content?.[question.id ?? question.question];
          const answer = Array.isArray(value)
            ? value.join(', ')
            : String(value ?? '');
          return `${question.question}\nAnswer: ${answer}`;
        })
        .join('\n\n');
      const publishAnswer = () => {
        const toolUseId = requestId.slice('codex-async-user-input:'.length);
        const call = codexAsyncQuestionCall(
          toolUseId,
          asyncRequest.questions ?? [],
          asyncRequest.createdAt,
        );
        const answers = codexAsyncQuestionAnswers(call, prompt);
        if (answers)
          this.pushRequestItem(
            sessionId,
            codexAsyncQuestionResult(
              toolUseId,
              answers,
              new Date().toISOString(),
            ),
            'tool_result',
            asyncRequest.agentId,
          );
      };
      try {
        if (asyncRequest.agentId) {
          const child = await this.appServer.request<{
            thread?: { turns?: Array<{ id: string; status: string }> };
          }>(
            'thread/read',
            { threadId: asyncRequest.agentId, includeTurns: true },
            5_000,
          );
          const activeTurn = child.thread?.turns?.find(
            (turn) => turn.status === 'inProgress',
          );
          await this.appServer.request(
            activeTurn ? 'turn/steer' : 'turn/start',
            {
              threadId: asyncRequest.agentId,
              ...(activeTurn ? { expectedTurnId: activeTurn.id } : {}),
              input: [{ type: 'text', text: prompt }],
            },
          );
          this.publishSubagents(sessionId, [
            this.tracker(sessionId).upsert(
              asyncRequest.agentId,
              { executionStatus: 'running' },
              new Date().toISOString(),
            ),
          ]);
          publishAnswer();
          return;
        }
        state.asyncAnswerPrompts.add(prompt);
        const activeRun = this.activeRuns.get(sessionId);
        if (activeRun && !activeRun.interruptRequested) {
          await Promise.race([
            activeRun.turnReadyPromise,
            activeRun.completionPromise,
          ]);
          if (
            this.activeRuns.get(sessionId) === activeRun &&
            activeRun.threadId &&
            activeRun.turnId &&
            !activeRun.interruptRequested
          ) {
            await this.appServer.request('turn/steer', {
              threadId: activeRun.threadId,
              expectedTurnId: activeRun.turnId,
              input: [{ type: 'text', text: prompt }],
            });
          } else {
            await this.submitPrompt(sessionId, prompt);
          }
        } else {
          await this.submitPrompt(sessionId, prompt);
        }
        publishAnswer();
      } catch (error) {
        state.asyncAnswerPrompts.delete(prompt);
        state.asyncUserInputRequests.set(requestId, asyncRequest);
        this.refreshPendingUserInput(sessionId);
        throw error;
      }
      return;
    }
    const run = this.storeForRequest(sessionId, requestId);
    const pending = run?.userInputRequests.get(requestId);
    if (!pending) return;
    run?.userInputRequests.delete(requestId);
    this.refreshPendingUserInput(sessionId);
    pending.resolve({ action, content });
  }

  async cleanupSession(sessionId: number): Promise<void> {
    this.turnChanges?.cancelSession(sessionId);
    this.invalidatedSessions.add(sessionId);
    this.sessionGenerations.set(
      sessionId,
      (this.sessionGenerations.get(sessionId) ?? 0) + 1,
    );
    await this.interrupt(sessionId);
    await this.backgroundTerminals.stopSession(sessionId);
    const delegated = this.delegatedRequests.get(sessionId);
    if (delegated) this.resolvePendingCodexRequests(delegated);
    this.delegatedRequests.delete(sessionId);
    this.activeRuns.delete(sessionId);
    this.runtimeStates.delete(sessionId);
    this.subagentTrackers.delete(sessionId);
    this.subagentRestores.delete(sessionId);
    if (this.backgroundRefs.delete(sessionId)) this.appServer.release();
  }

  reactivateSession(sessionId: number): void {
    this.invalidatedSessions.delete(sessionId);
  }

  private handleCodexEvent(
    sessionId: number,
    state: CodexRuntimeState,
    event: CodexTurnEvent,
    cwd: string,
  ): void {
    if (event.type === 'user.message') {
      const existing = state.liveItems.find(item => item.id === event.message.id);
      if (existing?.content === event.message.text) return;
      // Explicitly submitted answers remain tool receipts, including when an
      // answer starts a new turn whose live items no longer contain the call.
      if (state.asyncAnswerPrompts.has(event.message.text)) return;
      const timestamp = existing?.timestamp ?? new Date().toISOString();
      this.upsertLiveItem(sessionId, {
        id: event.message.id,
        kind: 'user',
        content: event.message.text,
        timestamp,
        receivedAt: timestamp,
      }, 'message_start', true);
      return;
    }
    if (event.type === 'thread.started') {
      // captureCodexSessionId persists the id to the DB; we don't want to
      // hold up event streaming for it, so fire-and-forget.
      void this.captureCodexSessionId(sessionId, state, event.thread_id);
      this.emitSessionMetadata(sessionId, state, cwd);
      return;
    }
    if (event.type === 'transcript.notice') {
      if (event.liveOnly) this.upsertLiveItem(sessionId, event.item, 'message_start', true);
      else this.publishTranscriptNotice(sessionId, event.item, true);
      return;
    }
    if (event.type === 'item.started' || event.type === 'item.updated') {
      this.handleItemEvent(
        sessionId,
        event.item,
        false,
      );
      return;
    }
    if (event.type === 'item.completed') {
      this.handleItemEvent(sessionId, event.item, true);
      return;
    }
    if (event.type === 'turn.completed') {
      // Context is published by thread/tokenUsage/updated while the turn runs.
      // Completion has no independent context/window data and must not reset it.
      this.emitRunState(sessionId);
      return;
    }
    if (event.type === 'turn.failed') {
      const message = event.error.message || 'Codex turn failed';
      state.lastError = message;
      this.emitEvent({ type: 'error', payload: { sessionId, message } });
      return;
    }
    if (event.type === 'error') {
      state.lastError = event.message;
      this.emitEvent({
        type: 'error',
        payload: { sessionId, message: event.message },
      });
    }
  }

  private publishTranscriptNotice(sessionId: number, item: ClaudeTranscriptItem, live: boolean): void {
    const state = this.ensureRuntimeState(sessionId);
    if (item.agentMessage && !item.agentMessage.senderId)
      item = linkCodexMessage(item, codexAgentPaths(this.tracker(sessionId).agents.values()));
    state.notices.remember(item);
    const eventType = item.kind === 'tool_use' ? 'tool_use' : 'message_start';
    if (live) this.upsertLiveItem(sessionId, item, eventType, true);
    else this.emitEvent({ type: eventType, payload: { sessionId, item, historyChanged: true } });
  }

  private handleItemEvent(
    sessionId: number,
    item: CodexThreadItem,
    terminal: boolean,
  ): void {
    const timestamp = new Date().toISOString();
    const incoming = item as unknown as ClaudeTranscriptItem & { type: string };
    if (incoming.type === 'collaboration_message' && incoming.agentMessage) {
      const message: ClaudeTranscriptItem = {
        id: incoming.id, kind: 'system', content: incoming.content,
        agentMessage: incoming.agentMessage, notice: incoming.notice,
        timestamp, receivedAt: timestamp,
      };
      if (terminal) this.publishTranscriptNotice(sessionId, message, true);
      else this.upsertLiveItem(sessionId, message, 'message_start', false);
      return;
    }
    const planItem = item as unknown as {
      id: string;
      type: string;
      text?: string;
    };
    if (planItem.type === 'plan' && planItem.text?.trim()) {
      this.upsertLiveItem(
        sessionId,
        {
          id: planItem.id,
          kind: 'assistant',
          contentType: 'plan',
          content: planItem.text,
          sourceMessageId: planItem.id,
          timestamp,
          receivedAt: timestamp,
        },
        'message_start',
        terminal,
      );
      return;
    }
    if (item.type === 'agent_message') {
      this.upsertLiveItem(
        sessionId,
        {
          id: item.id,
          kind: 'assistant',
          content: item.text,
          ...(item.assistantPhase ? { assistantPhase: item.assistantPhase } : {}),
          sourceMessageId: item.id,
          timestamp,
          receivedAt: timestamp,
        },
        'message_start',
        terminal,
      );
      return;
    }
    if (item.type === 'reasoning') {
      this.upsertLiveItem(
        sessionId,
        {
          id: item.id,
          kind: 'thinking',
          content: item.text,
          sourceMessageId: item.id,
          timestamp,
          receivedAt: timestamp,
        },
        'thinking_start',
        terminal,
      );
      return;
    }
    if (item.type === 'error') {
      this.pushItem(sessionId, {
        id: item.id,
        kind: 'error',
        content: item.message,
        timestamp,
      });
      return;
    }
    const toolItem = this.toToolUseItem(item, timestamp);
    if (toolItem) {
      this.upsertLiveItem(sessionId, toolItem, 'tool_use', terminal);
      const result = terminal ? this.toToolResultItem(item, timestamp) : null;
      if (result) this.pushItem(sessionId, result, 'tool_result');
    }
  }

  private toToolUseItem(
    item: ThreadItem,
    timestamp: string,
  ): ClaudeTranscriptItem | null {
    const collab = record(item);
    if (collab.type === 'collab_agent_tool_call') {
      const name = collaborationTool(collab.tool) ?? 'agent';
      const providerToolInput = readableCollaborationInput({
        ...collab,
        description: collab.prompt,
        prompt: collab.prompt,
        subagent_type: 'agent',
        receiverThreadIds: collab.receiverThreadIds,
      });
      return {
        id: `${item.id}:tool_use`,
        kind: 'tool_use',
        toolUseId: item.id,
        toolName: name === 'spawn_agent' ? 'Agent' : name,
        providerToolName: name,
        ...canonicalizeAgentTool(name, providerToolInput),
        providerToolInput,
        sourceMessageId: item.id,
        timestamp,
        receivedAt: timestamp,
      };
    }
    if (item.type === 'command_execution') {
      const commandActions = commandActionsFrom(item);
      const providerToolInput = {
        command: item.command,
        ...(typeof record(item).cwd === 'string' ? { cwd: record(item).cwd } : {}),
        ...(commandActions ? { commandActions } : {}),
      };
      const canonicalTool = canonicalizeAgentTool('Bash', providerToolInput);
      return {
        id: `${item.id}:tool_use`,
        kind: 'tool_use',
        toolUseId: item.id,
        toolName: 'Bash',
        providerToolName: 'Bash',
        toolKind: canonicalTool.toolKind,
        toolDisplayName: canonicalTool.toolDisplayName,
        toolInput: canonicalTool.toolInput,
        providerToolInput,
        sourceMessageId: item.id,
        timestamp,
        receivedAt: timestamp,
      };
    }
    if (item.type === 'file_change') {
      const providerToolInput = { changes: item.changes };
      const canonicalTool = canonicalizeAgentTool(
        'FileChanges',
        providerToolInput,
      );
      return {
        id: `${item.id}:tool_use`,
        kind: 'tool_use',
        toolUseId: item.id,
        toolName: 'FileChanges',
        providerToolName: 'FileChanges',
        toolKind: canonicalTool.toolKind,
        toolDisplayName: canonicalTool.toolDisplayName,
        toolInput: canonicalTool.toolInput,
        providerToolInput,
        sourceMessageId: item.id,
        timestamp,
        receivedAt: timestamp,
      };
    }
    if (item.type === 'mcp_tool_call') {
      const providerToolInput = {
        server: item.server,
        arguments: item.arguments,
      };
      const canonicalTool = canonicalizeAgentTool(item.tool, providerToolInput);
      return {
        id: `${item.id}:tool_use`,
        kind: 'tool_use',
        toolUseId: item.id,
        toolName: item.tool,
        providerToolName: item.tool,
        toolKind: canonicalTool.toolKind,
        toolDisplayName: canonicalTool.toolDisplayName,
        toolInput: canonicalTool.toolInput,
        providerToolInput,
        sourceMessageId: item.id,
        timestamp,
        receivedAt: timestamp,
      };
    }
    if (item.type === 'web_search') {
      const providerToolInput = codexWebSearchInput(item);
      const canonicalTool = canonicalizeAgentTool(
        'WebSearch',
        providerToolInput,
      );
      return {
        id: `${item.id}:tool_use`,
        kind: 'tool_use',
        toolUseId: item.id,
        toolName: 'WebSearch',
        providerToolName: 'WebSearch',
        toolKind: canonicalTool.toolKind,
        toolDisplayName: canonicalTool.toolDisplayName,
        toolInput: canonicalTool.toolInput,
        providerToolInput,
        sourceMessageId: item.id,
        timestamp,
        receivedAt: timestamp,
      };
    }
    if (item.type === 'todo_list') {
      const providerToolInput = {
        todos: item.items.map((todo) => ({
          content: todo.text,
          status: todo.completed ? 'completed' : 'pending',
        })),
      };
      const canonicalTool = canonicalizeAgentTool(
        'TodoWrite',
        providerToolInput,
      );
      return {
        id: `${item.id}:tool_use`,
        kind: 'tool_use',
        toolUseId: item.id,
        toolName: 'TodoWrite',
        providerToolName: 'TodoWrite',
        toolKind: canonicalTool.toolKind,
        toolDisplayName: canonicalTool.toolDisplayName,
        toolInput: canonicalTool.toolInput,
        providerToolInput,
        sourceMessageId: item.id,
        timestamp,
        receivedAt: timestamp,
      };
    }
    return null;
  }

  private toToolResultItem(
    item: ThreadItem,
    timestamp: string,
  ): ClaudeTranscriptItem | null {
    const collab = record(item);
    if (collab.type === 'collab_agent_tool_call') {
      const ids = Array.isArray(collab.receiverThreadIds)
        ? collab.receiverThreadIds
        : [];
      return {
        id: `${item.id}:tool_result`,
        kind: 'tool_result',
        toolUseId: item.id,
        content: JSON.stringify({
          ...(collaborationTool(collab.tool) === 'spawn_agent'
            ? { agent_id: ids[0] }
            : {}),
          agentsStates: collab.agentsStates,
        }),
        isError: collab.status === 'failed',
        timestamp,
        authoredAt: timestamp,
      };
    }
    if (item.type === 'web_search') {
      // Codex reports completion without exposing search result content.
      return {
        id: `${item.id}:tool_result`,
        kind: 'tool_result',
        toolUseId: item.id,
        content: '',
        timestamp,
        authoredAt: timestamp,
      };
    }
    if (item.type === 'command_execution') {
      return {
        id: `${item.id}:tool_result`,
        kind: 'tool_result',
        toolUseId: item.id,
        content: item.aggregated_output,
        providerToolResult: {
          ...(typeof item.exit_code === 'number' ? { exitCode: item.exit_code } : {}),
          ...(typeof record(item).interrupted === 'boolean' ? { interrupted: record(item).interrupted } : {}),
        },
        isError: item.status === 'failed' || (item.exit_code ?? 0) !== 0,
        timestamp,
        authoredAt: timestamp,
      };
    }
    if (item.type === 'file_change') {
      return {
        id: `${item.id}:tool_result`,
        kind: 'tool_result',
        toolUseId: item.id,
        content: item.changes
          .map((change) => `${change.kind}: ${change.path}`)
          .join('\n'),
        isError: item.status !== 'completed',
        timestamp,
        authoredAt: timestamp,
      };
    }
    if (item.type === 'mcp_tool_call') {
      const imageView = item.server === 'codex' && item.tool === 'ViewImage';
      return {
        id: `${item.id}:tool_result`,
        kind: 'tool_result',
        toolUseId: item.id,
        content: item.error?.message ?? (imageView ? '' : JSON.stringify(item.result ?? {})),
        providerToolResult: item.result,
        isError: item.status === 'failed' || !!item.error || record(item.result).isError === true,
        timestamp,
        authoredAt: timestamp,
      };
    }
    return null;
  }

  private async captureCodexSessionId(
    sessionId: number,
    state: CodexRuntimeState,
    codexSessionId: string,
  ): Promise<void> {
    if (!codexSessionId || state.codexSessionId === codexSessionId) {
      return;
    }
    if (state.codexSessionId) state.notices.clear();
    state.codexSessionId = codexSessionId;
    // Emit the session-created event immediately so the frontend can render
    // the thread id without waiting on the DB round-trip.
    this.emitEvent({
      type: 'session_created',
      payload: { sessionId, claudeSessionId: codexSessionId },
    });
    await this.sessionsService.updateCodexSessionId(sessionId, codexSessionId);
  }

  private async generateAndSaveSessionTitle(
    sessionId: number,
    worktreePath: string,
    prompt: string,
  ): Promise<void> {
    try {
      this.logger.log(
        `Codex session title generation started session=${sessionId} worktreePath=${JSON.stringify(worktreePath)} promptLength=${prompt.length}`,
      );
      const title = await this.titleService.generate(
        worktreePath,
        prompt,
        'codex',
      );
      if (!title) {
        this.logger.warn(
          `Codex session title generation produced no title session=${sessionId}`,
        );
        return;
      }
      const updated = await this.sessionsService.renameFromGeneratedTitle(
        sessionId,
        title,
      );
      this.logger.log(
        `Codex session title generation saved session=${sessionId} title=${JSON.stringify(title)} persistedName=${JSON.stringify(updated?.name ?? null)}`,
      );
    } catch (error) {
      this.logger.warn(
        `Session title generation failed session=${sessionId}: ${String(error)}`,
      );
    }
  }

  private emitSessionMetadata(
    sessionId: number,
    state: CodexRuntimeState,
    cwd: string,
  ): void {
    const authStatus = state.authStatus;
    const metadata: CodexRuntimeSessionMetadata = {
      cwd,
      model: state.selectedModel ?? this.codexDefaultModel ?? 'unknown',
      permissionMode: state.selectedPermissionMode ?? 'default',
      codexVersion: authStatus?.version ?? 'unknown',
      authMethod: authStatus?.authMethod ?? 'unknown',
      tools: ['Bash', 'FileChanges', 'WebSearch', 'TodoWrite', 'MCP'],
      slashCommands: [],
      skills: [],
      agents: [],
      fastModeState: state.fastMode ? 'on' : 'off',
      mcpServers: [],
      plugins: [],
    };
    state.sessionMetadata = metadata;
    this.emitEvent({
      type: 'session_metadata',
      payload: { sessionId, metadata: metadata as never },
    });
    this.emitRunState(sessionId);
  }

  private finishRun(sessionId: number): void {
    if (this.unconfirmedStops.has(sessionId)) {
      this.finalizeInterruptedRun(sessionId);
      return;
    }
    const state = this.ensureRuntimeState(sessionId);
    this.queuedDispatches.clear(state);
    state.runPhase = state.lastError ? 'error' : 'idle';
    state.sessionState = 'idle';
    state.canInterrupt = false;
    state.liveItems = [];
    state.asyncAnswerPrompts.clear();
    state.pendingPermissionRequest = null;
    state.pendingUserInputRequest =
      state.asyncUserInputRequests.values().next().value ?? null;
    this.restoreDelegatedRequestsAfterTurn(sessionId, state);
    this.emitRunState(sessionId);
    this.emitEvent({ type: 'complete', payload: { sessionId } });
  }

  private finalizeInterruptedRun(sessionId: number): void {
    const state = this.ensureRuntimeState(sessionId);
    this.queuedDispatches.clear(state);
    if (!this.unconfirmedStops.has(sessionId)) {
      const run = this.activeRuns.get(sessionId);
      if (run?.turnId && state.liveItems.length)
        this.publishTranscriptNotice(sessionId, codexInterruption(run.turnId, new Date().toISOString(),
          run.interruptRequested ? 'interrupted' : undefined), true);
      state.runPhase = 'idle';
      state.sessionState = 'idle';
      state.canInterrupt = false;
      state.lastError = null;
      state.queuePaused = state.pendingPrompts.length > 0;
    }
    state.liveItems = [];
    state.asyncAnswerPrompts.clear();
    state.pendingPermissionRequest = null;
    state.pendingUserInputRequest =
      state.asyncUserInputRequests.values().next().value ?? null;
    this.restoreDelegatedRequestsAfterTurn(sessionId, state);
    this.emitRunState(sessionId);
    if (!this.unconfirmedStops.has(sessionId))
      this.emitEvent({ type: 'complete', payload: { sessionId } });
  }

  private resolvePendingCodexRequests(
    run: Pick<CodexActiveRunState, 'permissionRequests' | 'userInputRequests'>,
  ): void {
    for (const [, pending] of run.permissionRequests) {
      pending.resolve({ approved: false, message: 'Interrupted' });
    }
    run.permissionRequests.clear();
    for (const [, pending] of run.userInputRequests) {
      pending.resolve({ action: 'cancel' });
    }
    run.userInputRequests.clear();
  }

  private restoreDelegatedRequestsAfterTurn(
    sessionId: number,
    state: CodexRuntimeState,
  ): void {
    const delegated = this.delegatedRequests.get(sessionId);
    state.pendingPermissionRequest =
      delegated?.permissionRequests.values().next().value?.request ?? null;
    state.pendingUserInputRequest =
      delegated?.userInputRequests.values().next().value?.request ??
      state.pendingUserInputRequest;
    if (
      state.pendingPermissionRequest ||
      (state.pendingUserInputRequest &&
        state.pendingUserInputRequest.isBlocking !== false)
    ) {
      state.runPhase = 'waiting';
      state.sessionState = 'requires_action';
    }
  }

  private ensureRuntimeState(
    sessionId: number,
    codexSessionId?: string | null,
    persistedPlanMode?: boolean,
    agentSelection?: SessionAgentSelection | null,
  ): CodexRuntimeState {
    const selection = agentSelection?.provider === 'codex' ? agentSelection : undefined;
    const existing = this.runtimeStates.get(sessionId);
    if (existing) {
      if (codexSessionId && codexSessionId !== '-1') {
        if (
          existing.codexSessionId &&
          existing.codexSessionId !== codexSessionId
        ) {
          this.subagentTrackers.delete(sessionId);
          existing.notices.clear();
          this.subagentRestores.delete(sessionId);
          if (this.backgroundRefs.delete(sessionId)) this.appServer.release();
        }
        existing.codexSessionId = codexSessionId;
      }
      if (persistedPlanMode !== undefined) {
        existing.planMode = persistedPlanMode;
      }
      if (selection && !existing.persistedSelectionLoaded)
        Object.assign(existing, this.startupModelSettings(selection));
      return existing;
    }
    const availableModels = [...this.codexModels];
    const state: CodexRuntimeState = {
      codexSessionId:
        codexSessionId && codexSessionId !== '-1' ? codexSessionId : null,
      cachedWorktreePath: null,
      runPhase: 'idle',
      sessionState: 'idle',
      canInterrupt: false,
      pendingPrompts: [],
      queuePaused: false,
      liveItems: [],
      notices: new TranscriptNoticeTail(undefined, hasReadableCodexAgentMessage),
      pendingPermissionRequest: null,
      pendingUserInputRequest: null,
      asyncUserInputRequests: new Map(),
      asyncAnswerPrompts: new Set(),
      lastError: null,
      ...this.startupModelSettings(selection),
      selectedPermissionMode: 'auto',
      planMode: persistedPlanMode ?? false,
      availableModels,
      contextUsage: null,
      sessionMetadata: null,
      authStatus: null,
      planUsage: this.codexPlanUsage,
    };
    this.runtimeStates.set(sessionId, state);
    this.tracker(sessionId);
    return state;
  }

  private startupModelSettings(selection?: SessionAgentSelection) {
    const availableModels = this.codexModels;
    const defaults = this.settingsService.getAgentProviderDefaults('codex');
    const startup = resolveAgentStartupSelection(
      defaults,
      availableModels,
      this.codexDefaultModel,
      selection,
    );
    const fast = selection?.fastMode ?? defaults.fastMode;

    return {
      ...startup,
      persistedSelectionLoaded: selection !== undefined,
      modelExplicitlySelected: Boolean(selection?.model === undefined ? defaults.model : selection.model),
      pendingFastModeDefault:
        availableModels.length === 0 && fast === true,
      fastMode:
        fast === true &&
        availableModels.find((model) => model.id === startup.selectedModel)
          ?.supportsFastMode === true,
    };
  }

  private applyUnconfirmedStopState(
    sessionId: number,
    state: CodexRuntimeState,
  ): void {
    if (!this.unconfirmedStops.has(sessionId)) return;
    state.runPhase = 'waiting';
    state.sessionState = 'requires_action';
    state.canInterrupt = true;
    state.queuePaused = true;
    if (!state.lastError?.startsWith(CODEX_STOP_UNCONFIRMED_MESSAGE))
      state.lastError = CODEX_STOP_UNCONFIRMED_MESSAGE;
  }

  private emitRunState(sessionId: number): void {
    const state = this.ensureRuntimeState(sessionId);
    this.applyUnconfirmedStopState(sessionId, state);
    this.hooksService.updateRuntimeActivity(
      sessionId,
      this.toSidebarActivity(state, sessionId),
      { authoritative: true, provider: 'codex' },
    );
    this.emitEvent({
      type: 'run_state',
      payload: {
        sessionId,
        runPhase: state.runPhase,
        sessionState: state.sessionState,
        canInterrupt:
          state.canInterrupt ||
          this.subagentBackgroundWork(sessionId).length > 0,
        lastError: state.lastError,
        selectedModel: state.selectedModel,
        reasoningEffort: state.reasoningEffort,
        fastMode: state.fastMode,
        permissionMode: state.selectedPermissionMode,
        planMode: state.planMode,
        availableModels: state.availableModels,
        contextUsage: state.contextUsage,
        planUsage: state.planUsage,
        pendingPermissionRequest: state.pendingPermissionRequest,
        pendingUserInputRequest: state.pendingUserInputRequest,
        pendingPrompts: state.pendingPrompts,
        dispatchingPrompts: this.queuedDispatches.current(state),
        queuePaused: state.queuePaused,
        backgroundWork: this.backgroundWork(sessionId),
      },
    });
  }

  private toSidebarActivity(
    state: CodexRuntimeState,
    sessionId?: number,
  ): ClaudeSessionActivity {
    if (sessionId !== undefined && this.unconfirmedStops.has(sessionId)) {
      return {
        activityStatus: 'waiting',
        actionKind: null,
        actionLabel: 'Retry stopping Codex',
        backgroundActive: this.backgroundWork(sessionId).length > 0,
      };
    }
    if (state.pendingPermissionRequest) {
      return {
        activityStatus: 'waiting',
        actionKind: 'permission',
        actionLabel: 'Permission needed',
        backgroundActive: false,
      };
    }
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
      backgroundActive:
        sessionId !== undefined &&
        this.backgroundWork(sessionId).length > 0,
    };
  }

  private emitEvent(event: CodexRuntimeEvent): void {
    this.emit('event', event);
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
    const previous = state.liveItems[position];
    if (previous) {
      item = { ...item, timestamp: previous.timestamp };
      state.liveItems = state.liveItems.with(position, item);
    } else state.liveItems = [...state.liveItems, item];
    this.emitEvent({
      type: eventType,
      payload: { sessionId, item },
    });
  }

  private upsertLiveItem(
    sessionId: number,
    item: ClaudeTranscriptItem,
    eventType: 'message_start' | 'thinking_start' | 'tool_use',
    terminal: boolean,
  ): void {
    const state = this.ensureRuntimeState(sessionId);
    const position = state.liveItems.findIndex(live => live.id === item.id);
    const existing = state.liveItems[position];
    if (!existing) {
      this.pushItem(sessionId, item, eventType);
      return;
    }
    if (existing.agentMessage && item.agentMessage) {
      if (hasReadableCodexAgentMessage(existing, item)) return;
      const before = existing.agentMessage, after = item.agentMessage;
      if (existing.content === item.content && before.sender === after.sender &&
          before.senderId === after.senderId && before.recipient === after.recipient &&
          before.messageType === after.messageType && before.resultStatus === after.resultStatus) return;
    }
    item = { ...existing, ...item, timestamp: existing.timestamp, receivedAt: existing.receivedAt,
      ...(!item.content && existing.content ? { content: existing.content } : {}) };
    state.liveItems = state.liveItems.with(position, item);
    if (item.agentMessage || item.notice) {
      // Routing and payload may arrive together only on the completed item.
      this.emitEvent({ type: 'message_start', payload: { sessionId, item } });
      return;
    }
    if (
      eventType === 'tool_use' &&
      (item.toolKind === 'web_search' || item.toolKind === 'file_changes' ||
        collaborationTool(item.providerToolName))
    ) {
      // Search queries/actions can arrive only with the completed item.
      this.emitEvent({ type: 'tool_use', payload: { sessionId, item } });
    }
    if (
      (eventType === 'message_start' || eventType === 'thinking_start') &&
      item.content
    ) {
      const previousContent = existing.content ?? '';
      const delta = item.content.startsWith(previousContent)
        ? item.content.slice(previousContent.length)
        : item.content;
      if (delta) {
        this.emitEvent({
          type:
            eventType === 'message_start' ? 'message_delta' : 'thinking_delta',
          payload: { sessionId, itemId: item.id, delta },
        });
      }
    }
    if (terminal && eventType !== 'tool_use') {
      this.emitEvent({
        type:
          eventType === 'message_start'
            ? 'message_complete'
            : 'thinking_complete',
        payload: { sessionId, itemId: item.id },
      });
    }
  }

  private async refreshAuthStatusFast(
    state: CodexRuntimeState,
    sessionId?: number,
  ): Promise<void> {
    state.authStatus = await this.authService.getFastStatus();
    const planUsage = state.authStatus.authMethod === 'oauth'
      ? this.codexPlanUsage : null;
    const changed = state.planUsage !== planUsage;
    state.planUsage = planUsage;
    if (changed && sessionId !== undefined) {
      this.emitEvent({ type: 'plan_usage', payload: { sessionId, planUsage } });
    }
  }

  private refreshCodexPlanUsage(): Promise<void> {
    if (this.planUsageRefreshInFlight) {
      return this.planUsageRefreshInFlight;
    }
    const now = Date.now();
    if (
      this.modelCatalogDestroyed ||
      now < this.nextPlanUsageReadAt ||
      now - this.lastPlanUsageObservedAt < CODEX_PLAN_USAGE_TTL_MS
    ) {
      return Promise.resolve();
    }

    const revision = this.planUsageRevision;
    this.nextPlanUsageReadAt = now + CODEX_PLAN_USAGE_TTL_MS;
    this.planUsageRefreshInFlight = (async () => {
      try {
        const response = await this.appServer.request<CodexRateLimitsResponse>(
          'account/rateLimits/read',
          { excludeResetCreditDetails: true },
          8_000,
        );
        // The account or the quota snapshot can change before the read returns.
        if (revision !== this.planUsageRevision) return;
        this.planUsageReadFailures = 0;
        const snapshot = this.planUsageSnapshot(response);
        if (snapshot) this.observePlanUsage(snapshot, response.ordinaryUsageAllowed);
      } catch (error) {
        if (revision !== this.planUsageRevision) return;
        this.planUsageReadFailures = Math.min(this.planUsageReadFailures + 1, 5);
        this.nextPlanUsageReadAt = Date.now() + Math.min(
          CODEX_PLAN_USAGE_MAX_BACKOFF_MS,
          CODEX_PLAN_USAGE_TTL_MS * 2 ** (this.planUsageReadFailures - 1),
        );
        this.logger.debug(`Codex plan usage unavailable: ${String(error)}`);
      } finally {
        this.planUsageRefreshInFlight = null;
      }
    })();
    return this.planUsageRefreshInFlight;
  }

  private planUsageSnapshot(
    response: CodexRateLimitsResponse,
  ): CodexRateLimitSnapshot | null {
    const snapshot = response?.rateLimitsByLimitId?.['codex'] ?? response?.rateLimits;
    return snapshot && typeof snapshot === 'object' &&
      (snapshot.limitId == null || snapshot.limitId === 'codex') ? snapshot : null;
  }

  private observePlanUsage(
    snapshot: CodexRateLimitSnapshot,
    ordinaryUsageAllowed: unknown,
    partial = false,
  ): void {
    if (partial && ![snapshot.primary, snapshot.secondary].some(
      window => typeof window?.usedPercent === 'number' && Number.isFinite(window.usedPercent),
    )) return;
    // Codex sends sparse rolling updates with null for unavailable metadata.
    const previous = this.codexPlanSnapshot;
    const merged = partial && previous ? {
      ...snapshot,
      primary: snapshot.primary ?? previous.primary,
      secondary: snapshot.secondary ?? previous.secondary,
      credits: snapshot.credits ?? previous.credits,
      planType: snapshot.planType ?? previous.planType,
    } : snapshot;
    const usage = this.toCodexPlanUsage({ rateLimits: merged, ordinaryUsageAllowed });
    if (!usage) return;
    this.planUsageRevision++;
    this.lastPlanUsageObservedAt = Date.now();
    this.codexPlanSnapshot = merged;
    this.publishPlanUsage(usage);
  }

  private toCodexPlanUsage(
    response: CodexRateLimitsResponse,
  ): AgentPlanUsage | null {
    const snapshot = this.planUsageSnapshot(response);
    if (!snapshot) return null;

    const windows = [snapshot.primary, snapshot.secondary]
      .map((window, index) => this.toCodexPlanUsageWindow(window, index))
      .filter(
        (window): window is NonNullable<typeof window> => window !== null,
      );
    if (!windows.length) return null;

    const lowestRemaining = Math.min(
      ...windows.map((window) => window.remainingPercentage),
    );
    const ordinaryUsageAllowed =
      typeof response.ordinaryUsageAllowed === 'boolean'
        ? response.ordinaryUsageAllowed
        : null;
    const credits = snapshot.credits;
    const hasCredits =
      credits?.hasCredits === true || credits?.unlimited === true;

    return {
      provider: 'codex',
      planName:
        typeof snapshot.planType === 'string'
          ? this.formatCodexPlanName(snapshot.planType)
          : null,
      status:
        ordinaryUsageAllowed === false || lowestRemaining <= 0
          ? 'exhausted'
          : lowestRemaining <= 20
            ? 'warning'
            : 'available',
      windows,
      credits: hasCredits
        ? {
            balance:
              typeof credits?.balance === 'string' ? credits.balance : null,
            unlimited: credits?.unlimited === true,
          }
        : null,
      updatedAt: new Date(Date.now()).toISOString(),
    };
  }

  private toCodexPlanUsageWindow(
    window: CodexRateLimitWindow | null | undefined,
    index: number,
  ): AgentPlanUsage['windows'][number] | null {
    if (!window || typeof window.usedPercent !== 'number' ||
        !Number.isFinite(window.usedPercent)) return null;
    const durationMinutes =
      typeof window.windowDurationMins === 'number'
        ? window.windowDurationMins
        : null;
    let label = index === 0 ? 'Short-term limit' : 'Long-term limit';
    if (durationMinutes !== null) {
      if (durationMinutes === 300) label = '5-hour limit';
      else if (durationMinutes === 10_080) label = 'Weekly limit';
      else if (durationMinutes % 1_440 === 0)
        label = `${durationMinutes / 1_440}-day limit`;
      else if (durationMinutes % 60 === 0)
        label = `${durationMinutes / 60}-hour limit`;
    }
    return {
      id: index === 0 ? 'primary' : 'secondary',
      label,
      remainingPercentage: Math.max(
        0,
        Math.min(100, Math.round(100 - window.usedPercent)),
      ),
      resetsAt: typeof window.resetsAt === 'number' ? window.resetsAt : null,
    };
  }

  private formatCodexPlanName(planType: string): string {
    const labels: Record<string, string> = {
      pro: 'Pro',
      prolite: 'Pro',
      plus: 'Plus',
      go: 'Go',
      free: 'Free',
      team: 'Team',
      business: 'Business',
      enterprise: 'Enterprise',
      edu: 'Edu',
    };
    return (
      labels[planType] ??
      planType
        .split('_')
        .filter(Boolean)
        .map((part) => part[0]?.toUpperCase() + part.slice(1))
        .join(' ')
    );
  }

  private publishPlanUsage(usage: AgentPlanUsage | null): void {
    this.codexPlanUsage = usage;
    for (const [sessionId, state] of this.runtimeStates) {
      if (state.authStatus?.authMethod !== 'oauth') continue;
      if (state.planUsage === usage) continue;
      state.planUsage = usage;
      this.emitEvent({
        type: 'plan_usage',
        payload: { sessionId, planUsage: state.planUsage },
      });
    }
  }

  private forceRefreshModelCatalog(): Promise<void> {
    if (this.forcedModelRefresh) return this.forcedModelRefresh;
    // Probe the current installation immediately, even if the old server is
    // slow. Revision checks prevent that older response undoing this reload.
    this.forcedModelRefresh = this.refreshModelCatalogIfStale(true).finally(
      () => {
        this.forcedModelRefresh = null;
      },
    );
    return this.forcedModelRefresh;
  }

  private refreshModelCatalogIfStale(
    force = false,
    foreground = false,
  ): Promise<void> {
    if (this.modelCatalogDestroyed) return Promise.resolve();
    const now = Date.now();
    if (!force && this.forcedModelRefresh) return this.forcedModelRefresh;
    if (
      !force &&
      !this.modelRefreshError &&
      this.lastModelRefreshAt > 0 &&
      now - this.lastModelRefreshAt < CODEX_MODEL_REFRESH_TTL_MS
    ) {
      return Promise.resolve();
    }
    if (!force && this.modelRefreshInFlight) {
      return this.modelRefreshInFlight;
    }
    if (!force && !foreground && this.modelCatalogRetry.waiting) {
      return Promise.resolve();
    }
    // Avoid repeatedly holding up catalog requests when Codex is unavailable,
    // while retrying much sooner than the normal successful-refresh TTL.
    if (
      !force &&
      this.lastModelRefreshAttemptAt > 0 &&
      now - this.lastModelRefreshAttemptAt < CODEX_MODEL_REFRESH_RETRY_MS
    ) {
      return Promise.resolve();
    }

    this.modelCatalogRetry.attemptStarted();
    this.lastModelRefreshAttemptAt = now;
    const revision = ++this.modelRefreshRevision;
    if (force) this.modelRefreshInFlight = null;
    const request = this.refreshModelCatalog(force, revision)
      .then(async (refreshed) => {
        if (revision !== this.modelRefreshRevision) return;
        if (refreshed) {
          this.lastModelRefreshAt = Date.now();
          this.modelRefreshError = null;
          if (force) await this.appServer.restartIfBinaryChanged();
        } else {
          this.modelRefreshError =
            'Codex did not report any models. Check that its CLI is installed and signed in.';
        }
      })
      .catch((error) => {
        if (revision !== this.modelRefreshRevision) return;
        this.modelRefreshError =
          'Could not refresh Codex models. Check that its CLI is installed and signed in.';
        this.logger.debug(
          `Codex model catalog refresh failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      })
      .finally(() => {
        if (this.modelRefreshInFlight === request)
          this.modelRefreshInFlight = null;
        if (revision === this.modelRefreshRevision) {
          this.modelCatalogRetry.settled(this.modelRefreshError === null);
        }
      });
    if (!force) this.modelRefreshInFlight = request;
    return request;
  }

  private async refreshModelCatalog(
    force = false,
    revision = this.modelRefreshRevision,
  ): Promise<boolean> {
    // A separate probe sees the newly installed CLI even while the shared
    // app-server is busy streaming turns from the previous version.
    const probe = force ? new CodexAppServerClient() : this.appServer;
    let models: CodexAppServerModel[];
    try {
      models = await this.fetchCodexAppServerModels(probe);
    } finally {
      if (force) probe.onModuleDestroy();
    }
    if (revision !== this.modelRefreshRevision || !models.length) {
      return false;
    }
    const previousDefault = this.codexDefaultModel;
    this.codexModels = models.map((model) => this.toModelOption(model));
    this.codexDefaultModel = this.resolveCodexDefaultModel(
      models,
      previousDefault,
    );

    // A model pinned in settings wins over Codex's own default, so sessions
    // running on it must not be re-pointed when the remote default moves.
    const configuredModel =
      this.settingsService.getAgentProviderDefaults('codex').model;

    for (const [sessionId, state] of this.runtimeStates.entries()) {
      state.availableModels = [...this.codexModels];
      if (
        !configuredModel &&
        !state.modelExplicitlySelected &&
        (!state.selectedModel || state.selectedModel === previousDefault)
      ) {
        state.selectedModel = this.codexDefaultModel;
      } else if (
        state.selectedModel &&
        !state.availableModels.some((model) => model.id === state.selectedModel)
      ) {
        state.availableModels = [
          ...state.availableModels,
          {
            id: state.selectedModel,
            displayName: state.selectedModel,
            description:
              'Selected earlier; Codex is not offering this model right now.',
            supportsEffort: true,
          },
        ];
      }
      if (state.pendingFastModeDefault) {
        const selected = this.codexModels.find(
          (model) =>
            model.id === (state.selectedModel ?? this.codexDefaultModel),
        );
        if (selected) {
          state.fastMode = selected.supportsFastMode === true;
          state.pendingFastModeDefault = false;
        }
      }
      this.emitRunState(sessionId);
    }
    return true;
  }

  private async fetchCodexAppServerModels(
    server = this.appServer,
  ): Promise<CodexAppServerModel[]> {
    const result = await server.request<unknown>(
      'model/list',
      { limit: 100, includeHidden: false },
      CODEX_MODEL_LIST_TIMEOUT_MS,
    );
    return this.extractModelList(result);
  }

  private extractModelList(result: unknown): CodexAppServerModel[] {
    const payload =
      result && typeof result === 'object'
        ? (result as CodexModelListResult)
        : null;
    if (!Array.isArray(payload?.data)) {
      return [];
    }
    return payload.data.filter((model): model is CodexAppServerModel =>
      Boolean(this.modelId(model as CodexAppServerModel)),
    );
  }

  private toModelOption(model: CodexAppServerModel): ClaudeModelOption {
    const id = this.modelId(model);
    const displayName =
      typeof model.displayName === 'string' && model.displayName.trim()
        ? model.displayName.trim()
        : id;
    const description =
      typeof model.description === 'string' && model.description.trim()
        ? model.description.trim()
        : 'Codex model.';
    const reasoningEfforts = Array.isArray(model.supportedReasoningEfforts)
      ? [
          ...new Set(
            model.supportedReasoningEfforts
              .map((effort): string => {
                if (typeof effort === 'string') return effort.trim();
                if (!effort || typeof effort !== 'object') return '';
                const value = (effort as CodexReasoningEffortDescriptor)
                  .reasoningEffort;
                return typeof value === 'string' ? value.trim() : '';
              })
              .filter((effort) => effort.length > 0),
          ),
        ]
      : [];
    const supportsEffort = reasoningEfforts.length > 0;
    const supportsFastMode =
      (Array.isArray(model.additionalSpeedTiers) &&
        model.additionalSpeedTiers.length > 0) ||
      (Array.isArray(model.serviceTiers) && model.serviceTiers.length > 0);
    return {
      id,
      displayName,
      description,
      supportsEffort,
      ...(supportsEffort ? { reasoningEfforts } : {}),
      ...(supportsFastMode ? { supportsFastMode: true } : {}),
      ...(model.isDefault === true ? { isProviderDefault: true } : {}),
    };
  }

  private resolveCodexDefaultModel(
    models: CodexAppServerModel[],
    previousDefault: string | null,
  ): string | null {
    const remoteDefault = this.codexModels.find((model) =>
      models.some(
        (source) =>
          source.isDefault === true && this.modelId(source) === model.id,
      ),
    )?.id;
    if (remoteDefault) {
      return remoteDefault;
    }
    if (this.codexModels.some((model) => model.id === previousDefault)) {
      return previousDefault;
    }
    return this.codexModels[0]?.id ?? null;
  }

  private modelId(model: CodexAppServerModel): string {
    const id =
      typeof model.id === 'string' && model.id.trim()
        ? model.id.trim()
        : typeof model.model === 'string' && model.model.trim()
          ? model.model.trim()
          : '';
    return id;
  }

  private toRuntimeStatePayload(
    sessionId: number,
    state: CodexRuntimeState,
  ): CodexRuntimeStatePayload {
    this.applyUnconfirmedStopState(sessionId, state);
    return {
      sessionId,
      claudeSessionId: state.codexSessionId,
      runPhase: state.runPhase,
      sessionState: state.sessionState,
      canInterrupt:
        state.canInterrupt || this.subagentBackgroundWork(sessionId).length > 0,
      pendingPermissionRequest: state.pendingPermissionRequest,
      pendingUserInputRequest: state.pendingUserInputRequest,
      pendingPrompts: state.pendingPrompts,
      queuePaused: state.queuePaused,
      liveItems: state.liveItems,
      dispatchingPrompts: this.queuedDispatches.current(state),
      lastError: state.lastError,
      selectedModel: state.selectedModel,
      reasoningEffort: state.reasoningEffort,
      fastMode: state.fastMode,
      permissionMode: state.selectedPermissionMode,
      planMode: state.planMode,
      availableModels: state.availableModels,
      contextUsage: state.contextUsage,
      sessionMetadata: state.sessionMetadata,
      runtimeStatus: null,
      authStatus: state.authStatus,
      rateLimit: null,
      planUsage: state.planUsage,
      notifications: state.activityNotifications ?? [],
      hooks: [],
      recentHookEvents: [],
      tasks: [],
      taskLifecycle: [],
      subagents: [
        ...[...(this.subagentTrackers.get(sessionId)?.agents.values() ?? [])].map(agent => ({ ...agent, taskTitle: codexAgentTaskTitle(agent), canStop: isAgentActive(agent) })),
      ],
      backgroundWork: this.backgroundWork(sessionId),
      latestToolProgress: null,
      latestToolSummary: null,
      latestApiRetry: state.latestApiRetry ?? null,
      latestPluginInstall: null,
      latestMemoryRecall: null,
      latestFilesPersisted: null,
      latestElicitationCompletion: null,
      latestPromptSuggestion: null,
      latestCompactBoundary: null,
      latestMirrorError: null,
      warmState:
        this.activeRuns.has(sessionId) || this.lastPrewarmAt.has(sessionId)
          ? 'warm'
          : 'cold',
      lastWarmedAt: this.lastPrewarmAt.has(sessionId)
        ? new Date(this.lastPrewarmAt.get(sessionId)!).toISOString()
        : null,
      lastPromptTiming: null,
    };
  }

  /**
   * Drives a single turn against the long-lived `codex app-server`.
   *
   * Yields events shaped like the legacy `@openai/codex-sdk` ThreadEvent
   * stream so the existing handleCodexEvent() / handleItemEvent() logic and
   * its tests keep working unchanged. The mapping:
   *
   *   thread/started               → thread.started
   *   turn/started                 → turn.started
   *   turn/completed               → turn.completed (usage assembled from
   *                                  the most recent thread/tokenUsageUpdated)
   *   item/started + completed     → item.started + item.completed, with
   *                                  the v2 ThreadItem normalized to the v1
   *                                  snake_case shape
   *   item/agentMessage/delta      → item.updated (accumulated text so the
   *                                  diffing in upsertLiveItem keeps working)
   *
   * Lifecycle: addRef() so the server stays alive while at least one turn
   * is running, release() in finally.
   */
  private async *runTurnOnAppServer(
    sessionId: number,
    state: CodexRuntimeState,
    worktreePath: string,
    input: CodexTurnInput[],
    signal: AbortSignal,
    changeCapture?: TurnChangeCapture,
    beforeDispatch?: () => void,
    accepted?: () => void,
    confirmFinal?: AgentPromptOptions['onTurnFinal'],
    rejected?: AgentPromptOptions['onDispatchRejected'],
  ): AsyncGenerator<CodexTurnEvent> {
    this.appServer.addRef();
    const queue: CodexTurnEvent[] = [];
    let waker: (() => void) | null = null;
    const wake = (): void => {
      if (waker) {
        const fn = waker;
        waker = null;
        fn();
      }
    };
    const push = (event: CodexTurnEvent): void => {
      queue.push(event);
      wake();
    };
    // Accumulated agent_message / reasoning text per item id so we can emit
    // SDK-style `item.updated` deltas from the app-server's delta notifications.
    const messageText = new Map<string, string>();
    const messagePhases = new Map<string, NonNullable<CodexThreadItem['assistantPhase']>>();
    const reasoningText = new Map<string, string>();
    const planText = new Map<string, string>();
    const completedItems = new Set<string>();
    const collaborationItems = new Set<string>();
    let contextModel =
      state.selectedModel ?? this.codexDefaultModel ?? 'unknown';
    let lastUsage: Usage = {
      input_tokens: 0,
      cached_input_tokens: 0,
      output_tokens: 0,
      reasoning_output_tokens: 0,
    };
    let threadIdFilter: string | null =
      state.codexSessionId && state.codexSessionId !== '-1'
        ? state.codexSessionId
        : null;
    let endStream = false;
    let turnIdFilter: string | null = null;
    // Older servers omit native identities. Keep those on the history path.
    let receiptPrompt: string | undefined;
    let receiptFinal: string | undefined;
    let confirmedCompletion = false;
    let turnStartSent = false;
    let turnStartAcknowledged = false;
    const pendingNotifications: CodexAppServerNotification[] = [];
    let resolveTurnOwnership!: () => void;
    const turnOwnership = new Promise<void>((resolve) => {
      resolveTurnOwnership = resolve;
    });
    const resolvedUserInputRequests = new Set<string>();

    const matchesThread = (params: any): boolean => {
      // Drop notifications until we positively know our thread id (set from
      // the thread/start or thread/resume response). With multiple sessions
      // sharing one app-server we otherwise risk cross-pollinating events
      // between concurrent thread starts.
      if (!threadIdFilter) return false;
      const id = params?.threadId ?? params?.thread?.id ?? null;
      if (!id) return false;
      return id === threadIdFilter;
    };
    const matchesTurn = (params: any): boolean => {
      const id = params?.turnId ?? params?.turn?.id;
      // Older servers omit turn IDs. An explicit ID must match the start
      // response; turn/started alone cannot establish ownership.
      return id == null || id === turnIdFilter;
    };

    const handle = (notification: CodexAppServerNotification): void => {
      // Production keeps a lifetime listener, including between parent turns.
      if (!this.unsubscribePlanUsageNotifications)
        this.handleSubagentNotification(notification);
      const params = notification.params as any;
      if (signal.aborted || endStream) return;
      if (notification.method === 'rawResponseItem/completed' && !isCodexAgentMessage(record(params?.item))) return;
      const turnScoped =
        notification.method.startsWith('turn/') ||
        notification.method.startsWith('item/') ||
        notification.method === 'rawResponseItem/completed' ||
        notification.method === 'thread/tokenUsage/updated' ||
        notification.method === 'serverRequest/resolved' ||
        notification.method === 'model/rerouted' ||
        (notification.method === 'error' &&
          (params?.threadId != null || params?.turnId != null));
      if (turnScoped) {
        if (!matchesThread(params) || !turnStartSent) return;
        // Notifications can precede the turn/start response, including the
        // entire new turn. Replay them only after its authoritative ID arrives.
        if (!turnStartAcknowledged) {
          pendingNotifications.push(notification);
          return;
        }
        if (!matchesTurn(params)) return;
        if (
          confirmFinal &&
          (notification.method === 'item/started' ||
            notification.method === 'item/completed')
        ) {
          const receipt = record(notification.params);
          const prompt = codexUserMessage(receipt.item);
          if (prompt && prompt.id !== receiptPrompt) {
            receiptPrompt =
              turnIdFilter && receipt.turnId === turnIdFilter
                ? prompt.id
                : undefined;
            receiptFinal = undefined;
          }
        }
      }
      switch (notification.method) {
        case 'serverRequest/resolved': {
          if (!matchesThread(params)) return;
          const requestId = String(params?.requestId);
          resolvedUserInputRequests.add(requestId);
          const run = this.activeRuns.get(sessionId);
          const pending = run?.userInputRequests.get(requestId);
          if (pending) {
            run?.userInputRequests.delete(requestId);
            pending.resolve({ action: 'cancel' });
            this.refreshPendingUserInput(sessionId);
          }
          return;
        }
        case 'thread/started':
          // We push our own `thread.started` synchronously after the
          // thread/start or thread/resume response so handleCodexEvent
          // (and emitSessionMetadata) runs exactly once. Drop the protocol
          // notification to avoid a duplicate emit.
          return;
        case 'turn/started': {
          if (!matchesThread(params)) return;
          push({ type: 'turn.started' });
          return;
        }
        case 'model/rerouted': {
          if (!turnIdFilter) return;
          const item = codexModelReroute(turnIdFilter, new Date().toISOString(), record(params));
          if (item) push({ type: 'transcript.notice', item });
          return;
        }
        case 'turn/plan/updated': {
          if (!turnIdFilter) return;
          const item = codexPlanUpdate(turnIdFilter, new Date().toISOString(), record(params));
          // Saved update_plan calls already expose their checklists in the history timeline.
          if (item) push({ type: 'transcript.notice', item, liveOnly: true });
          return;
        }
        case 'thread/tokenUsage/updated': {
          if (
            !matchesThread(params) ||
            signal.aborted ||
            endStream ||
            this.invalidatedSessions.has(sessionId) ||
            this.runtimeStates.get(sessionId) !== state
          )
            return;
          const last = params?.tokenUsage?.last;
          if (last) {
            lastUsage = {
              input_tokens: Number(last.inputTokens ?? 0),
              cached_input_tokens: Number(last.cachedInputTokens ?? 0),
              output_tokens: Number(last.outputTokens ?? 0),
              reasoning_output_tokens: Number(last.reasoningOutputTokens ?? 0),
            };
            state.contextUsage = this.toContextUsage(
              contextModel,
              lastUsage,
              params.tokenUsage.modelContextWindow,
              last.totalTokens,
            );
            this.emitRunState(sessionId);
          }
          return;
        }
        case 'turn/completed': {
          if (!matchesThread(params)) return;
          // The app-server doesn't have a separate turn/failed method —
          // failure is communicated via turn.status on this notification.
          const turnStatus = params?.turn?.status as
            | 'completed'
            | 'interrupted'
            | 'failed'
            | 'inProgress'
            | undefined;
          if (turnStatus === 'failed') {
            push({
              type: 'turn.failed',
              error: {
                message: params?.turn?.error?.message ?? 'Codex turn failed',
              },
            });
          } else if (turnStatus === 'interrupted') {
            push({ type: 'turn.interrupted' });
          } else {
            confirmedCompletion =
              turnStatus === 'completed' &&
              !!turnIdFilter &&
              record(record(notification.params).turn).id === turnIdFilter;
            push({ type: 'turn.completed', usage: lastUsage });
          }
          endStream = true;
          wake();
          return;
        }
        case 'item/started': {
          if (!matchesThread(params)) return;
          if (completedItems.has(params?.item?.id)) return;
          if (changeCapture && params.item?.type === 'commandExecution')
            void this.turnChanges?.startCommand(changeCapture, params.item.id, 'Command');
          if (changeCapture && params.item?.type === 'fileChange')
            this.turnChanges?.startCodexEdit(changeCapture, params.item.id, params.item.changes);
          if (state.latestApiRetry) { state.latestApiRetry = null; this.emitRunState(sessionId); }
          const message = codexUserMessage(params?.item);
          if (message) { push({ type: 'user.message', message }); return; }
          const item = this.translateAppServerItem(
            params?.item,
            messageText,
            reasoningText,
            planText,
          );
          if (item?.assistantPhase) messagePhases.set(item.id, item.assistantPhase);
          if (item) {
            if (isCodexAgentMessage(record(params?.item))) collaborationItems.add(item.id);
            push({ type: 'item.started', item });
          }
          return;
        }
        case 'item/completed': {
          if (!matchesThread(params)) return;
          const id = params?.item?.id;
          if (typeof id === 'string') {
            if (completedItems.has(id)) return;
            completedItems.add(id);
            const item = params.item;
            if (changeCapture && item.type === 'fileChange') {
              if (item.status === 'completed')
                this.turnChanges?.recordCodexPatch(changeCapture, id, turnIdFilter ?? undefined, item.changes);
              void this.turnChanges?.endCommand(changeCapture, id, item.status === 'completed' ? 'completed' : 'failed');
            }
            if (changeCapture && item.type === 'commandExecution')
              void this.turnChanges?.endCommand(changeCapture, id,
                item.interrupted ? 'interrupted'
                  : item.status === 'declined' || item.status === 'failed' || item.exitCode ? 'failed' : 'completed');
          }
          if (params?.item?.type === 'contextCompaction') {
            const timestamp = new Date().toISOString();
            if (turnIdFilter)
              push({ type: 'transcript.notice', item: {
                id: 'codex-compaction:' + turnIdFilter, timestamp,
                ...transcriptNotice('compaction', 'Context compacted'),
              } });
            state.activityNotifications = [...(state.activityNotifications ?? []).filter(note => note.key !== 'compaction'), {
              key: 'compaction', text: 'Context compacted', priority: 'low' as const, timestamp,
            }].slice(-8);
            this.emitRunState(sessionId);
          }
          const activity = codexSubagentActivity(record(params?.item), new Date().toISOString());
          if (activity) {
            push({ type: 'transcript.notice', item: activity });
            return;
          }
          this.receiveCodexAsyncUserInput(sessionId, params?.item);
          const message = codexUserMessage(params?.item);
          if (message) { push({ type: 'user.message', message }); return; }
          const item = this.translateAppServerItem(
            params?.item,
            messageText,
            reasoningText,
            planText,
            { isFinal: true },
          );
          if (
            confirmFinal &&
            receiptPrompt &&
            item?.type === 'agent_message' &&
            item.assistantPhase === 'final'
          )
            receiptFinal =
              record(notification.params).turnId === turnIdFilter
                ? item.text
                : undefined;
          if (item) push({ type: 'item.completed', item });
          if (item?.type === 'agent_message') messagePhases.delete(item.id);
          return;
        }
        case 'rawResponseItem/completed': {
          const raw = record(params?.item);
          if (!isCodexAgentMessage(raw)) return;
          const item = this.translateAppServerItem(raw, messageText, reasoningText, planText, { isFinal: true });
          if (item) {
            collaborationItems.add(item.id);
            push({ type: 'item.completed', item });
          }
          return;
        }
        case 'item/agentMessage/delta': {
          if (!matchesThread(params)) return;
          const id = params?.itemId;
          const delta = params?.delta;
          if (typeof id !== 'string' || typeof delta !== 'string' || completedItems.has(id) || collaborationItems.has(id)) return;
          const next = (messageText.get(id) ?? '') + delta;
          messageText.set(id, next);
          push({
            type: 'item.updated',
            item: {
              id,
              type: 'agent_message',
              text: next,
              assistantPhase: messagePhases.get(id),
            },
          });
          return;
        }
        case 'item/plan/delta': {
          if (!matchesThread(params)) return;
          const id = params?.itemId;
          const delta = params?.delta;
          if (typeof id !== 'string' || typeof delta !== 'string' || completedItems.has(id)) return;
          const next = (planText.get(id) ?? '') + delta;
          planText.set(id, next);
          push({
            type: 'item.updated',
            item: {
              id,
              type: 'plan',
              text: next,
            } as unknown as ThreadItem,
          });
          return;
        }
        case 'error': {
          // v2::ErrorNotification has the shape:
          //   { error: TurnError, willRetry: boolean, threadId, turnId }
          if (params?.threadId && !matchesThread(params)) return;
          if (params?.willRetry === true) {
            // Older app-servers may omit the first retry and do not send a
            // retry deadline. Only report facts in the notification.
            if (!turnStartAcknowledged || !matchesThread(params) || !matchesTurn(params))
              return;
            const error = record(params.error);
            const info = record(error.codexErrorInfo);
            const status = record(info.responseTooManyFailedAttempts ??
              info.httpConnectionFailed ?? info.responseStreamConnectionFailed ??
              info.responseStreamDisconnected).httpStatusCode;
            const message = textValue(error.message)?.slice(0, 1000) ?? '';
            const attempt = /^Reconnecting\.\.\. (\d{1,3})\/(\d{1,3})$/.exec(message);
            if (turnIdFilter) push({ type: 'transcript.notice', item: {
              id: 'codex-retry:' + turnIdFilter, timestamp: new Date().toISOString(),
              ...transcriptNotice('retry', 'Retrying provider request',
                attempt ? 'Attempt ' + attempt[1] + ' of ' + attempt[2] : message, 'warning'),
            } });
            state.latestApiRetry = {
              attempt: attempt ? Number(attempt[1]) : 0,
              maxRetries: attempt ? Number(attempt[2]) : 0,
              retryDelayMs: 0,
              errorStatus: typeof status === 'number' && Number.isInteger(status) &&
                status >= 100 && status <= 599 ? status : null,
              error: attempt ? '' : message,
              timestamp: new Date().toISOString(),
            };
            this.emitRunState(sessionId);
            return;
          }
          push({
            type: 'error',
            message: params?.error?.message ?? params?.message ?? 'Codex error',
          });
          endStream = true;
          wake();
          return;
        }
        case 'elevenex:app-server-down': {
          // Synthetic notification emitted by CodexAppServerClient.tearDown
          // when the child process dies. Without this, in-flight turns
          // would wait forever for notifications that will never arrive.
          push({
            type: 'error',
            message: `Codex app-server terminated: ${
              (params as { message?: unknown })?.message ?? 'unknown reason'
            }`,
          });
          endStream = true;
          wake();
          return;
        }
        default:
          return;
      }
    };

    const handleRequest = async (
      request: CodexAppServerRequest,
    ): Promise<boolean> => {
      const params = request.params as any;
      if (matchesThread(params)) {
        if (!turnStartSent) return false;
        if (!turnStartAcknowledged) await turnOwnership;
        if (
          !turnStartAcknowledged ||
          signal.aborted ||
          endStream ||
          !matchesTurn(params)
        )
          return false;
      }
      if (this.unsubscribeSubagentRequests && !matchesThread(params))
        return false;
      if (
        !matchesThread(params) &&
        !this.tracker(sessionId).agents.has(params?.threadId)
      )
        return false;
      switch (request.method) {
        case 'item/commandExecution/requestApproval':
        case 'item/fileChange/requestApproval':
        case 'item/permissions/requestApproval': {
          const response = await this.requestCodexPermission(
            sessionId,
            request.method,
            request.id,
            params,
          );
          this.appServer.respondToRequest(request.id, response);
          return true;
        }
        case 'item/tool/requestUserInput': {
          const response = await this.requestCodexToolUserInput(
            sessionId,
            request.id,
            params,
          );
          if (!resolvedUserInputRequests.has(String(request.id))) {
            this.appServer.respondToRequest(request.id, response);
          }
          return true;
        }
        case 'mcpServer/elicitation/request': {
          const response = await this.requestCodexMcpElicitation(
            sessionId,
            request.id,
            params,
          );
          this.appServer.respondToRequest(request.id, response);
          return true;
        }
        default:
          return false;
      }
    };

    const unsubscribe = this.appServer.onNotification(handle);
    const unsubscribeRequests = this.appServer.onRequest(handleRequest);
    const onAbort = (): void => {
      endStream = true;
      resolveTurnOwnership();
      wake();
    };
    signal.addEventListener('abort', onAbort);

    try {
      // Discover before selecting a default: an invented model can be rejected
      // by ChatGPT accounts even when the CLI itself is working.
      await this.refreshModelCatalogIfStale(false, true);
      if (signal.aborted) return;
      if (!this.codexModels.length) {
        throw new BadRequestException(
          this.modelRefreshError ??
            'Codex models are not available yet. Refresh models and retry.',
        );
      }
      await this.appServer.ensureReady();
      if (signal.aborted) return;
      const session = await this.sessionsService.findOne(sessionId);
      if (signal.aborted) return;
      const isMission = session.surface === 'agent';
      if (isMission) {
        const policy = permissionModeForAutonomy(session.agentAutonomyMode);
        state.selectedPermissionMode = policy.permissionMode;
        state.planMode = policy.planMode;
      }
      const isLead = session.workspaceRole === 'lead_checkout';
      let parallel = false;
      if (isLead) {
        if (!this.leadCheckout) throw new Error('Lead checkout not available.');
        parallel =
          (await this.leadCheckout.refresh(sessionId, signal)) === 'parallel';
        state.planMode = false;
        if (!parallel) state.selectedPermissionMode = 'bypassPermissions';
      }
      const permissionOptions =
        state.planMode || parallel
          ? {
              sandboxMode: 'read-only' as const,
              approvalPolicy: 'never' as const,
            }
          : this.mapPermissionMode(state.selectedPermissionMode);
      const artefactDirectory = !isLead && !isMission && session.workspaceId && permissionOptions.sandboxMode !== 'read-only'
        ? await resolveNativeArtefactDirectory(this.db, sessionId, session.workspaceId, worktreePath)
          .catch(error => {
            this.logger.warn(`Managed artefact directory unavailable for Codex session ${sessionId}: ${String(error)}`);
            return undefined;
          })
        : undefined;
      if (signal.aborted) return;
      const instructions = parallel
        ? PARALLEL_INSTRUCTIONS
        : isLead
          ? ORCHESTRATOR_INSTRUCTIONS
          : isMission
            ? buildMetaAgentPrompt(session.agentAutonomyMode)
            : artefactDirectory
              ? `${SESSION_TOOL_INSTRUCTIONS}\n\n${nativeArtefactDirectoryInstructions(artefactDirectory)}`
              : SESSION_TOOL_INSTRUCTIONS;
      const sandboxPolicies = {
        'read-only': { type: 'readOnly' },
        'workspace-write': {
          type: 'workspaceWrite',
          writableRoots: artefactDirectory ? [worktreePath, artefactDirectory] : [worktreePath],
        },
        'danger-full-access': { type: 'dangerFullAccess' },
      };
      const approvalMap: Record<ApprovalMode, string> = {
        untrusted: 'untrusted',
        'on-failure': 'on-failure',
        'on-request': 'on-request',
        never: 'never',
      };
      const approvalsReviewer = permissionOptions.approvalsReviewer ?? 'user';
      const serviceTier = state.fastMode ? 'fast' : null;
      const mcpAgentToken = await this.mcpAgentTokens.ensureToken(sessionId);
      const coordinator = parallel
        ? coordinatorPolicy(
            sessionId,
            (
              await this.appServer.request<{ config: Record<string, unknown> }>(
                'config/read',
                { cwd: worktreePath, includeLayers: false },
              )
            ).config,
          )
        : undefined;
      if (signal.aborted) return;

      // Load or create the thread before dispatching the turn. Calling
      // thread/resume on an already-loaded thread can ignore configuration
      // overrides. Set the current permissions on turn/start as well.
      const commonThreadParams = {
        cwd: worktreePath,
        model: state.selectedModel ?? this.codexDefaultModel,
        ...(state.reasoningEffort
          ? { modelReasoningEffort: state.reasoningEffort }
          : {}),
        serviceTier,
        developerInstructions: instructions,
        ...(coordinator
          ? { permissions: coordinator.profile, runtimeWorkspaceRoots: [] }
          : { sandbox: permissionOptions.sandboxMode }),
        approvalPolicy: approvalMap[permissionOptions.approvalPolicy],
        approvalsReviewer,
        config: isLead
          ? orchestratorThreadConfig(
              this.elevenexMcpConfig(mcpAgentToken),
              coordinator,
            )
          : this.elevenexMcpConfig(mcpAgentToken),
      };

      const startFreshThread = async (): Promise<string> => {
        const response = await this.appServer.request<CodexThreadStartResult>(
          'thread/start',
          {
            ...commonThreadParams,
            ...(coordinator && {
              environments: [],
              selectedCapabilityRoots: [],
            }),
          },
        );
        if (coordinator)
          requireCoordinatorPolicy(response, coordinator.profile);
        const newId =
          typeof response.thread?.id === 'string' ? response.thread.id : null;
        if (!newId) {
          throw new Error('codex app-server thread/start did not return an id');
        }
        return newId;
      };

      if (threadIdFilter) {
        try {
          const resumed = await this.appServer.request('thread/resume', {
            threadId: threadIdFilter,
            excludeTurns: true,
            ...commonThreadParams,
          });
          if (coordinator)
            requireCoordinatorPolicy(resumed, coordinator.profile);
          // thread/resume does NOT emit a thread/started notification
          // (unlike thread/start) — emit our own so handleCodexEvent runs
          // emitSessionMetadata and the frontend sees a populated header.
          push({ type: 'thread.started', thread_id: threadIdFilter });
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          // Only a confirmed missing thread permits replacing its association.
          // Timeouts and server/storage failures must remain retryable.
          if (
            !/^(?:thread not found(?:: .+)?|no rollout found for thread id .+)$/i.test(
              message,
            )
          )
            throw error;
          this.logger.warn(
            `thread/resume failed for ${threadIdFilter}, starting fresh thread: ${
              message
            }`,
          );
          threadIdFilter = await startFreshThread();
          push({ type: 'thread.started', thread_id: threadIdFilter });
        }
      } else {
        threadIdFilter = await startFreshThread();
        push({ type: 'thread.started', thread_id: threadIdFilter });
      }

      // Keep the active-run record's threadId aligned with whatever the
      // server ended up loading, so a subsequent interrupt() targets the
      // right thread.
      const activeRun = this.activeRuns.get(sessionId);
      if (activeRun) activeRun.threadId = threadIdFilter;

      // Now start the turn.
      if (signal.aborted || activeRun?.interruptRequested) return;
      // Queued prompts bypass the gateway and may wait through an external
      // checkout switch. Revalidate ownership immediately before execution.
      await this.sessionsService.assertSessionWorkspaceLinked(sessionId);
      if (signal.aborted || activeRun?.interruptRequested) return;
      contextModel = state.selectedModel ?? this.codexDefaultModel ?? 'unknown';
      beforeDispatch?.();
      turnStartSent = true;
      const turnStart = await this.appServer
        .request<CodexTurnStartResult>('turn/start', {
          threadId: threadIdFilter,
          input,
          cwd: worktreePath,
          ...(coordinator
            ? {
                permissions: coordinator.profile,
                runtimeWorkspaceRoots: [],
                environments: [],
              }
            : {
                sandboxPolicy: sandboxPolicies[permissionOptions.sandboxMode],
              }),
          approvalPolicy: approvalMap[permissionOptions.approvalPolicy],
          // Reviewer selection is sticky too; explicitly reset it when
          // leaving auto mode instead of retaining the earlier reviewer.
          approvalsReviewer,
          // Loaded threads can ignore resume overrides. Apply the current tier
          // on every turn; null clears a previous fast tier when Fast is off.
          serviceTier,
          ...this.buildCollaborationModeParams(state, instructions),
        })
        .catch((error: unknown) => {
          // Only a matching JSON-RPC validation rejection proves that no turn
          // began. Preserve uncertain delivery on any evidence of acceptance.
          if (
            error instanceof CodexAppServerResponseError &&
            (error.code === -32600 ||
              error.code === -32601 ||
              error.code === -32602) &&
            !pendingNotifications.some(
              (n) =>
                n.method.startsWith('turn/') || n.method.startsWith('item/'),
            )
          )
            rejected?.();
          throw error;
        });
      const startedTurnId = turnStart.turn?.id;
      if (typeof startedTurnId === 'string' && startedTurnId) {
        accepted?.();
        turnIdFilter = startedTurnId;
        if (activeRun) {
          activeRun.turnId = startedTurnId;
          activeRun.unrestrictedExecution = permissionOptions.sandboxMode === 'danger-full-access';
          activeRun.resolveTurnReady();
        }
      }
      turnStartAcknowledged = true;
      resolveTurnOwnership();
      for (const notification of pendingNotifications) handle(notification);
      pendingNotifications.length = 0;

      while (!endStream || queue.length > 0) {
        if (signal.aborted) return;
        if (queue.length === 0) {
          await new Promise<void>((resolve) => {
            waker = resolve;
          });
          continue;
        }
        const event = queue.shift()!;
        yield event;
        if (
          event.type === 'turn.completed' &&
          confirmedCompletion &&
          receiptPrompt &&
          receiptFinal?.trim()
        )
          confirmFinal?.(receiptPrompt, receiptFinal);
        if (
          event.type === 'turn.completed' ||
          event.type === 'turn.failed' ||
          event.type === 'error'
        ) {
          // Drain anything that landed alongside the terminal event,
          // then return.
          while (queue.length > 0) {
            yield queue.shift()!;
          }
          return;
        }
      }
    } finally {
      resolveTurnOwnership();
      signal.removeEventListener('abort', onAbort);
      unsubscribe();
      unsubscribeRequests();
      this.appServer.release();
    }
  }

  private async requestCodexPermission(
    sessionId: number,
    method: string,
    requestId: number | string,
    params: any,
  ): Promise<unknown> {
    const uiRequestId = String(requestId);
    const request = this.toCodexPermissionRequest(method, uiRequestId, params);
    if (this.tracker(sessionId).agents.has(params?.threadId))
      request.agentId = params.threadId;
    const resolution = await new Promise<{
      approved: boolean;
      remember?: boolean;
      content?: Record<string, unknown>;
      message?: string;
    }>((resolve) => {
      const run = this.requestStore(sessionId, params?.threadId);
      run?.permissionRequests.set(uiRequestId, { request, resolve });
      if (request.agentId)
        this.publishSubagents(sessionId, [
          this.tracker(sessionId).upsert(
            request.agentId,
            { executionStatus: 'waiting' },
            new Date().toISOString(),
          ),
        ]);
      const state = this.ensureRuntimeState(sessionId);
      state.pendingPermissionRequest = request;
      state.runPhase = 'waiting';
      state.sessionState = 'requires_action';
      this.emitEvent({
        type: 'permission_request',
        payload: { sessionId, request },
      });
      this.emitRunState(sessionId);
    });

    if (method === 'item/permissions/requestApproval') {
      return resolution.approved
        ? {
            permissions:
              (resolution.content?.['permissions'] as
                | Record<string, unknown>
                | undefined) ??
              params?.permissions ??
              {},
            scope: resolution.remember ? 'session' : 'turn',
            strictAutoReview: false,
          }
        : {
            permissions: {},
            scope: 'turn',
            strictAutoReview: false,
          };
    }

    const decision = resolution.approved
      ? resolution.remember
        ? 'acceptForSession'
        : 'accept'
      : 'decline';
    return { decision };
  }

  private toCodexPermissionRequest(
    method: string,
    requestId: string,
    params: any,
  ): ClaudePermissionRequest {
    const createdAt = new Date(
      typeof params?.startedAtMs === 'number' ? params.startedAtMs : Date.now(),
    ).toISOString();
    const itemId =
      typeof params?.itemId === 'string' ? params.itemId : requestId;
    if (method === 'item/commandExecution/requestApproval') {
      const command = typeof params?.command === 'string' ? params.command : '';
      const providerInput = {
        command,
        cwd: params?.cwd,
        reason: params?.reason,
        commandActions: params?.commandActions,
        networkApprovalContext: params?.networkApprovalContext,
      };
      const canonicalTool = canonicalizeAgentTool('Bash', providerInput);
      return {
        requestId,
        toolUseId: itemId,
        toolName: 'Bash',
        providerToolName: 'Bash',
        toolKind: canonicalTool.toolKind,
        toolDisplayName: canonicalTool.toolDisplayName,
        title: 'Approve command execution?',
        displayName: 'Bash',
        description:
          typeof params?.reason === 'string' ? params.reason : undefined,
        input: canonicalTool.toolInput,
        providerInput,
        createdAt,
      };
    }
    if (method === 'item/fileChange/requestApproval') {
      const providerInput = {
        itemId,
        reason: params?.reason,
        grantRoot: params?.grantRoot,
      };
      const canonicalTool = canonicalizeAgentTool('FileChanges', providerInput);
      return {
        requestId,
        toolUseId: itemId,
        toolName: 'FileChanges',
        providerToolName: 'FileChanges',
        toolKind: canonicalTool.toolKind,
        toolDisplayName: canonicalTool.toolDisplayName,
        title: 'Approve file changes?',
        displayName: 'File changes',
        description:
          typeof params?.reason === 'string' ? params.reason : undefined,
        blockedPath:
          typeof params?.grantRoot === 'string' ? params.grantRoot : undefined,
        input: canonicalTool.toolInput,
        providerInput,
        createdAt,
      };
    }
    const providerInput = {
      cwd: params?.cwd,
      reason: params?.reason,
      permissions: params?.permissions,
    };
    const canonicalTool = canonicalizeAgentTool(
      'RequestPermissions',
      providerInput,
    );
    return {
      requestId,
      toolUseId: itemId,
      toolName: 'RequestPermissions',
      providerToolName: 'RequestPermissions',
      toolKind: canonicalTool.toolKind,
      toolDisplayName: canonicalTool.toolDisplayName,
      title: 'Approve requested permissions?',
      displayName: 'Permissions',
      description:
        typeof params?.reason === 'string' ? params.reason : undefined,
      input: canonicalTool.toolInput,
      providerInput,
      createdAt,
    };
  }

  private async requestCodexToolUserInput(
    sessionId: number,
    requestId: number | string,
    params: any,
  ): Promise<unknown> {
    const uiRequestId = String(requestId);
    const questions = Array.isArray(params?.questions) ? params.questions : [];
    const toolUseId =
      typeof params?.itemId === 'string' && params.itemId
        ? params.itemId
        : `codex-user-input:${uiRequestId}`;
    const createdAt = new Date().toISOString();
    const request: ClaudeUserInputRequest = {
      requestId: uiRequestId,
      isBlocking: params?.isBlocking !== false,
      serverName: 'Codex',
      mode: 'form',
      title: `${this.tracker(sessionId).agents.get(params?.threadId)?.displayName ?? 'Codex'} needs your input`,
      message:
        questions.length === 1 && typeof questions[0]?.question === 'string'
          ? questions[0].question
          : 'Answer the requested questions.',
      requestedSchema: this.questionsToJsonSchema(questions),
      questions: this.toCodexUserInputQuestions(questions),
      createdAt,
    };
    const canonicalTool = canonicalizeAgentTool('AskUserQuestion', {
      questions,
    });
    this.pushRequestItem(
      sessionId,
      {
        id: `${toolUseId}:tool_use`,
        kind: 'tool_use',
        toolUseId,
        toolName: 'AskUserQuestion',
        providerToolName: 'request_user_input',
        toolKind: canonicalTool.toolKind,
        toolDisplayName: canonicalTool.toolDisplayName,
        toolInput: canonicalTool.toolInput,
        providerToolInput: { questions },
        sourceMessageId: toolUseId,
        timestamp: createdAt,
        receivedAt: createdAt,
      },
      'tool_use',
      params?.threadId,
    );
    const result = await this.waitForUserInput(
      sessionId,
      uiRequestId,
      request,
      params?.threadId,
    );
    const content = result.action === 'accept' ? (result.content ?? {}) : {};
    const answerEntries: Array<[string, { answers: string[] }]> = questions
      .map((question: any) => {
        const id = String(question?.id ?? '');
        const value = content[id];
        return [
          id,
          {
            answers: Array.isArray(value)
              ? value.map(String)
              : typeof value === 'string' && value
                ? [value]
                : [],
          },
        ] as [string, { answers: string[] }];
      })
      .filter(([id]: [string, { answers: string[] }]) => Boolean(id));
    const answers = Object.fromEntries(answerEntries);
    const resolvedAt = new Date().toISOString();
    this.pushRequestItem(
      sessionId,
      {
        id: `${toolUseId}:tool_result`,
        kind: 'tool_result',
        toolUseId,
        content: JSON.stringify({ answers }),
        sourceMessageId: toolUseId,
        timestamp: resolvedAt,
        authoredAt: resolvedAt,
      },
      'tool_result',
      params?.threadId,
    );
    return { answers };
  }

  private async requestCodexMcpElicitation(
    sessionId: number,
    requestId: number | string,
    params: any,
  ): Promise<unknown> {
    const uiRequestId = String(requestId);
    const request: ClaudeUserInputRequest = {
      requestId: uiRequestId,
      serverName:
        typeof params?.serverName === 'string' ? params.serverName : 'MCP',
      message:
        typeof params?.message === 'string'
          ? params.message
          : 'Input requested.',
      mode: params?.mode === 'url' ? 'url' : 'form',
      url: typeof params?.url === 'string' ? params.url : undefined,
      elicitationId:
        typeof params?.elicitationId === 'string'
          ? params.elicitationId
          : undefined,
      requestedSchema:
        params?.mode === 'form' && params?.requestedSchema
          ? params.requestedSchema
          : undefined,
      createdAt: new Date().toISOString(),
    };
    const result = await this.waitForUserInput(
      sessionId,
      uiRequestId,
      request,
      params?.threadId,
    );
    return {
      action: result.action,
      content: result.action === 'accept' ? (result.content ?? {}) : null,
      _meta: null,
    };
  }

  private waitForUserInput(
    sessionId: number,
    requestId: string,
    request: ClaudeUserInputRequest,
    threadId?: string,
  ): Promise<{
    action: 'accept' | 'decline' | 'cancel';
    content?: Record<string, string | number | boolean | string[]>;
  }> {
    return new Promise((resolve) => {
      const run = this.requestStore(sessionId, threadId);
      if (threadId && this.tracker(sessionId).agents.has(threadId)) {
        request.agentId = threadId;
        if (request.isBlocking !== false)
          this.publishSubagents(sessionId, [
            this.tracker(sessionId).upsert(
              threadId,
              { executionStatus: 'waiting' },
              new Date().toISOString(),
            ),
          ]);
      }
      run?.userInputRequests.set(requestId, { request, resolve });
      this.refreshPendingUserInput(sessionId);
    });
  }

  private receiveCodexAsyncUserInput(
    sessionId: number,
    item: any,
    agentId?: string,
  ): void {
    if (
      item?.type !== 'agentMessage' ||
      item.delivery !== 'async' ||
      typeof item.id !== 'string' ||
      !Array.isArray(item.questions)
    )
      return;
    const questions = this.toCodexUserInputQuestions(
      item.questions.map((question: any, index: number) => ({
        id: `question-${index + 1}`,
        question: question?.title,
        options: Array.isArray(question?.options)
          ? question.options.map((label: unknown) => ({ label }))
          : [],
      })),
    );
    if (!questions.length) return;
    const state = this.ensureRuntimeState(sessionId);
    const requestId = `codex-async-user-input:${item.id}`;
    if (state.asyncUserInputRequests.has(requestId)) return;
    const request: ClaudeUserInputRequest = {
      requestId,
      ...(agentId ? { agentId } : {}),
      isBlocking: false,
      serverName: 'Codex',
      mode: 'form',
      title: `${(agentId ? this.tracker(sessionId).agents.get(agentId)?.displayName : undefined) ?? 'Codex'} needs your input`,
      message: typeof item.text === 'string' ? item.text : '',
      questions,
      createdAt: new Date().toISOString(),
    };
    state.asyncUserInputRequests.set(requestId, request);
    this.pushRequestItem(
      sessionId,
      codexAsyncQuestionCall(item.id, questions, request.createdAt),
      'tool_use',
      agentId,
    );
    this.refreshPendingUserInput(sessionId);
  }

  private refreshPendingUserInput(sessionId: number): void {
    const state = this.ensureRuntimeState(sessionId);
    const run = this.activeRuns.get(sessionId);
    const previousRequestId = state.pendingUserInputRequest?.requestId;
    const delegated = this.delegatedRequests.get(sessionId);
    state.pendingPermissionRequest =
      run?.permissionRequests.values().next().value?.request ??
      delegated?.permissionRequests.values().next().value?.request ??
      null;
    const requests = [
      ...(run?.userInputRequests.values() ?? []),
      ...(delegated?.userInputRequests.values() ?? []),
    ];
    for (const agent of this.tracker(sessionId).agents.values()) {
      if (agent.executionStatus !== 'waiting') continue;
      const stillWaiting =
        [...(delegated?.permissionRequests.values() ?? [])].some(
          ({ request }) => request.agentId === agent.agentId,
        ) ||
        [...(delegated?.userInputRequests.values() ?? [])].some(
          ({ request }) =>
            request.agentId === agent.agentId && request.isBlocking !== false,
        );
      if (!stillWaiting)
        this.publishSubagents(sessionId, [
          this.tracker(sessionId).upsert(
            agent.agentId,
            { executionStatus: 'running' },
            new Date().toISOString(),
          ),
        ]);
    }
    state.pendingUserInputRequest =
      requests.find(({ request }) => request.isBlocking !== false)?.request ??
      requests[0]?.request ??
      state.asyncUserInputRequests.values().next().value ??
      null;
    const blocking =
      Boolean(state.pendingPermissionRequest) ||
      (state.pendingUserInputRequest?.isBlocking !== false &&
        Boolean(state.pendingUserInputRequest));
    state.runPhase = blocking
      ? 'waiting'
      : run
        ? 'running'
        : state.lastError
          ? 'error'
          : 'idle';
    state.sessionState = blocking
      ? 'requires_action'
      : run
        ? 'running'
        : 'idle';
    if (
      state.pendingUserInputRequest &&
      state.pendingUserInputRequest.requestId !== previousRequestId
    ) {
      this.emitEvent({
        type: 'user_input_request',
        payload: { sessionId, request: state.pendingUserInputRequest },
      });
    }
    this.emitRunState(sessionId);
  }

  private questionsToJsonSchema(questions: any[]): Record<string, unknown> {
    const properties: Record<string, unknown> = {};
    const required: string[] = [];
    for (const question of questions) {
      const id = typeof question?.id === 'string' ? question.id : '';
      if (!id) continue;
      required.push(id);
      const options = Array.isArray(question?.options) ? question.options : [];
      const enumValues = options
        .map((option: any) => option?.label)
        .filter((label: unknown): label is string => typeof label === 'string');
      if (question?.isOther) enumValues.push('Other');
      properties[id] = {
        type: 'string',
        title:
          typeof question?.header === 'string' && question.header.trim()
            ? question.header
            : id,
        description:
          typeof question?.question === 'string'
            ? question.question
            : undefined,
        ...(enumValues.length ? { enum: enumValues } : {}),
      };
    }
    return { type: 'object', properties, required };
  }

  private toCodexUserInputQuestions(
    questions: any[],
  ): NonNullable<ClaudeUserInputRequest['questions']> {
    type CodexUserInputQuestion = NonNullable<
      ClaudeUserInputRequest['questions']
    >[number];

    return questions
      .map((question: any): CodexUserInputQuestion | null => {
        const id = typeof question?.id === 'string' ? question.id : '';
        const text =
          typeof question?.question === 'string'
            ? question.question.trim()
            : '';
        if (!id || !text) return null;
        const options: CodexUserInputQuestion['options'] = Array.isArray(
          question?.options,
        )
          ? question.options
              .map((option: any) => {
                const label =
                  typeof option?.label === 'string' ? option.label.trim() : '';
                if (!label) return null;
                return {
                  label,
                  description:
                    typeof option?.description === 'string'
                      ? option.description
                      : undefined,
                  preview:
                    typeof option?.preview === 'string'
                      ? option.preview
                      : undefined,
                };
              })
              .filter(
                (
                  option: {
                    label: string;
                    description?: string;
                    preview?: string;
                  } | null,
                ): option is {
                  label: string;
                  description?: string;
                  preview?: string;
                } => option !== null,
              )
          : [];
        return {
          id,
          question: text,
          header:
            typeof question?.header === 'string' && question.header.trim()
              ? question.header
              : undefined,
          options,
          multiSelect: Boolean(question?.multiSelect),
        };
      })
      .filter(
        (question): question is CodexUserInputQuestion => question !== null,
      );
  }

  private clearPendingPermission(sessionId: number, requestId: string): void {
    const state = this.ensureRuntimeState(sessionId);
    if (state.pendingPermissionRequest?.requestId !== requestId) return;
    state.pendingPermissionRequest = null;
    this.refreshPendingUserInput(sessionId);
  }

  /**
   * Maps the v2 ThreadItem (camelCase, app-server) shape into the v1
   * ThreadItem (snake_case, SDK) shape that handleItemEvent expects. Returns
   * `null` for items we don't render (userMessage, hook prompt, etc.).
   */
  private translateAppServerItem(
    raw: any,
    messageText: Map<string, string>,
    reasoningText: Map<string, string>,
    planText: Map<string, string>,
    opts: { isFinal?: boolean } = {},
  ): CodexThreadItem | null {
    if (!raw || typeof raw !== 'object') return null;
    const id = typeof raw.id === 'string' ? raw.id : null;
    if (!id) return null;
    const status = normalizeStatus(raw.status);

    switch (raw.type) {
      case 'AgentMessage':
      case 'agent_message': {
        const message = isCodexAgentMessage(raw) ? codexAgentMessage(raw) : null;
        return message
          ? ({
              id,
              type: 'collaboration_message',
              ...message,
            } as unknown as ThreadItem)
          : null;
      }
      case 'collabAgentToolCall':
        return {
          ...raw,
          type: 'collab_agent_tool_call',
        } as unknown as ThreadItem;
      case 'agentMessage': {
        if (isCodexAgentMessage(raw)) {
          const message = codexAgentMessage(raw);
          return message
            ? ({
                id,
                type: 'collaboration_message',
                ...message,
              } as unknown as ThreadItem)
            : null;
        }
        // Native async questions are rendered by receiveCodexAsyncUserInput.
        if (
          raw.delivery === 'async' &&
          Array.isArray(raw.questions) &&
          raw.questions.length
        )
          return null;
        const finalText = typeof raw.text === 'string' ? raw.text : '';
        // On `item/completed` we get the authoritative final text; on
        // `item/started` text is usually empty. The delta path keeps its
        // own running buffer so we can replay it for any out-of-order
        // updates.
        if (opts.isFinal || finalText) {
          messageText.set(id, finalText);
        }
        return {
          id,
          type: 'agent_message',
          assistantPhase: codexAssistantPhase(raw.phase),
          text: opts.isFinal ? finalText : (messageText.get(id) ?? finalText),
        };
      }
      case 'reasoning': {
        const summary = Array.isArray(raw.summary)
          ? raw.summary.join('\n\n')
          : '';
        const content = Array.isArray(raw.content)
          ? raw.content.join('\n\n')
          : '';
        const text = [summary, content].filter(Boolean).join('\n\n');
        if (opts.isFinal || text) {
          reasoningText.set(id, text);
        }
        return {
          id,
          type: 'reasoning',
          text: opts.isFinal ? text : (reasoningText.get(id) ?? text),
        };
      }
      case 'plan': {
        const finalText = typeof raw.text === 'string' ? raw.text : '';
        if (opts.isFinal || finalText) {
          planText.set(id, finalText);
        }
        return {
          id,
          type: 'plan',
          text: opts.isFinal ? finalText : (planText.get(id) ?? finalText),
        } as unknown as ThreadItem;
      }
      case 'commandExecution': {
        const commandActions = commandActionsFrom(raw);
        return {
          id,
          type: 'command_execution',
          command: typeof raw.command === 'string' ? raw.command : '',
          ...(typeof raw.cwd === 'string' ? { cwd: raw.cwd } : {}),
          ...(typeof raw.interrupted === 'boolean' ? { interrupted: raw.interrupted } : {}),
          ...(commandActions ? { command_actions: commandActions } : {}),
          aggregated_output:
            typeof raw.aggregatedOutput === 'string'
              ? raw.aggregatedOutput
              : '',
          ...(typeof raw.exitCode === 'number'
            ? { exit_code: raw.exitCode }
            : {}),
          status,
        };
      }
      case 'fileChange':
        return {
          id,
          type: 'file_change',
          changes: Array.isArray(raw.changes) ? raw.changes : [],
          // The v1 SDK type only supports terminal statuses. The notification
          // kind controls when to emit a receipt.
          status: status === 'in_progress' ? 'completed' : status,
        };
      case 'imageGeneration':
        return {
          id, type: 'mcp_tool_call', server: 'codex', tool: 'image_generation',
          arguments: {}, result: { content: [{ type: 'text', text: JSON.stringify(codexImageResult(raw)) }], structured_content: null },
          ...(raw.failure ? { error: { message: 'Image generation failed.' } } : {}),
          status,
        };
      case 'imageView': {
        const input = codexImageViewInput(raw.path);
        return {
          id, type: 'mcp_tool_call', server: 'codex', tool: 'ViewImage',
          arguments: input,
          result: { content: [], structured_content: codexImageViewResult(status === 'failed' ? '' : input.path) },
          ...(status === 'failed' ? { error: { message: 'Couldn’t view the image.' } } : {}),
          status,
        };
      }
      case 'dynamicToolCall':
        return {
          id, type: 'mcp_tool_call', server: typeof raw.namespace === 'string' ? raw.namespace : 'codex',
          tool: typeof raw.tool === 'string' ? raw.tool : 'Tool', arguments: raw.arguments ?? {},
          result: { content: [{ type: 'text', text: JSON.stringify(raw.contentItems ?? []) }], structured_content: null },
          ...(raw.success === false ? { error: { message: 'Tool failed.' } } : {}), status,
        };
      case 'mcpToolCall':
        return {
          id,
          type: 'mcp_tool_call',
          server: typeof raw.server === 'string' ? raw.server : '',
          tool: typeof raw.tool === 'string' ? raw.tool : '',
          arguments: raw.arguments ?? {},
          ...(raw.result ? { result: raw.result } : {}),
          ...(raw.error ? { error: raw.error } : {}),
          status,
        };
      case 'webSearch':
        return {
          id,
          type: 'web_search',
          query: typeof raw.query === 'string' ? raw.query : '',
          ...(raw.action ? { action: raw.action } : {}),
        };
      case 'todoList':
        return {
          id,
          type: 'todo_list',
          items: Array.isArray(raw.items) ? raw.items : [],
        };
      case 'error':
        return {
          id,
          type: 'error',
          message:
            typeof raw.message === 'string' ? raw.message : 'Codex error',
        };
      default:
        return null;
    }
  }

  private mapPermissionMode(mode: CodexPermissionMode | null): {
    sandboxMode: SandboxMode;
    approvalPolicy: ApprovalMode;
    approvalsReviewer?: 'auto_review';
  } {
    if (mode === 'bypassPermissions') {
      return { sandboxMode: 'danger-full-access', approvalPolicy: 'never' };
    }
    if (mode === 'acceptEdits') {
      return { sandboxMode: 'workspace-write', approvalPolicy: 'never' };
    }
    if (mode === 'auto') {
      return {
        sandboxMode: 'workspace-write',
        approvalPolicy: 'on-request',
        approvalsReviewer: 'auto_review',
      };
    }
    if (!mode || mode === 'default') {
      return { sandboxMode: 'workspace-write', approvalPolicy: 'on-request' };
    }
    throw new BadRequestException(
      `Unsupported Codex permission mode "${mode}".`,
    );
  }

  private buildCollaborationModeParams(
    state: CodexRuntimeState,
    instructions: string | null = null,
  ): Record<string, unknown> {
    return {
      collaborationMode: {
        // Always select a native Codex mode. Omitting collaborationMode after
        // a plan turn leaves the earlier plan-mode developer instruction in
        // the model-visible thread history, so Codex can continue refusing
        // edits even after Elevenex has restored write permissions.
        mode: state.planMode ? 'plan' : 'default',
        settings: {
          model: state.selectedModel ?? this.codexDefaultModel,
          reasoning_effort: state.reasoningEffort,
          developer_instructions: instructions,
        },
      },
    };
  }

  private toContextUsage(
    model: string,
    usage: Usage,
    maxTokens: number,
    reportedTotal?: number,
  ): ClaudeContextUsage | null {
    return codexContextUsage(
      model,
      { ...usage, total_tokens: reportedTotal },
      maxTokens,
    );
  }

  private toStringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
    return Object.fromEntries(
      Object.entries(env).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string',
      ),
    );
  }

  private validateImageInputs(
    images: AgentImageInput[] | undefined,
  ): AgentImageInput[] {
    if (!images?.length) {
      return [];
    }
    return images.filter((image) => {
      return (
        typeof image.data === 'string' &&
        image.data.length > 0 &&
        ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(
          image.mediaType,
        )
      );
    });
  }

  private async buildCodexInput(
    cwd: string | null,
    text: string,
    images: AgentImageInput[],
  ): Promise<{
    input: CodexTurnInput[];
    tempDir: string | null;
  }> {
    const input: CodexTurnInput[] = cwd ? await codexSkillInput(this.appServer, cwd, text) :
      text ? [{ type: 'text', text }] : [];
    if (!images.length) {
      return { input, tempDir: null };
    }
    const tempDir = await mkdtemp(join(tmpdir(), 'elevenex-codex-images-'));
    for (const [index, image] of images.entries()) {
      const filePath = join(
        tempDir,
        `image-${index + 1}${this.imageExtension(image.mediaType)}`,
      );
      await writeFile(filePath, Buffer.from(image.data, 'base64'));
      input.push({ type: 'localImage', path: filePath });
    }
    return { input, tempDir };
  }

  private imageExtension(mediaType: AgentImageInput['mediaType']): string {
    switch (mediaType) {
      case 'image/jpeg':
        return '.jpg';
      case 'image/gif':
        return '.gif';
      case 'image/webp':
        return '.webp';
      case 'image/png':
      default:
        return '.png';
    }
  }
}

function commandActionsFrom(value: unknown): unknown[] | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const camel = record['commandActions'];
  if (Array.isArray(camel)) return camel;
  const snake = record['command_actions'];
  return Array.isArray(snake) ? snake : null;
}

function normalizeStatus(
  value: unknown,
): 'in_progress' | 'completed' | 'failed' {
  if (value === 'completed') return 'completed';
  if (value === 'failed') return 'failed';
  // App-server's CommandExecution / PatchApply statuses also have "declined"
  // (user denied a tool call) — map to 'failed' since the item is done
  // and didn't succeed; otherwise the frontend would render it as in-progress
  // forever.
  if (value === 'declined') return 'failed';
  // App-server uses camelCase 'inProgress'; SDK uses 'in_progress'. Treat
  // anything else as in-progress for safety while still terminal-by-default
  // on completion/failure.
  return 'in_progress';
}
