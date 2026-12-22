import { McpAgentTokenService } from '../mcp/identity/mcp-agent-token.service.js';
import { markSessionAgentTurn } from '../sessions/session-agent-message.js';
import { nativeArtefactDirectoryInstructions } from '../mcp/artefact-instructions.js';
import { resolveNativeArtefactDirectory } from '../task-artefacts/task-artefact-target.js';
import {
  elevenexMcpUrl,
  SESSION_TOOL_INSTRUCTIONS,
} from '../mcp/session-tool-context.js';
import { contextPercentage } from '../agent-runtime/context-usage.js';
import { TranscriptFileCache } from '../agent-runtime/transcript-file-cache.js';
import { TranscriptNoticeTail, transcriptNotice } from '../agent-runtime/transcript-notice.js';
import { claudeAgentMessageDisplay, claudeNoticeAlias, claudeTaskNotice, claudeSystemDisplay, claudeUserDisplay, linkClaudeTaskNotices } from './claude-transcript-notices.js';
import { TurnChangesService, type TurnChangeCapture } from '../agent-runtime/turn-changes.service.js';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { EventEmitter } from 'events';
import { randomUUID } from 'crypto';
import {
  access,
  copyFile,
  cp,
  mkdir,
  open,
  opendir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'fs/promises';
import { constants as fsConstants, readFileSync } from 'fs';
import { createRequire } from 'module';
import { homedir, tmpdir } from 'os';
import { basename, dirname, join, relative, resolve } from 'path';
import { eq } from 'drizzle-orm';
import {
  getSubagentMessages,
  listSubagents,
  type SDKBackgroundTasksChangedMessage,
  getSessionMessages,
  forkSession,
  query,
  SYSTEM_PROMPT_DYNAMIC_BOUNDARY,
  type ModelInfo,
  type SDKControlGetContextUsageResponse,
  type CanUseTool,
  type ElicitationResult,
  type OnElicitation,
  type HookCallback,
  type PermissionMode,
  type PermissionResult,
  type PermissionUpdate,
  type Query,
  type Options,
  type SDKAPIRetryMessage,
  type SDKAssistantMessage,
  type SDKAuthStatusMessage,
  type SDKCompactBoundaryMessage,
  type SDKElicitationCompleteMessage,
  type SDKFilesPersistedEvent,
  type SDKHookProgressMessage,
  type SDKHookResponseMessage,
  type SDKHookStartedMessage,
  type SDKMemoryRecallMessage,
  type SDKMessage,
  type SDKMirrorErrorMessage,
  type SDKNotificationMessage,
  type SDKPartialAssistantMessage,
  type SDKPluginInstallMessage,
  type SDKPromptSuggestionMessage,
  type SDKRateLimitEvent,
  type SDKResultMessage,
  type SDKSessionStateChangedMessage,
  type SDKStatusMessage,
  type SDKSystemMessage,
  type SDKTaskNotificationMessage,
  type SDKTaskProgressMessage,
  type SDKTaskStartedMessage,
  type SDKTaskUpdatedMessage,
  type SDKToolProgressMessage,
  type SDKToolUseSummaryMessage,
  type SDKUserMessage,
  type SessionMessage,
  type EffortLevel,
} from '@anthropic-ai/claude-agent-sdk';
import { isLoopbackHostname } from '../proxy/mcp-auth-proxy.js';
import { SessionsService } from '../sessions/sessions.service.js';
import { SessionTitleService } from '../session-title/session-title.service.js';
import {
  ClaudeHooksService,
  type ClaudeSessionActivity,
} from '../claude-hooks/claude-hooks.service.js';
import { TerminalService } from '../terminal/terminal.service.js';
import { execFileAsync } from '../terminal/async-process.js';
import { DRIZZLE, type DrizzleDB } from '../database/database.provider.js';
import * as schema from '../database/schema/index.js';
import {
  buildAugmentedEnvAsync,
  findBinaryAsync,
} from '../config/system-paths.js';
import {
  getBackendHelperPath,
  getBackendRuntimeRoot,
} from '../config/runtime-paths.js';
import { buildManagedPlannotatorEnv } from '../plannotator/plannotator-env.js';
import { canonicalizeAgentTool } from '../agent-runtime/agent-tool-normalization.js';
import { savedPromptImage } from '../agent-runtime/prompt-image.js';
import {
  buildMetaAgentPrompt,
  permissionModeForAutonomy,
  normalizeAutonomyMode,
} from '../elevenex-agent/meta-agent-prompt.js';
import {
  isElevenexTool,
  isDestructiveElevenexTool,
  CANCEL_FINISH_TASK_TOOL,
} from '../mcp/agent-tool-policy.js';
import {
  ClaudeBackgroundWorkItem,
  ClaudeImageInput,
  ClaudeImageMediaType,
  ClaudePendingPrompt,
  ClaudePermissionRequest,
  ClaudeAutocompleteItem,
  ClaudeAuthStatus,
  ClaudeApiRetry,
  ClaudeCompactBoundary,
  ClaudeContextUsage,
  ClaudeElicitationCompletion,
  ClaudeFilesPersisted,
  ClaudeHookEvent,
  ClaudeHookExecution,
  ClaudeMemoryRecall,
  ClaudeModelOption,
  ClaudeNotification,
  ClaudeRuntimeEvent,
  ClaudeRuntimeSessionMetadata,
  ClaudeRuntimeStatus,
  ClaudeRuntimeWarmState,
  ClaudeRuntimePromptTiming,
  ClaudeSessionExecutionState,
  ClaudeRuntimeStatePayload,
  ClaudeRunPhase,
  ClaudeRateLimit,
  ClaudeSessionSnapshotPayload,
  ClaudeSubagentHistoryPayload,
  ClaudeSubagentState,
  ClaudeTaskLifecycle,
  ClaudeTaskState,
  ClaudeTaskUsage,
  ClaudeToolProgress,
  ClaudeToolUseSummary,
  ClaudePluginInstallProgress,
  ClaudeTranscriptItem,
  ClaudeUserInputRequest,
  ClaudeMirrorError,
  ClaudePromptSuggestion,
  ClaudePermissionMode,
  ClaudeReasoningEffort,
  ClaudePermissionUpdate,
  ClaudeToolInteractionAnswer,
  ClaudeToolInteractionKind,
  ClaudeToolInteractionSummary,
} from './claude-runtime.types.js';
import { ClaudeChildTranscriptStore } from './claude-subagent-history.js';
import { ClaudeSdkChildHistory, SDK_CHILD_PAGE_SIZE } from './claude-sdk-child-history.js';
import {
  claudeVersionAtLeast,
  claudeAgentReceipt,
  claudeControlTarget,
  linkClaudeControl,
  savedClaudeSubagents,
  MAX_SETTLED_CLAUDE_TASKS,
  isLiveClaudeTask,
  mergeClaudeTask,
  mergeClaudeSubagent,
  retainClaudeTasks,
  taskSubagent,
} from './claude-subagents.js';
import { ClaudeSessionRuntime } from './claude-session-runtime.js';
import { claudeElicitationDecision } from './claude-elicitation.js';
import {
  allowsClaudePlanUsage,
  claudeSubscriptionUsage,
} from './claude-plan-usage.js';
import {
  orderReasoningEfforts,
  resolveAgentStartupSelection,
} from '../agent-runtime/agent-model-defaults.js';
import type {
  AgentAuthStatus,
  AgentForkConversationRequest,
  AgentForkConversationResult,
  AgentPlanUsage,
  AgentProviderModelCatalogPayload,
  AgentPromptOptions,
} from '../agent-runtime/agent-runtime.types.js';
import { QueuedPromptDispatches } from '../agent-runtime/queued-prompt-dispatches.js';
import { SettingsService } from '../settings/settings.service.js';

type PermissionDecision =
  | { behavior: 'allow'; remember: boolean; content?: Record<string, unknown> }
  | { behavior: 'deny'; message?: string; userInitiated?: boolean };

type UserInputContent = Record<string, string | number | boolean | string[]>;

type UserInputDecision = {
  action: 'accept' | 'decline' | 'cancel';
  content?: UserInputContent;
};

type ToolInteractionRow = typeof schema.claudeToolInteractions.$inferSelect;

type HistoryMessage = {
  type: SessionMessage['type'];
  uuid: SessionMessage['uuid'];
  message: SessionMessage['message'];
  timestamp?: string;
  parent_tool_use_id?: string | null;
  tool_use_result?: unknown;
  apiBlockIndex?: number;
  isSynthetic?: boolean;
  isCompactSummary?: boolean;
  origin?: unknown;
  system?: Record<string, unknown>;
};

interface ActivePermissionRequest {
  request: ClaudePermissionRequest;
  resolve: (value: PermissionDecision) => void;
  suggestions?: PermissionUpdate[];
}

interface ActivePermissionBatch {
  items: NonNullable<ClaudePermissionRequest['batch']>;
  decision?: PermissionDecision;
  primaryRequestId?: string;
}

type PermissionOwner = Pick<
  ActiveRunState,
  | 'permissionRequests'
  | 'permissionRequestOrder'
  | 'permissionBatchesByToolUseId'
  | 'interruptRequested'
>;

interface ActiveUserInputRequest {
  request: ClaudeUserInputRequest;
  resolve: (value: UserInputDecision) => void;
}

interface ActiveRunState {
  query: ClaudeSessionRuntime;
  worktreePath: string;
  // True for a run that elevenex did not submit: background work reported back
  // and Claude Code autonomously resumed the persistent connection. It is
  // registered as a full run (rather than a special-cased flag) so that
  // streaming, thinking blocks, interrupt, and run teardown all take exactly
  // the same code paths as a user-submitted turn.
  isBackground: boolean;
  interruptRequested: boolean;
  tornDown: boolean;
  permissionRequests: Map<string, ActivePermissionRequest>;
  permissionRequestOrder: string[];
  /** Tool-use id -> shared batch. Optional keeps restored/test run shapes compatible. */
  permissionBatchesByToolUseId?: Map<string, ActivePermissionBatch>;
  userInputRequests: Map<string, ActiveUserInputRequest>;
  partialAssistantItems: Map<string, string>;
  partialThinkingItems: Map<string, string>;
  currentStreamMessageId: string | null;
  completionPromise: Promise<void>;
  resolveCompletion: () => void;
  startedAtMs: number;
  runId: string;
  queryCreatedAtMs: number;
  firstSdkMessageAtMs: number | null;
  firstVisibleAtMs: number | null;
  sawFirstSdkMessage: boolean;
  sawFirstVisibleItem: boolean;
  systemSubtypesBeforeVisible: string[];
  observedPreVisibleMarkers: Set<string>;
}

type McpAuthControlQuery = Query & {
  mcpAuthenticate(serverName: string): Promise<{
    authUrl?: string;
    requiresUserAction?: boolean;
  }>;
};

// How long to keep the Claude CLI subprocess (and its loopback OAuth callback
// server) alive after we hand the authorize URL back to the browser. Long
// enough for a real interactive provider login + any MFA, short enough that an
// abandoned flow does not pin the subprocess forever.
const MCP_AUTH_FLOW_TIMEOUT_MS = 10 * 60 * 1000;

// Grace period between the loopback server answering the OAuth redirect and us
// retiring the subprocess. The CLI sends the "Authentication Successful" page
// FIRST, then exchanges the authorization code for tokens and persists them;
// SIGTERM-ing it the instant we see that response can kill it mid-exchange and
// silently lose the tokens. A few seconds covers the token round-trip.
const MCP_AUTH_CALLBACK_GRACE_MS = 8 * 1000;

interface PendingMcpAuthFlow {
  sessionId: number;
  serverName: string;
  port: number;
  runtimeQuery: McpAuthControlQuery;
  abortController: AbortController;
  teardownTimer: NodeJS.Timeout;
}

export interface ClaudeTranscriptRecord {
  type?: unknown;
  uuid?: unknown;
  parentUuid?: unknown;
  isSidechain?: unknown;
  messageId?: unknown;
  sessionId?: unknown;
  timestamp?: unknown;
  message?: unknown;
  [key: string]: unknown;
}

export interface ClaudeTranscriptFileRef {
  sessionId: number;
  worktreePath: string;
  claudeSessionId: string | null;
  transcriptPath: string | null;
}

/** The session fields the Claude runtime needs to build/launch a runtime. */
interface AgentRuntimeSession {
  worktreePath: string;
  workspaceId?: number | null;
  transcriptWorktreePath?: string | null;
  claudeSessionId: string | null;
  claudeModelSelection?: schema.ClaudeModelSelection | null;
  agentSelection?: schema.SessionAgentSelection | null;
  surface?: string;
  agentAutonomyMode?: string | null;
}

interface RuntimeState {
  claudeSessionId: string | null;
  // Session surface ('session' | 'agent' | …). For 'agent' (meta-agent) sessions
  // the runtime injects the meta-agent system prompt and applies an autonomy-aware
  // permission policy. Defaults to 'session'.
  surface: string;
  // Autonomy mandate for 'agent' sessions: 'full' | 'review' | 'plan' (null for
  // ordinary sessions). Drives the permission policy in createCanUseTool.
  agentAutonomyMode: string | null;
  runPhase: ClaudeRunPhase;
  sessionState: ClaudeSessionExecutionState;
  canInterrupt: boolean;
  // Work still executing in the background. Single source of truth for "is this
  // session busy in the background". Native membership and process closure
  // keep this independent of the parent turn and display-history bounds.
  backgroundWork: ClaudeBackgroundWorkItem[];
  // Wall-clock of the last time an item was retired from backgroundWork via
  // clearBackgroundWork (a SubagentStop hook or a terminal task_updated).
  // Hook callbacks and SDK stdout messages are separate transports with no
  // ordering guarantee, so reconcileBackgroundResume treats a message
  // arriving shortly after this timestamp as the matching resume report even
  // though backgroundWork itself is already empty by then.
  lastBackgroundWorkFinishedAtMs: number | null;
  // toolUseIds of `Agent` tool calls whose input requested run_in_background,
  // captured when the assistant message that made the call arrives — before
  // the matching task_started fires. The SDK's own is_backgrounded flag only
  // ever arrives on a later task_updated, which leaves a window where a
  // backgrounded agent looks like an ordinary foreground task; consuming this
  // set in handleTaskStartedMessage closes that window. Entries are removed
  // as soon as they are consumed.
  pendingBackgroundAgentToolUses: Set<string>;
  backgroundSetAuthoritative: boolean;
  agentAssignments: Map<string, Record<string, unknown>>;
  permissionRequests: Map<string, ActivePermissionRequest>;
  permissionRequestOrder: string[];
  userInputRequests: Map<string, ActiveUserInputRequest>;
  // Worktree path of the last runtime built for this session.
  worktreePath: string | null;
  pendingPermissionRequest: ClaudePermissionRequest | null;
  pendingUserInputRequest: ClaudeUserInputRequest | null;
  pendingPrompts: ClaudePendingPrompt[];
  queuePaused: boolean;
  liveItems: ClaudeTranscriptItem[];
  notices: TranscriptNoticeTail;
  lastError: string | null;
  selectedModel: string | null;
  // Undefined until a session row has been read. Inferred SDK metadata is
  // separate from the saved choice passed to the next query.
  modelSelection: schema.ClaudeModelSelection | null | undefined;
  reasoningEffort: ClaudeReasoningEffort | null;
  fastMode: boolean;
  selectedPermissionMode: ClaudePermissionMode | null;
  planMode: boolean;
  availableModels: ClaudeModelOption[];
  contextUsage: ClaudeContextUsage | null;
  sessionMetadata: ClaudeRuntimeSessionMetadata | null;
  runtimeStatus: ClaudeRuntimeStatus | null;
  authStatus: ClaudeAuthStatus | null;
  rateLimit: ClaudeRateLimit | null;
  planUsage: AgentPlanUsage | null;
  notifications: ClaudeNotification[];
  hooks: ClaudeHookExecution[];
  recentHookEvents: ClaudeHookEvent[];
  tasks: ClaudeTaskState[];
  taskLifecycle: ClaudeTaskLifecycle[];
  subagents: ClaudeSubagentState[];
  latestToolProgress: ClaudeToolProgress | null;
  latestToolSummary: ClaudeToolUseSummary | null;
  latestApiRetry: ClaudeApiRetry | null;
  latestPluginInstall: ClaudePluginInstallProgress | null;
  latestMemoryRecall: ClaudeMemoryRecall | null;
  latestFilesPersisted: ClaudeFilesPersisted | null;
  latestElicitationCompletion: ClaudeElicitationCompletion | null;
  latestPromptSuggestion: ClaudePromptSuggestion | null;
  latestCompactBoundary: ClaudeCompactBoundary | null;
  latestMirrorError: ClaudeMirrorError | null;
  metadataRefreshRuntime: ClaudeSessionRuntime | null;
  metadataRefreshPromise: Promise<void> | null;
  modelsRefreshPromise: Promise<void> | null;
  metadataRefreshPendingReason: string | null;
  metadataRefreshStartedAtMs: number | null;
  metadataRefreshCompletedAtMs: number | null;
  lastHistoryItemCount: number | null;
  lastHistoryLoadedAtMs: number | null;
  lastHistorySource: 'sdk' | 'transcript' | null;
  transcriptFallbackUsed: boolean;
  llmRunCount: number;
  warmState: ClaudeRuntimeWarmState;
  lastWarmedAt: string | null;
  lastPromptTiming: ClaudeRuntimePromptTiming | null;
}

type ClaudeSdkPackageMetadata = {
  version: string;
  claudeCodeVersion?: string;
};

const CLAUDE_SDK_PACKAGE = loadClaudeSdkPackageMetadata();
const WORKTREE_CONTEXT_OPEN = '<elevenex-worktree-context>';
const WORKTREE_CONTEXT_CLOSE = '</elevenex-worktree-context>';
const BUILTIN_COMMANDS: ClaudeAutocompleteItem[] = [
  {
    id: 'builtin:/help',
    kind: 'command',
    trigger: '/',
    label: '/help',
    insertText: '/help ',
    description: 'Show help documentation for Claude Code',
    source: 'builtin',
  },
  {
    id: 'builtin:/clear',
    kind: 'command',
    trigger: '/',
    label: '/clear',
    insertText: '/clear ',
    description: 'Clear the current conversation context',
    source: 'builtin',
  },
  {
    id: 'builtin:/model',
    kind: 'command',
    trigger: '/',
    label: '/model',
    insertText: '/model ',
    description: 'View or switch the active model',
    source: 'builtin',
  },
  {
    id: 'builtin:/cost',
    kind: 'command',
    trigger: '/',
    label: '/cost',
    insertText: '/cost ',
    description: 'Inspect token and cost usage',
    source: 'builtin',
  },
  {
    id: 'builtin:/memory',
    kind: 'command',
    trigger: '/',
    label: '/memory',
    insertText: '/memory ',
    description: 'Open Claude memory for the current project',
    source: 'builtin',
  },
  {
    id: 'builtin:/config',
    kind: 'command',
    trigger: '/',
    label: '/config',
    insertText: '/config ',
    description: 'Inspect Claude configuration and settings',
    source: 'builtin',
  },
  {
    id: 'builtin:/status',
    kind: 'command',
    trigger: '/',
    label: '/status',
    insertText: '/status ',
    description: 'Show Claude Code status and environment details',
    source: 'builtin',
  },
  {
    id: 'builtin:/rewind',
    kind: 'command',
    trigger: '/',
    label: '/rewind',
    insertText: '/rewind ',
    description: 'Rewind to an earlier point in the conversation',
    source: 'builtin',
  },
];
const FALLBACK_MODELS: ClaudeModelOption[] = [
  {
    id: 'sonnet',
    displayName: 'Sonnet',
    description: 'Balanced default model for most coding tasks.',
    supportsEffort: true,
    supportsFastMode: true,
    supportsAutoMode: true,
  },
  {
    id: 'opus',
    displayName: 'Opus',
    description: 'Higher-reasoning model for harder tasks.',
    supportsEffort: true,
  },
  {
    id: 'haiku',
    displayName: 'Haiku',
    description: 'Fast lower-cost model for lighter tasks.',
  },
];
/**
 * PreToolUse hook for meta-agent sessions in "review" autonomy. Those sessions
 * run in `auto`, where a classifier answers most permission prompts itself and
 * `canUseTool` never fires for the calls it approves — so the destructive
 * elevenex tools are forced back onto the human path here, keeping the promise
 * of "Review destructive" while everything routine stays unprompted.
 */
const askOnDestructiveElevenexTool: HookCallback = (input) =>
  Promise.resolve(
    input.hook_event_name === 'PreToolUse' &&
      isDestructiveElevenexTool(input.tool_name)
      ? {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse' as const,
            permissionDecision: 'ask' as const,
            permissionDecisionReason:
              'Destructive elevenex action — needs human approval under the Review destructive autonomy mode.',
          },
        }
      : {},
  );
const MAX_RECENT_NOTIFICATIONS = 25;
/** Native operator children share the orchestrator's mandate, not a coding role. */
const constrainOperatorChild: HookCallback = async (input) => {
  if (input.hook_event_name !== 'PreToolUse' || !input.agent_id) return {};
  if (
    ![
      'Bash',
      'PowerShell',
      'Read',
      'Grep',
      'Glob',
      'LSP',
      'Edit',
      'MultiEdit',
      'Write',
      'NotebookEdit',
      'EnterWorktree',
      'ExitWorktree',
    ].includes(input.tool_name)
  )
    return {};
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason:
        'This is an Elevenex operator. Use Elevenex tools for orchestration and create an Elevenex coding session for application work.',
    },
  };
};

const MAX_RECENT_HOOKS = 50;
const MAX_RECENT_HOOK_EVENTS = 50;
const MAX_RECENT_TASK_LIFECYCLE = 50;
const CLAUDE_PREWARM_IDLE_SHUTDOWN_MS = 90_000;
const CLAUDE_POST_TURN_IDLE_SHUTDOWN_MS = 5 * 60_000;
const CLAUDE_PREWARM_COOLDOWN_MS = 30_000;
const MAX_IDLE_CLAUDE_RUNTIMES = 2;
const CLAUDE_MODELS_CACHE_TTL_MS = 5 * 60 * 1000;
const CLAUDE_MODELS_BACKGROUND_REFRESH_MS = 10 * 60 * 1000;
const CLAUDE_PLAN_USAGE_TTL_MS = 60_000;
const CLAUDE_PLAN_USAGE_MAX_BACKOFF_MS = 15 * 60_000;

interface PlanUsageRead {
  nextReadAt: number;
  failures: number;
  pending: Promise<void> | null;
}

@Injectable()
export class ClaudeRuntimeService
  extends EventEmitter
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger('ClaudeRuntimeService');
  private readonly transcriptHistoryCache = new TranscriptFileCache<
    ClaudeTranscriptItem[]
  >();
  private readonly taskControls = new Map<string, Promise<void>>();
  private readonly childTranscripts = new ClaudeChildTranscriptStore();
  private readonly sdkChildHistory = new ClaudeSdkChildHistory();
  private readonly childDiscovery = new Map<
    number,
    { session: string; at: number; promise: Promise<readonly string[]> }
  >();
  private readonly transcriptPaths = new Map<string, string>();
  private readonly activeRuns = new Map<number, ActiveRunState>();
  private readonly rewinding = new Set<number>();
  private readonly sessionRuntimes = new Map<number, ClaudeSessionRuntime>();
  private readonly modelChanges = new Map<
    number,
    Promise<ClaudeRuntimeStatePayload>
  >();
  // Runtime-scoped: project settings can select different credentials. Weak
  // keys release telemetry bookkeeping with the owning process.
  private readonly planUsageReads = new WeakMap<
    ClaudeSessionRuntime,
    PlanUsageRead
  >();
  private readonly sessionRuntimeCreateInFlight = new Map<
    number,
    Promise<ClaudeSessionRuntime>
  >();
  private readonly prewarmInFlight = new Map<number, Promise<void>>();
  private readonly lastPrewarmAt = new Map<number, number>();
  private readonly runtimeStates = new Map<number, RuntimeState>();
  private readonly queuedDispatches = new QueuedPromptDispatches();
  /** Queues holding a message the user sent while the previous turn was stopping. */
  private readonly sentAfterStop = new WeakSet<RuntimeState>();
  private readonly invalidatedSessions = new Set<number>();
  private readonly sessionGenerations = new Map<number, number>();
  // Active MCP OAuth flows whose underlying Claude CLI subprocess (and loopback
  // callback server) must be kept alive until the browser redirect returns.
  // Keyed by `${sessionId}:${serverName}`, with a parallel port→key index so
  // the proxy can look up a flow by its ephemeral callback port.
  private readonly pendingMcpAuthFlows = new Map<string, PendingMcpAuthFlow>();
  private readonly pendingMcpAuthFlowsByPort = new Map<number, string>();
  // Tracks runs that are still initializing (before activeRuns.set is called).
  // Maps sessionId → runId so that an interrupt() arriving in this window can be
  // recorded and honored the moment the run is registered.
  private readonly initializingRuns = new Map<number, string>();
  private readonly pendingInterrupts = new Map<number, string>(); // sessionId → runId
  private readonly wrapperScriptPath = getBackendHelperPath(
    'bin',
    'plannotator-wrapper.sh',
  );
  private claudeCliOverride = this.resolveClaudeCliOverride();

  // Global, cross-session cache of the models Claude currently reports as
  // available for the authenticated account. This lets the UI show the real
  // model list immediately (e.g. in the model picker) without waiting for a
  // per-session Claude Code process to spawn on the first prompt. The cache
  // is warmed at startup, refreshed periodically in the background, and
  // seeded by live sessions until the first current CLI probe succeeds.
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
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly sessionsService: SessionsService,
    private readonly claudeHooksService: ClaudeHooksService,
    private readonly terminalService: TerminalService,
    private readonly titleService: SessionTitleService,
    private readonly settingsService: SettingsService,
    private readonly mcpAgentTokens: McpAgentTokenService,
    @Optional() private readonly turnChanges?: TurnChangesService,
  ) {
    super();
    this.claudeHooksService.on(
      'hook-event',
      (data: {
        sessionId: number;
        payload: Record<string, unknown>;
        timestamp: string;
      }) => {
        this.handleHookEvent(data.sessionId, data.payload, data.timestamp);
      },
    );
  }

  onModuleInit(): void {
    // Warm the model list cache in the background so it is ready before any
    // session runtime needs it, and keep it fresh without any user action.
    void this.refreshClaudeCliOverrideVersion().catch(() => undefined);
    this.refreshGlobalModels('startup').catch(() => undefined);
    this.modelsRefreshTimer = setInterval(() => {
      this.refreshGlobalModels('interval').catch(() => undefined);
    }, CLAUDE_MODELS_BACKGROUND_REFRESH_MS);
    this.modelsRefreshTimer.unref?.();
  }

  onModuleDestroy(): void {
    this.modelsRefreshDestroyed = true;
    if (this.modelsRefreshTimer) {
      clearInterval(this.modelsRefreshTimer);
      this.modelsRefreshTimer = null;
    }
  }

  async getHistory(sessionId: number, options?: { changeDetails?: 'summary' }): Promise<ClaudeTranscriptItem[]> {
    const history = await this.loadProviderHistory(sessionId);
    if (!this.turnChanges) return history;
    const session = await this.sessionsService.findOne(sessionId);
    return this.turnChanges.attachHistory(sessionId, 'claude', session.claudeSessionId, history, options?.changeDetails);
  }

  private async loadProviderHistory(sessionId: number): Promise<ClaudeTranscriptItem[]> {
    const session = await this.sessionsService.findOne(sessionId);
    const state = this.ensureSessionState(sessionId, session);
    if (!session.claudeSessionId || session.claudeSessionId === '-1') {
      this.recordHistorySnapshot(state, [], null);
      return [];
    }

    const interactionsByToolUseId =
      await this.getInteractionSummaryMap(sessionId);

    // The on-disk transcript is the complete append-only log. The SDK reader
    // rebuilds a single parentUuid chain instead, which silently drops every
    // turn that ended up on a side branch, so it only serves sessions whose
    // transcript we cannot locate.
    const transcriptHistory = await this.loadHistoryFromTranscript(
      sessionId,
      session.transcriptWorktreePath ?? session.worktreePath,
      session.claudeSessionId,
      interactionsByToolUseId,
    );
    if (transcriptHistory.length > 0) {
      return state.notices.merge(transcriptHistory, state.liveItems);
    }

    try {
      const messages = await getSessionMessages(session.claudeSessionId, {
        dir: session.transcriptWorktreePath ?? session.worktreePath,
      });
      if (messages.length > 0) {
        const normalized = this.normalizeHistory(
          messages,
          interactionsByToolUseId,
        );
        this.recordHistorySnapshot(state, normalized, 'sdk');
        return state.notices.merge(normalized, state.liveItems);
      }
    } catch (error) {
      this.logger.warn(
        `Failed to load Claude history for session ${sessionId}: ${String(error)}`,
      );
    }

    return state.notices.merge(transcriptHistory, state.liveItems);
  }

  getMcpServerStatuses(sessionId: number) {
    const runtime = this.sessionRuntimes.get(sessionId);
    if (!runtime) return Promise.resolve([]);
    return runtime.mcpServerStatus().then(statuses => this.sessionRuntimes.get(sessionId) === runtime ? statuses : []);
  }

  canReconnectMcpServers(sessionId: number): boolean {
    return !this.activeRuns.has(sessionId) && !this.initializingRuns.has(sessionId) && !this.isBackgroundWorkLive(sessionId);
  }

  async reconnectMcpServer(sessionId: number, serverName: string): Promise<void> {
    if (!this.canReconnectMcpServers(sessionId)) throw new ConflictException('Finish the current response and background tasks before reconnecting MCP tools.');
    await this.prewarmSession(sessionId);
    const runtime = this.sessionRuntimes.get(sessionId);
    if (!runtime) throw new BadRequestException('Claude is not running. Connect your Claude account before checking MCP servers.');
    await runtime.reconnectMcpServer(serverName);
  }

  getMcpRuntimeState(sessionId: number) {
    const state = this.runtimeStates.get(sessionId);
    return { sessionMetadata: state?.sessionMetadata ?? null, contextUsage: state?.contextUsage ?? null };
  }

  async getRuntimeState(sessionId: number): Promise<ClaudeRuntimeStatePayload> {
    const session = await this.sessionsService.findOne(sessionId);
    const state = this.ensureSessionState(sessionId, session);

    await this.recoverSubagents(sessionId, session, state);

    void this.refreshClaudePlanUsage(sessionId);

    // No live Claude Code process for this session yet (e.g. before the
    // first prompt is sent): fall back to the globally cached model list
    // instead of the static defaults baked into this service.
    if (!this.sessionRuntimes.has(sessionId) && this.modelsCache?.length) {
      state.availableModels = this.modelsCache;
    }
    if (!this.sessionRuntimes.has(sessionId)) {
      this.refreshGlobalModelsIfStale();
    }

    return this.toRuntimeStatePayload(sessionId, state);
  }

  /**
   * Session-independent catalog. Ordinary reads return immediately and refresh
   * in the background. Only explicit reloads wait for the CLI probe.
   */
  async getModelCatalog(
    refresh = false,
  ): Promise<AgentProviderModelCatalogPayload> {
    if (refresh) await this.refreshGlobalModels('manual', true);
    else this.refreshGlobalModelsIfStale();
    const models = this.modelsCache?.length
      ? [...this.modelsCache]
      : [...FALLBACK_MODELS];
    return {
      models,
      reasoningEfforts: orderReasoningEfforts(
        models.flatMap((model) => model.reasoningEfforts ?? []),
      ),
      providerDefaultModelId: null,
      supportsModelSelection: true,
      unavailableReason:
        this.modelsRefreshError && this.modelsCache?.length
          ? `${this.modelsRefreshError} Showing the last known model list.`
          : this.modelsRefreshError,
    };
  }

  async getCliStatus(): Promise<AgentAuthStatus> {
    const configuredPath = process.env.ELEVENEX_CLAUDE_BIN?.trim();
    const binaryPath = configuredPath
      ? ((await findBinaryAsync(configuredPath)) ?? configuredPath)
      : await findBinaryAsync('claude');
    if (!binaryPath) {
      const installHint =
        process.platform === 'win32'
          ? 'irm https://claude.ai/install.ps1 | iex'
          : 'curl -fsSL https://claude.ai/install.sh | bash';
      return {
        isAuthenticating: false,
        installed: false,
        authenticated: false,
        version: null,
        installHint,
        output: [
          'Claude Code CLI is not installed.',
          `Install it with: ${installHint}`,
        ],
      };
    }

    const selected = this.claudeCliOverride;
    const version =
      selected?.path === binaryPath && selected.version
        ? selected.version
        : await this.readClaudeCliVersion(binaryPath, false);
    if (!version) {
      return {
        isAuthenticating: false,
        installed: false,
        authenticated: false,
        version: null,
        installHint:
          process.platform === 'win32'
            ? 'irm https://claude.ai/install.ps1 | iex'
            : 'curl -fsSL https://claude.ai/install.sh | bash',
        output: [`Claude Code CLI could not be executed at ${binaryPath}.`],
      };
    }

    const environmentAuth = Boolean(
      process.env.ANTHROPIC_API_KEY?.trim() ||
      process.env.CLAUDE_CODE_OAUTH_TOKEN?.trim() ||
      process.env.CLAUDE_CODE_USE_BEDROCK === '1' ||
      process.env.CLAUDE_CODE_USE_VERTEX === '1' ||
      process.env.CLAUDE_CODE_USE_FOUNDRY === '1',
    );
    const authenticated =
      environmentAuth ||
      ((await this.readClaudeAuthenticated(binaryPath)) ?? true);
    return {
      isAuthenticating: false,
      installed: true,
      authenticated,
      version,
      installHint: authenticated ? null : 'claude auth login',
      output: authenticated
        ? [`Claude Code ${version}`]
        : [
            `Claude Code ${version}`,
            'Claude Code is not signed in. Run: claude auth login',
          ],
    };
  }

  private async recoverSubagents(
    sessionId: number,
    session: AgentRuntimeSession,
    state: RuntimeState,
  ): Promise<readonly string[]> {
    const nativeSession = session.claudeSessionId;
    if (!nativeSession || nativeSession === '-1') return [];
    const previous = this.childDiscovery.get(sessionId);
    if (previous?.session === nativeSession && Date.now() - previous.at < 5000)
      return previous.promise;
    const generation = this.sessionGenerations.get(sessionId) ?? 0;
    const promise = (async () => {
      const ids = await listSubagents(nativeSession, {
        dir: session.transcriptWorktreePath ?? session.worktreePath,
      });
      const current = () => this.runtimeStates.get(sessionId) === state &&
        generation === (this.sessionGenerations.get(sessionId) ?? 0);
      if (!current()) return [];
      const known = new Set(state.subagents.map(agent => agent.agentId));
      // The Activity ring is bounded. Older verified IDs remain inspectable on demand.
      const missing = ids.slice(-MAX_SETTLED_CLAUDE_TASKS).filter(id => /^[\w-]{1,256}$/.test(id) && !known.has(id));
      if (!missing.length) return ids;
      const history = await this.getHistory(sessionId);
      if (!current()) return [];
      const observed = new Set(state.subagents.map(agent => agent.agentId));
      for (const agent of savedClaudeSubagents(missing, history))
        if (!observed.has(agent.agentId)) this.publishSubagent(sessionId, agent);
      return ids;
    })().catch((error) => {
      this.logger.debug(`Claude child discovery session=${sessionId}: ${String(error)}`);
      return [];
    }).finally(() => {
      const cache = this.childDiscovery.get(sessionId);
      if (cache?.promise === promise) cache.at = Date.now();
    });
    this.childDiscovery.set(sessionId, { session: nativeSession, at: Infinity, promise });
    while (this.childDiscovery.size > 64)
      this.childDiscovery.delete(this.childDiscovery.keys().next().value!);
    return promise;
  }

  async getSavedSubagents(sessionId: number): Promise<ClaudeSubagentState[]> {
    const session = await this.sessionsService.findOne(sessionId);
    const state = this.ensureSessionState(sessionId, session);
    await this.recoverSubagents(sessionId, session, state);
    return state.subagents.map((agent) => ({
      ...agent,
      canStop: false,
      canBackground: false,
      canFollowUp: false,
    }));
  }

  async getSubagentHistory(
    sessionId: number,
    agentId: string,
    options: { before?: string; through?: string; paged?: true; page?: string } = {},
  ): Promise<ClaudeSubagentHistoryPayload> {
    const id = agentId.trim();
    const boundary = options.through ?? options.before;
    if (boundary && !/^[\w:.-]{1,256}$/.test(boundary))
      throw new BadRequestException('A valid history cursor is required.');
    if (!/^[\w-]{1,256}$/.test(id))
      throw new BadRequestException('A valid agentId is required.');
    const session = await this.sessionsService.findOne(sessionId);
    const state = this.ensureSessionState(sessionId, session);
    let agent = state.subagents.find(item => item.agentId === id);
    if (!agent) {
      const owned = await this.recoverSubagents(sessionId, session, state);
      agent = state.subagents.find(item => item.agentId === id);
      if (!agent && owned.includes(id)) {
        const history = await this.getHistory(sessionId);
        if (this.runtimeStates.get(sessionId) === state)
          [agent] = savedClaudeSubagents([id], history);
      }
    }
    if (!agent)
      throw new NotFoundException('Subagent not found for this session.');
    const subagent = this.withSubagentControls(sessionId, agent);
    if (!session.claudeSessionId || session.claudeSessionId === '-1')
      return {
        subagent,
        history: [],
        transcriptAvailable: false,
        transcriptError: 'Claude session is unavailable for this agent.',
      };
    try {
      const ref = await this.resolveTranscriptFile(sessionId);
      const path = ref.transcriptPath
        ? join(
            dirname(ref.transcriptPath),
            session.claudeSessionId,
            'subagents',
            `agent-${id}.jsonl`,
          )
        : null;
      let messages: HistoryMessage[] | undefined;
      let hasEarlier = false;
      let nativeWindow = false;
      let currentNativePage: string | undefined;
      let nextNativePage: string | undefined;
      let retention: 'partial' | undefined;
      if (path && !options.page) {
        try {
          const page = await this.childTranscripts.read(path, boundary, !!options.through);
          nativeWindow = true;
          hasEarlier = page.hasEarlier;
          messages = this.historyMessages(page.records);
          const first = page.records[0];
          if (typeof first?.parentAgentId === 'string')
            subagent.parentAgentId = first.parentAgentId;
          const cwd = page.records.find(
            (record) => typeof record.cwd === 'string',
          )?.cwd;
          if (typeof cwd === 'string') subagent.worktreePath = cwd;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
      if (!messages) {
        const dir = session.transcriptWorktreePath ?? session.worktreePath;
        if (options.paged) {
          if (boundary) throw new Error('The previous native transcript is no longer available.');
          ({ messages, currentNativePage, nextNativePage } = await this.sdkChildHistory.read(session.claudeSessionId, id, dir, options.page));
        } else {
          // Keep the first-message window used by existing API consumers.
          messages = await getSubagentMessages(session.claudeSessionId, id, { dir, limit: SDK_CHILD_PAGE_SIZE + 1 });
          if (messages.length > SDK_CHILD_PAGE_SIZE) {
            retention = 'partial';
            messages = messages.slice(0, SDK_CHILD_PAGE_SIZE);
          }
        }
      }
      const history = this.normalizeHistory(
        messages,
        await this.getInteractionSummaryMap(sessionId),
        true,
      ).map((item) => ({
        ...item,
        parentToolUseId:
          item.parentToolUseId === subagent.parentToolUseId
            ? undefined
            : item.parentToolUseId,
      }));
      if (!subagent.prompt && !hasEarlier && !nextNativePage)
        subagent.prompt = history.find((item) => item.kind === 'user')?.content;
      return {
        subagent,
        history,
        ...(history.length
          ? {}
          : {
              transcriptState:
                subagent.status === 'started'
                  ? ('starting' as const)
                  : ('unavailable' as const),
            }),
        hasEarlier,
        ...(currentNativePage ? { currentNativePage, nextNativePage } : {}),
        ...(retention ? { retention } : {}),
        ...(nativeWindow ? { nativeWindow: true as const } : {}),
        transcriptAvailable: Boolean(history.length),
        ...(history.length
          ? {}
          : {
              transcriptError:
                subagent.status === 'started'
                  ? 'Waiting for the first agent message…'
                  : 'No retained messages for this agent.',
            }),
      };
    } catch (error) {
      this.logger.warn(
        `Claude child history session=${sessionId} agent=${id}: ${String(error)}`,
      );
      return {
        subagent,
        history: [],
        transcriptAvailable: false,
        transcriptState: 'error',
        transcriptError:
          'Could not read this agent’s transcript. Retry to reconnect.',
      };
    }
  }

  private withSubagentControls(
    sessionId: number,
    agent: ClaudeSubagentState,
  ): ClaudeSubagentState {
    const runtime = this.sessionRuntimes.get(sessionId);
    const live =
      agent.status === 'started' && Boolean(runtime) && !agent.stoppedByUser;
    return {
      ...agent,
      canStop: live && Boolean(agent.taskId) && Boolean(runtime?.canStopTask),
      canBackground:
        live &&
        agent.isBackgrounded === false &&
        Boolean(agent.parentToolUseId) &&
        Boolean(runtime?.canBackgroundTasks),
      canFollowUp:
        Boolean(runtime) &&
        !agent.stoppedByUser &&
        !['Explore', 'Plan'].includes(agent.agentType),
    };
  }

  async stopSubagent(sessionId: number, agentId: string): Promise<void> {
    const state = this.ensureRuntimeState(sessionId);
    const agent = state.subagents.find((item) => item.agentId === agentId);
    const runtime = this.sessionRuntimes.get(sessionId);
    if (
      !agent ||
      !runtime ||
      !this.withSubagentControls(sessionId, agent).canStop
    )
      throw new ConflictException('This agent is no longer available to stop.');
    await this.stopBackgroundTask(sessionId, agent.taskId!);
  }

  async stopBackgroundTask(sessionId: number, taskId: string): Promise<void> {
    const key = `${sessionId}:stop:${taskId}`;
    const pending = this.taskControls.get(key);
    if (pending) return pending;
    const state = this.ensureRuntimeState(sessionId);
    const task = state.tasks.find((item) => item.taskId === taskId);
    const runtime = this.sessionRuntimes.get(sessionId);
    if (
      !task ||
      !runtime?.canStopTask ||
      !isLiveClaudeTask(task) ||
      task.taskType === 'task_board'
    )
      throw new ConflictException('This task is no longer available to stop.');
    const control = (async () => {
      await runtime.stopTask(taskId);
      if (this.sessionRuntimes.get(sessionId) !== runtime) return;
      const current = state.subagents.find(
        (item) => item.taskId === taskId || item.agentId === taskId,
      );
      if (current)
        this.publishSubagent(sessionId, {
          ...current,
          stoppedByUser: true,
          canFollowUp: false,
          timestamp: new Date().toISOString(),
        });
    })();
    this.taskControls.set(key, control);
    try {
      await control;
    } finally {
      if (this.taskControls.get(key) === control) this.taskControls.delete(key);
    }
  }

  async backgroundSubagent(sessionId: number, agentId: string): Promise<void> {
    const state = this.ensureRuntimeState(sessionId);
    const agent = state.subagents.find((item) => item.agentId === agentId);
    const runtime = this.sessionRuntimes.get(sessionId);
    if (
      !agent ||
      !runtime ||
      !this.withSubagentControls(sessionId, agent).canBackground
    )
      throw new ConflictException(
        'This agent cannot be moved to the background.',
      );
    if (!(await runtime.backgroundTasks(agent.parentToolUseId!)))
      throw new ConflictException('The agent has already finished.');
  }

  private publishSubagent(
    sessionId: number,
    patch: ClaudeSubagentState,
  ): ClaudeSubagentState {
    const state = this.ensureRuntimeState(sessionId);
    const subagent = mergeClaudeSubagent(
      state.subagents.find((item) => item.agentId === patch.agentId),
      patch,
    );
    state.subagents = retainClaudeTasks(
      [
        subagent,
        ...state.subagents.filter((item) => item.agentId !== patch.agentId),
      ],
      (item) => item.status === 'started',
    );
    this.emitEvent({
      type: 'subagent_lifecycle',
      payload: {
        sessionId,
        subagent: this.withSubagentControls(sessionId, subagent),
      },
    });
    return subagent;
  }

  async getSnapshot(sessionId: number): Promise<ClaudeSessionSnapshotPayload> {
    const [history, runtimeState] = await Promise.all([
      this.getHistory(sessionId),
      this.getRuntimeState(sessionId),
    ]);

    return {
      ...runtimeState,
      history,
    };
  }

  async resolveTranscriptFile(
    sessionId: number,
    claudeSessionIdOverride?: string | null,
  ): Promise<ClaudeTranscriptFileRef> {
    const session = await this.sessionsService.findOne(sessionId);
    const storedClaudeSessionId =
      session.claudeSessionId && session.claudeSessionId !== '-1'
        ? session.claudeSessionId
        : null;
    const override =
      typeof claudeSessionIdOverride === 'string'
        ? claudeSessionIdOverride.trim()
        : null;
    const claudeSessionId =
      override && override !== '-1' ? override : storedClaudeSessionId;

    return {
      sessionId,
      worktreePath: session.worktreePath,
      claudeSessionId,
      transcriptPath: claudeSessionId
        ? await this.findTranscriptPath(
            session.transcriptWorktreePath ?? session.worktreePath,
            claudeSessionId,
          )
        : null,
    };
  }

  async normalizeTranscriptRecordsForSession(
    sessionId: number,
    records: ClaudeTranscriptRecord[],
  ): Promise<ClaudeTranscriptItem[]> {
    const interactionsByToolUseId =
      await this.getInteractionSummaryMap(sessionId);
    return this.normalizeTranscriptRecords(records, interactionsByToolUseId);
  }

  async openTerminalFallback(sessionId: number) {
    return this.terminalService.startSession(sessionId);
  }

  async cleanupSession(sessionId: number): Promise<void> {
    this.turnChanges?.cancelSession(sessionId);
    this.invalidatedSessions.add(sessionId);
    this.sessionGenerations.set(
      sessionId,
      (this.sessionGenerations.get(sessionId) ?? 0) + 1,
    );
    const pendingCreation = this.sessionRuntimeCreateInFlight.get(sessionId);
    const pendingPrewarm = this.prewarmInFlight.get(sessionId);
    this.cancelMcpAuthFlowsForSession(sessionId);
    this.initializingRuns.delete(sessionId);
    this.pendingInterrupts.delete(sessionId);
    const run = this.activeRuns.get(sessionId);
    if (run) {
      await this.requestRunTeardown(sessionId, run, {
        invalidateSession: true,
      });
      await run.completionPromise.catch(() => undefined);
    }
    const state = this.runtimeStates.get(sessionId);
    if (state) {
      state.pendingUserInputRequest = null;
      for (const requestId of state.userInputRequests.keys())
        this.settleUserInput(sessionId, state, requestId, { action: 'cancel' });
    }
    const runtime = this.sessionRuntimes.get(sessionId);
    if (runtime) {
      await runtime.close();
      this.sessionRuntimes.delete(sessionId);
    }
    await pendingCreation?.catch(() => undefined);
    await pendingPrewarm?.catch(() => undefined);
    this.sessionRuntimeCreateInFlight.delete(sessionId);
    this.activeRuns.delete(sessionId);
    this.runtimeStates.delete(sessionId);
    this.childDiscovery.delete(sessionId);
    this.prewarmInFlight.delete(sessionId);
    this.lastPrewarmAt.delete(sessionId);
    this.claudeHooksService.clearStatus(sessionId);
  }

  reactivateSession(sessionId: number): void {
    this.invalidatedSessions.delete(sessionId);
    this.claudeHooksService.reactivateSession(sessionId);
  }

  async rewindConversation(
    sessionId: number,
    messageId: string,
  ): Promise<ClaudeTranscriptItem[]> {
    const trimmedMessageId = messageId.trim();
    if (!trimmedMessageId) {
      throw new BadRequestException('A messageId is required.');
    }

    if (this.rewinding.has(sessionId))
      throw new ConflictException('A Claude message edit is already in progress.');
    const current = this.runtimeStates.get(sessionId);
    if (this.activeRuns.has(sessionId) || this.initializingRuns.has(sessionId) || this.isBackgroundWorkLive(sessionId)) {
      throw new ConflictException(
        'Cannot edit a message while Claude is actively running.',
      );
    }
    if (current && (current.pendingPrompts.length || this.queuedDispatches.current(current).length))
      throw new ConflictException('Resolve queued messages before editing.');
    this.rewinding.add(sessionId);
    try {
      return await this.rewindIdleConversation(sessionId, trimmedMessageId);
    } finally {
      this.rewinding.delete(sessionId);
    }
  }

  private async rewindIdleConversation(sessionId: number, messageId: string): Promise<ClaudeTranscriptItem[]> {
    const generation = this.sessionGenerations.get(sessionId);
    const session = await this.sessionsService.findOne(sessionId);
    if (!session.claudeSessionId || session.claudeSessionId === '-1') {
      throw new NotFoundException('Claude session not found.');
    }

    // A prewarmed query retains the old resume ID. Let its startup finish
    // before replacing it, and prevent new queries from starting during the edit.
    await this.prewarmInFlight.get(sessionId);
    await this.sessionRuntimeCreateInFlight.get(sessionId)?.catch(() => undefined);
    const dir = session.transcriptWorktreePath ?? session.worktreePath;
    const transcriptPath = await this.findTranscriptPath(dir, session.claudeSessionId);

    if (!transcriptPath) {
      throw new NotFoundException('Claude transcript not found.');
    }

    const all = await this.loadTranscriptRecords(transcriptPath);
    const records = this.selectActiveTranscriptRecords(all);
    const targetIndex = records.findIndex(
      (record) => record.uuid === messageId && record.type === 'user' &&
        !!this.extractUserTextFromTranscriptRecord(record)?.trim(),
    );

    if (targetIndex === -1) {
      if (
        all.some((record) => record.uuid === messageId && record.type !== 'user')
      ) {
        throw new BadRequestException('Only user messages can be edited.');
      }
      throw new NotFoundException('Message not found in Claude transcript.');
    }

    // The SDK copies through an inclusive UUID. Fork the prefix and keep the
    // original transcript intact, including its file history.
    const upToMessageId = this.findPreviousTranscriptMessageId(records, targetIndex);
    const rewound = upToMessageId ? await forkSession(session.claudeSessionId, { dir, upToMessageId, title: session.name ?? undefined }) : null;
    if (upToMessageId && (!rewound?.sessionId || rewound.sessionId === session.claudeSessionId))
      throw new Error('Claude did not create the edited conversation.');

    const existingRuntime = this.sessionRuntimes.get(sessionId);
    if (existingRuntime) {
      this.sessionRuntimes.delete(sessionId);
      await existingRuntime.close();
    }
    if (this.sessionGenerations.get(sessionId) !== generation)
      throw new ConflictException('The session closed while the message was being edited.');
    const timestamp = records[targetIndex].timestamp;
    this.sessionsService.replaceEditedConversation(sessionId, 'claude', session.claudeSessionId,
      rewound?.sessionId ?? '-1', typeof timestamp === 'string' ? timestamp : undefined);

    const state = this.ensureSessionState(sessionId, session);
    state.claudeSessionId = rewound?.sessionId ?? null;
    state.lastHistoryItemCount = null;
    state.lastHistorySource = null;
    this.resetEphemeralRuntimeState(state);
    state.queuePaused = false;
    state.contextUsage = null;
    state.tasks = [];
    state.taskLifecycle = [];
    state.subagents = [];
    this.emitEvent({ type: 'conversation_rewound', payload: { sessionId } });
    this.emitRunState(sessionId);
    this.emitEvent({ type: 'complete', payload: { sessionId } });
    void this.claudeHooksService.updateStatus(sessionId, 'idle', {
      markCompletion: false,
    });

    return this.getHistory(sessionId);
  }

  async forkConversation(
    request: AgentForkConversationRequest,
  ): Promise<AgentForkConversationResult> {
    const anchorMessageId = request.anchorMessageId?.trim() ?? '';
    const anchorToolUseId = request.anchorToolUseId?.trim() ?? '';
    if (!anchorMessageId && !anchorToolUseId) {
      throw new BadRequestException('A messageId or toolUseId is required.');
    }

    const session = await this.sessionsService.findOne(request.parentSessionId);
    if (!session.claudeSessionId || session.claudeSessionId === '-1') {
      throw new NotFoundException('Claude session not found.');
    }

    const transcriptPath = await this.findTranscriptPath(
      session.transcriptWorktreePath ?? session.worktreePath,
      session.claudeSessionId,
    );
    if (!transcriptPath) {
      throw new NotFoundException('Claude transcript not found.');
    }

    const records = await this.loadTranscriptRecords(transcriptPath);
    const targetIndex = anchorToolUseId
      ? this.findAssistantTranscriptIndexForToolUse(records, anchorToolUseId)
      : records.findIndex(
          (record) =>
            record.type === request.anchorMessageKind &&
            typeof record.uuid === 'string' &&
            record.uuid === anchorMessageId,
        );

    if (targetIndex === -1) {
      if (anchorToolUseId) {
        throw new NotFoundException('Tool use not found in Claude transcript.');
      }
      const hasMessage = records.some(
        (record) =>
          typeof record.uuid === 'string' && record.uuid === anchorMessageId,
      );
      if (hasMessage) {
        throw new BadRequestException(
          'Fork anchor kind does not match the transcript message.',
        );
      }
      throw new NotFoundException('Message not found in Claude transcript.');
    }

    const target = records[targetIndex];
    const targetMessageId =
      typeof target.uuid === 'string' && target.uuid ? target.uuid : '';
    const targetKind =
      target.type === 'user' || target.type === 'assistant'
        ? target.type
        : request.anchorMessageKind;
    const anchorExcerpt =
      targetKind === 'user'
        ? this.extractUserTextFromTranscriptRecord(target)
        : this.extractAssistantTextFromTranscriptRecord(target);
    const draft =
      targetKind === 'user'
        ? this.extractUserTextFromTranscriptRecord(target)
        : null;
    const upToMessageId =
      targetKind === 'assistant'
        ? targetMessageId
        : this.findPreviousTranscriptMessageId(records, targetIndex);

    if (!upToMessageId) {
      return {
        providerSessionId: null,
        draft,
        anchorExcerpt,
      };
    }

    const result = await forkSession(session.claudeSessionId, {
      dir: session.transcriptWorktreePath ?? session.worktreePath,
      upToMessageId,
      title: request.childSessionName,
    });

    return {
      providerSessionId: result.sessionId,
      draft,
      anchorExcerpt,
    };
  }

  async setSelectedModel(
    sessionId: number,
    model: string | null,
  ): Promise<ClaudeRuntimeStatePayload> {
    const generation = this.sessionGenerations.get(sessionId);
    const previous = this.modelChanges.get(sessionId) ?? Promise.resolve();
    const change = previous.catch(() => undefined).then(() =>
      this.applySelectedModel(sessionId, model, generation),
    );
    this.modelChanges.set(sessionId, change);
    try {
      return await change;
    } finally {
      if (this.modelChanges.get(sessionId) === change) {
        this.modelChanges.delete(sessionId);
      }
    }
  }

  private async applySelectedModel(
    sessionId: number,
    model: string | null,
    generation: number | undefined,
  ): Promise<ClaudeRuntimeStatePayload> {
    const session = await this.sessionsService.findOne(sessionId);
    const creating = this.sessionRuntimeCreateInFlight.get(sessionId);
    if (creating) await creating.catch(() => undefined);
    const assertCurrent = () => {
      if (
        this.invalidatedSessions.has(sessionId) ||
        this.sessionGenerations.get(sessionId) !== generation
      ) {
        throw new ConflictException(
          'This session was closed. Reopen its task before continuing.',
        );
      }
    };
    assertCurrent();
    const state = this.ensureSessionState(sessionId, session);
    const runtime = this.sessionRuntimes.get(sessionId);
    const previousModel = runtime?.model;
    if (runtime) await runtime.setModel(model ?? undefined);
    try {
      assertCurrent();
      await this.sessionsService.updateClaudeModelSelection(sessionId, model);
    } catch (error) {
      if (runtime && this.sessionRuntimes.get(sessionId) === runtime) {
        await runtime.setModel(previousModel).catch((rollbackError) => {
          this.logger.warn(
            `Claude model rollback failed session=${sessionId}: ${String(rollbackError)}`,
          );
        });
      }
      throw error;
    }
    state.modelSelection = { model };
    state.selectedModel = model;
    if (runtime && this.sessionRuntimes.get(sessionId) === runtime) {
      // Context/model discovery is optional UI metadata. Publish the accepted
      // selection immediately rather than holding the picker on a CLI probe.
      void this.refreshRuntimeMetadata(sessionId, {
        force: true,
        reason: 'model_change',
      }).catch((error) => {
        this.logger.debug(
          `Model metadata refresh failed session=${sessionId}: ${String(error)}`,
        );
      });
    }

    this.emitRunState(sessionId);

    return this.toRuntimeStatePayload(sessionId, state);
  }

  nativeAppLaunchPolicy(sessionId: number): import('../agent-runtime/agent-runtime.types.js').NativeAppLaunchPolicy {
    const state = this.runtimeStates.get(sessionId);
    if (state?.planMode) return 'plan';
    if (state?.selectedPermissionMode !== 'bypassPermissions') return 'request';
    return this.sessionRuntimes.get(sessionId)?.canLaunchNativeApp ? 'launch' : 'request';
  }

  async setPermissionMode(
    sessionId: number,
    mode: ClaudePermissionMode | null,
  ): Promise<ClaudeRuntimeStatePayload> {
    const session = await this.sessionsService.findOne(sessionId);
    const state = this.ensureSessionState(sessionId, session);
    const normalized = this.normalizePermissionModeSelection(
      mode,
      state.selectedPermissionMode,
    );
    state.selectedPermissionMode = normalized.permissionMode;
    if (normalized.planMode !== undefined) {
      state.planMode = normalized.planMode;
    }

    if (state.sessionMetadata && state.selectedPermissionMode) {
      state.sessionMetadata = {
        ...state.sessionMetadata,
        permissionMode: state.selectedPermissionMode,
      };
    }

    const runtime = this.sessionRuntimes.get(sessionId);
    if (runtime) {
      await runtime.setPermissionMode(
        this.effectivePermissionMode(state) as PermissionMode,
      );
      this.emitRunState(sessionId);
    }

    return this.toRuntimeStatePayload(sessionId, state);
  }

  async setPlanMode(
    sessionId: number,
    enabled: boolean,
  ): Promise<ClaudeRuntimeStatePayload> {
    const session = await this.sessionsService.findOne(sessionId);
    const state = this.ensureSessionState(sessionId, session);
    state.planMode = enabled;

    const runtime = this.sessionRuntimes.get(sessionId);
    if (runtime) {
      await runtime.setPermissionMode(
        this.effectivePermissionMode(state) as PermissionMode,
      );
    }

    this.emitRunState(sessionId);
    return this.toRuntimeStatePayload(sessionId, state);
  }

  /**
   * Apply a meta-agent autonomy mandate to a session's runtime state, keeping the
   * permission/plan-mode state coherent for the panel and any live runtime. The
   * autonomy itself is persisted on the session row by the missions service; this
   * mirrors it into the in-memory runtime policy.
   */
  async setAgentAutonomy(
    sessionId: number,
    mode: string,
  ): Promise<ClaudeRuntimeStatePayload> {
    const session = await this.sessionsService.findOne(sessionId);
    const state = this.ensureSessionState(sessionId, session);
    const normalized = normalizeAutonomyMode(mode);
    const policy = permissionModeForAutonomy(normalized);
    state.surface = 'agent';
    state.agentAutonomyMode = normalized;
    state.selectedPermissionMode = policy.permissionMode;
    state.planMode = policy.planMode;

    const runtime = this.sessionRuntimes.get(sessionId);
    if (runtime) {
      await runtime.setPermissionMode(
        this.effectivePermissionMode(state) as PermissionMode,
      );
      // An idle runtime baked the old policy into its query options — rebuild it
      // so the next turn launches with the new autonomy.
      this.restartIdleRuntimeForOptionChange(sessionId);
    }

    this.emitRunState(sessionId);
    return this.toRuntimeStatePayload(sessionId, state);
  }

  private normalizePermissionModeSelection(
    mode: ClaudePermissionMode | null,
    current: ClaudePermissionMode | null,
  ): { permissionMode: ClaudePermissionMode | null; planMode?: boolean } {
    if (mode === 'plan') {
      return {
        permissionMode: this.normalizeStoredPermissionMode(current),
        planMode: true,
      };
    }
    if (mode === 'planBypass') {
      return { permissionMode: 'bypassPermissions', planMode: true };
    }
    return { permissionMode: mode };
  }

  private normalizeStoredPermissionMode(
    mode: ClaudePermissionMode | null,
  ): ClaudePermissionMode {
    return mode && mode !== 'plan' && mode !== 'planBypass' ? mode : 'auto';
  }

  private effectivePermissionMode(state: RuntimeState): ClaudePermissionMode {
    return state.planMode
      ? 'plan'
      : this.normalizeStoredPermissionMode(state.selectedPermissionMode);
  }

  async setReasoningEffort(
    sessionId: number,
    effort: ClaudeReasoningEffort | null,
  ): Promise<ClaudeRuntimeStatePayload> {
    const session = await this.sessionsService.findOne(sessionId);
    const state = this.ensureSessionState(sessionId, session);
    if (session.agentSelection?.provider === 'claude')
      this.sessionsService.updateSessionAgentSelection(sessionId, 'claude', { reasoningEffort: effort });
    state.reasoningEffort = effort;
    this.restartIdleRuntimeForOptionChange(sessionId);
    this.emitRunState(sessionId);
    return this.toRuntimeStatePayload(sessionId, state);
  }

  async setFastMode(
    sessionId: number,
    enabled: boolean,
  ): Promise<ClaudeRuntimeStatePayload> {
    const session = await this.sessionsService.findOne(sessionId);
    const state = this.ensureSessionState(sessionId, session);
    state.fastMode = enabled;
    if (state.sessionMetadata) {
      state.sessionMetadata = {
        ...state.sessionMetadata,
        fastModeState: enabled ? 'on' : 'off',
      };
    }
    this.restartIdleRuntimeForOptionChange(sessionId);
    this.emitRunState(sessionId);
    return this.toRuntimeStatePayload(sessionId, state);
  }

  async getAutocompleteItems(
    sessionId: number,
  ): Promise<ClaudeAutocompleteItem[]> {
    const session = await this.sessionsService.findOne(sessionId);
    const state = this.ensureSessionState(sessionId, session);
    const [commandItems, claudeSkillItems, externalSkillItems] =
      await Promise.all([
        this.collectCommandItems(session.worktreePath),
        this.collectClaudeSkillItems(session.worktreePath),
        this.collectExternalSkillItems(session.worktreePath),
      ]);

    const runtime = this.sessionRuntimes.get(sessionId);
    const agents =
      runtime?.warmState === 'warm'
        ? await runtime.supportedAgents().catch(() => [])
        : [];
    const agentItems: ClaudeAutocompleteItem[] = agents.map((agent) => ({
      id: `runtime:agent:${agent.name}`,
      kind: 'agent',
      trigger: '@',
      label: agent.name,
      insertText: `Use the ${agent.name} agent to `,
      description: agent.description,
      detail: agent.model
        ? `Model: ${agent.model}`
        : 'Inherits the configured model',
      source: 'runtime',
    }));
    const runtimeItems = this.collectRuntimeAutocompleteItems(state);
    const baseCommandItems = runtimeItems.some(
      (item) => item.kind === 'command',
    )
      ? [...runtimeItems, ...BUILTIN_COMMANDS]
      : BUILTIN_COMMANDS;

    const sourceRank: Record<ClaudeAutocompleteItem['source'], number> = {
      builtin: 0,
      runtime: 1,
      project: 2,
      user: 3,
    };
    const kindRank: Record<ClaudeAutocompleteItem['kind'], number> = {
      command: 0,
      skill: 1,
      agent: 2,
    };

    const seen = new Set<string>();
    const items = [
      ...baseCommandItems,
      ...commandItems,
      ...claudeSkillItems,
      ...externalSkillItems,
      ...agentItems,
    ].filter((item) => {
      const key = `${item.trigger}:${item.label}`;
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });

    return items.sort((left, right) => {
      const kindDelta = kindRank[left.kind] - kindRank[right.kind];
      if (kindDelta !== 0) return kindDelta;
      const sourceDelta = sourceRank[left.source] - sourceRank[right.source];
      if (sourceDelta !== 0) return sourceDelta;
      return left.label.localeCompare(right.label);
    });
  }

  async getComposerCommands(sessionId: number, signal: AbortSignal): Promise<ClaudeAutocompleteItem[]> {
    await this.prewarmSession(sessionId);
    signal.throwIfAborted();
    const native = await this.sessionRuntimes.get(sessionId)?.supportedCommands().catch(() => undefined);
    const metadata = this.runtimeStates.get(sessionId)?.sessionMetadata;
    const { worktreePath } = await this.sessionsService.findOne(sessionId);
    const config = process.env['CLAUDE_CONFIG_DIR']?.trim() || join(homedir(), '.claude');
    const roots = [join(config, 'skills'), join(worktreePath, '.claude', 'skills')];
    const descriptions = new Map<string, string>();
    for (const root of roots) {
      signal.throwIfAborted();
      const directory = await opendir(root).catch(() => undefined);
      if (!directory) continue;
      let visited = 0;
      for await (const entry of directory) {
        signal.throwIfAborted();
        if (++visited > 1024) break;
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        const path = join(root, entry.name, 'SKILL.md');
        if (!(await stat(path).catch(() => undefined))?.isFile()) continue;
        const file = await open(path, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK).catch(() => undefined);
        if (!file) continue;
        try {
          if (!(await file.stat()).isFile()) continue;
          const bytes = Buffer.alloc(8192);
          const { bytesRead } = await file.read(bytes);
          const { frontmatter } = this.parseFrontmatter(bytes.toString('utf8', 0, bytesRead));
          const description = frontmatter['description'] || frontmatter['when_to_use'];
          if (description && frontmatter['user-invocable']?.toLowerCase() !== 'false')
            descriptions.set(entry.name, description);
          else descriptions.delete(entry.name);
        } catch {
          // A skill can disappear while the directory is being read.
        } finally {
          await file.close();
        }
      }
    }
    // The SDK catalogue applies the current settings and includes plugins and
    // bundled skills. Before initialization, offer installed local skills.
    const skills = new Set(metadata?.skills ?? descriptions.keys());
    if (native?.length) {
      // When both rows have the same name, Claude dispatches the built-in.
      const builtins = new Set(native.filter(command => command.builtin).map(command => command.name));
      return native.filter(command => command.builtin || !builtins.has(command.name)).map(command => ({
        id: command.name, kind: skills.has(command.name) ? 'skill' : 'command',
        trigger: '/', label: `/${command.name}`, insertText: `/${command.name}`,
        description: command.description, source: 'runtime',
      }));
    }
    return Array.from(skills, name => ({
      id: name, kind: 'skill', trigger: '/', label: `/${name}`, insertText: `/${name}`,
      description: descriptions.get(name) ?? 'Claude Code skill', source: 'runtime',
    }));
  }

  private collectRuntimeAutocompleteItems(
    state: RuntimeState,
  ): ClaudeAutocompleteItem[] {
    const metadata = state.sessionMetadata;
    if (!metadata) {
      return [];
    }

    const commandItems = metadata.slashCommands.map((command) => {
      const normalized = command.startsWith('/') ? command : `/${command}`;
      return {
        id: `runtime:command:${normalized}`,
        kind: 'command' as const,
        trigger: '/' as const,
        label: normalized,
        insertText: `${normalized} `,
        description: 'Available in the active Claude Code session',
        detail: 'Runtime command',
        source: 'runtime' as const,
      };
    });

    const skillItems = metadata.skills.flatMap((skill) => {
      const normalized = skill.replace(/^[/$]+/, '');
      if (!normalized) {
        return [];
      }
      return [
        {
          id: `runtime:skill:slash:${normalized}`,
          kind: 'skill' as const,
          trigger: '/' as const,
          label: `/${normalized}`,
          insertText: `/${normalized} `,
          description: 'Available in the active Claude Code session',
          detail: 'Runtime skill',
          source: 'runtime' as const,
        },
        {
          id: `runtime:skill:dollar:${normalized}`,
          kind: 'skill' as const,
          trigger: '$' as const,
          label: `$${normalized}`,
          insertText: `$${normalized} `,
          description: 'Available in the active Claude Code session',
          detail: 'Runtime skill',
          source: 'runtime' as const,
        },
      ];
    });

    return [...commandItems, ...skillItems];
  }

  private createCanUseTool(sessionId: number, state: RuntimeState): CanUseTool {
    const generation = this.sessionGenerations.get(sessionId) ?? 0;
    const current = () =>
      !this.invalidatedSessions.has(sessionId) &&
      this.runtimeStates.get(sessionId) === state &&
      generation === (this.sessionGenerations.get(sessionId) ?? 0);
    return async (toolName, input, options) => {
      if (!current() || options.signal?.aborted)
        return {
          behavior: 'deny',
          message: 'This Claude request is no longer active.',
        };
      // Meta-agent autonomy policy. Runs before the human-approval path so the
      // agent can operate elevenex within its mandate without prompting for every
      // safe call. Guarded to 'agent' sessions so normal sessions are unaffected.
      if (state.surface === 'agent') {
        const autonomy = normalizeAutonomyMode(state.agentAutonomyMode);
        const autoAllow =
          // Withdrawing one's own queued finish never needs a new approval.
          toolName === CANCEL_FINISH_TASK_TOOL ||
          // full → trust the agent end-to-end (also the bypassPermissions default,
          // but canUseTool can still fire for some tools, so allow explicitly).
          autonomy === 'full' ||
          // review → run setup + driving freely; only destructive elevenex tools
          // fall through to a human permission request below.
          (autonomy === 'review' &&
            isElevenexTool(toolName) &&
            !isDestructiveElevenexTool(toolName));
        if (autoAllow) {
          return {
            behavior: 'allow',
            updatedInput: input ?? {},
            toolUseID: options.toolUseID,
          } satisfies PermissionResult;
        }
        // Otherwise (destructive elevenex tool in review, plan mode, or a
        // non-elevenex tool) fall through to the normal human-approval path,
        // which raises a permission_request that surfaces in the agent panel.
      }

      const requestId = randomUUID();
      const canonicalTool = canonicalizeAgentTool(toolName, input);
      const activeRun = this.activeRuns.get(sessionId);
      const permissionBatch = activeRun?.permissionBatchesByToolUseId?.get(
        options.toolUseID,
      );
      const request: ClaudePermissionRequest = {
        requestId,
        toolUseId: options.toolUseID,
        toolName,
        providerToolName: toolName,
        toolKind: canonicalTool.toolKind,
        toolDisplayName: canonicalTool.toolDisplayName,
        input: canonicalTool.toolInput,
        providerInput: input,
        agentId: options.agentID,
        title: options.title,
        displayName: options.displayName,
        description: options.description,
        decisionReason: options.decisionReason,
        blockedPath: options.blockedPath,
        suggestions: options.suggestions ?? undefined,
        suppressAlwaysAllowRule: options.suppressAlwaysAllowRule,
        batch: permissionBatch?.items,
        createdAt: new Date().toISOString(),
      };

      const decisionContext = permissionBatch?.decision
        ? {
            decision: permissionBatch.decision,
            suggestions: options.suggestions,
          }
        : await new Promise<{
            decision: PermissionDecision;
            suggestions?: PermissionUpdate[];
          }>((resolve) => {
            // Being asked to authorize a tool call is itself proof the runtime is
            // live and mid-turn — including a resumed `run_in_background` agent
            // whose wake-up hasn't reached reconcileBackgroundResume yet, or a
            // turn that this session's own finishRun already retired from
            // activeRuns moments before this RPC arrived. Attach it to a freshly
            // registered run instead of auto-denying on nobody's behalf.
            const run = this.permissionOwner(sessionId, state, options.agentID);
            if (!run) {
              resolve({
                decision: {
                  behavior: 'deny',
                  message: 'Session no longer active',
                },
              });
              return;
            }

            const settle = (decision: PermissionDecision) => {
              options.signal?.removeEventListener('abort', abort);
              resolve({ decision, suggestions: options.suggestions });
            };
            const abort = () =>
              settle({
                behavior: 'deny',
                message: 'Permission request cancelled.',
              });
            if (options.signal?.aborted) {
              abort();
              return;
            }
            options.signal?.addEventListener('abort', abort, { once: true });
            run.permissionRequests.set(requestId, {
              request,
              resolve: settle,
              suggestions: options.suggestions,
            });
            if (options.agentID) {
              const agent = state.subagents.find(
                (item) => item.agentId === options.agentID,
              );
              this.publishSubagent(sessionId, {
                agentId: options.agentID,
                agentType: agent?.agentType ?? 'agent',
                ...agent,
                status: 'started',
                executionStatus: 'waiting',
                timestamp: new Date().toISOString(),
              });
            }
            // Repeated parallel MCP calls share one visible approval. The
            // remaining callbacks either wait here too (SDKs that dispatch them
            // concurrently) or consume the cached one-shot decision below (SDKs
            // that ask immediately before executing each call).
            if (!permissionBatch?.primaryRequestId) {
              if (permissionBatch) permissionBatch.primaryRequestId = requestId;
              run.permissionRequestOrder.push(requestId);
            }
            this.promoteNextPendingPermissionRequest(sessionId, state, run);
          });

      if (!current())
        return {
          behavior: 'deny',
          message: 'This Claude session was replaced.',
        };
      const run = this.permissionOwner(sessionId, state, options.agentID);
      state.permissionRequests.delete(requestId);
      run?.permissionRequests.delete(requestId);
      state.permissionRequestOrder = state.permissionRequestOrder.filter(
        (id) => id !== requestId,
      );
      if (run) {
        run.permissionRequestOrder = state.permissionRequestOrder =
          run.permissionRequestOrder.filter(
            (queuedRequestId) => queuedRequestId !== requestId,
          );
      }
      this.emitEvent({
        type: 'permission_resolved',
        payload: {
          sessionId,
          requestId,
          toolUseId: request.toolUseId,
          decision:
            decisionContext.decision.behavior === 'allow'
              ? decisionContext.decision.remember
                ? 'approved_always'
                : 'approved'
              : 'denied',
          interaction: await this.recordInteractionSummary(
            sessionId,
            request,
            decisionContext.decision,
          ),
        },
      });
      if (options.agentID) {
        const agent = state.subagents.find(
          (item) => item.agentId === options.agentID,
        );
        if (agent?.status === 'started' && agent.executionStatus === 'waiting')
          this.publishSubagent(sessionId, {
            ...agent,
            executionStatus: 'running',
            timestamp: new Date().toISOString(),
          });
      }
      if (run && !run.interruptRequested) {
        this.promoteNextPendingPermissionRequest(sessionId, state, run);
      } else if (state.pendingPermissionRequest) {
        state.pendingPermissionRequest = null;
        this.emitRunState(sessionId);
      }

      if (decisionContext.decision.behavior === 'allow') {
        return {
          behavior: 'allow',
          updatedInput: {
            ...(input ?? {}),
            ...(decisionContext.decision.content ?? {}),
          },
          updatedPermissions:
            decisionContext.decision.remember &&
            decisionContext.suggestions?.length
              ? decisionContext.suggestions
              : undefined,
          toolUseID: options.toolUseID,
        } satisfies PermissionResult;
      }

      return {
        behavior: 'deny',
        message:
          decisionContext.decision.message ?? 'User denied tool execution',
        toolUseID: options.toolUseID,
      } satisfies PermissionResult;
    };
  }

  private createOnElicitation(
    sessionId: number,
    state: RuntimeState,
  ): OnElicitation {
    return async (request, { signal }) => {
      if (signal.aborted) return { action: 'cancel' };
      const requestId = randomUUID();
      const decision = claudeElicitationDecision(request);
      const pendingRequest: ClaudeUserInputRequest = {
        requestId,
        serverName: request.serverName,
        message: request.message,
        ...(decision ? { decision } : {}),
        mode: request.mode,
        url: request.url,
        elicitationId: request.elicitationId,
        requestedSchema: request.requestedSchema,
        title: request.title,
        displayName: request.displayName,
        description: request.description,
        createdAt: new Date().toISOString(),
      };

      return new Promise<ElicitationResult>((resolve) => {
        // See createCanUseTool: an elicitation RPC is itself proof the
        // runtime is live and mid-turn, so attach it to a freshly registered
        // run rather than auto-declining just because activeRuns hasn't
        // caught up with a resumed or just-finished turn.
        const run = this.ensureActiveRunForCallback(sessionId, state);
        if (signal.aborted) {
          resolve({ action: 'cancel' });
          return;
        }
        if (!run || run.interruptRequested) {
          resolve({ action: 'decline' });
          return;
        }

        const abort = () => this.settleUserInput(sessionId, state, requestId, { action: 'cancel' });
        state.userInputRequests = run.userInputRequests;
        state.userInputRequests.set(requestId, {
          request: pendingRequest,
          resolve: (response) => {
            signal.removeEventListener('abort', abort);
            resolve(response);
          },
        });
        signal.addEventListener('abort', abort, { once: true });
        if (!state.pendingUserInputRequest) {
          state.pendingUserInputRequest = pendingRequest;
          this.emitEvent({
            type: 'user_input_request',
            payload: { sessionId, request: pendingRequest },
          });
        }
        state.runPhase = 'waiting';
        state.sessionState = 'requires_action';
        this.emitRunState(sessionId);
        void this.claudeHooksService.updateStatus(sessionId, 'waiting', {
          markCompletion: false,
        });
      });
    };
  }

  /** True when the session has a warm Claude Code process ready to accept a turn. */
  isSessionWarm(sessionId: number): boolean {
    return this.sessionRuntimes.get(sessionId)?.warmState === 'warm';
  }

  async prewarmSession(sessionId: number): Promise<void> {
    if (
      this.invalidatedSessions.has(sessionId) ||
      this.activeRuns.has(sessionId) || this.rewinding.has(sessionId)
    ) {
      return;
    }

    const existingPrewarm = this.prewarmInFlight.get(sessionId);
    if (existingPrewarm) {
      return existingPrewarm;
    }

    const lastPrewarmAt = this.lastPrewarmAt.get(sessionId);
    if (
      lastPrewarmAt &&
      Date.now() - lastPrewarmAt < CLAUDE_PREWARM_COOLDOWN_MS
    ) {
      return;
    }

    const promise = (async () => {
      const session = await this.sessionsService.findOne(sessionId);
      if (session.status === 'archived' || this.activeRuns.has(sessionId)) {
        return;
      }

      const state = this.ensureSessionState(sessionId, session);
      const runtime = await this.ensureSessionRuntime(
        sessionId,
        session,
        state,
      );
      await runtime.ensureStarted('prewarm');
      void this.refreshClaudePlanUsage(sessionId);
      this.lastPrewarmAt.set(sessionId, Date.now());
      this.enforceIdleRuntimeLimit(sessionId);
    })()
      .catch((error) => {
        this.logger.debug(
          `Claude prewarm failed session=${sessionId}: ${String(error)}`,
        );
      })
      .finally(() => {
        this.prewarmInFlight.delete(sessionId);
      });

    this.prewarmInFlight.set(sessionId, promise);
    return promise;
  }

  private async ensureSessionRuntime(
    sessionId: number,
    session: AgentRuntimeSession,
    state: RuntimeState,
  ): Promise<ClaudeSessionRuntime> {
    // A cold runtime should start with the same model as the accepted picker
    // change. An already-building runtime is updated in place by that change.
    const modelChange = this.modelChanges.get(sessionId);
    if (modelChange) await modelChange.catch(() => undefined);
    const existing = this.sessionRuntimes.get(sessionId);
    if (existing) {
      // A level changed during a turn cannot rebuild the process until that
      // turn (and any background work) finishes. Apply it before reusing the
      // persistent query for the next prompt.
      if (
        (existing.reasoningEffort ?? null) === state.reasoningEffort ||
        !existing.isIdle ||
        this.isBackgroundWorkLive(sessionId)
      ) {
        return existing;
      }
      this.sessionRuntimes.delete(sessionId);
      await existing.close();
      const modelChangeWhileClosing = this.modelChanges.get(sessionId);
      if (modelChangeWhileClosing)
        await modelChangeWhileClosing.catch(() => undefined);
    }

    const inFlight = this.sessionRuntimeCreateInFlight.get(sessionId);
    if (inFlight) {
      return inFlight;
    }

    const promise = this.createSessionRuntime(
      sessionId,
      session,
      state,
    ).finally(() => {
      this.sessionRuntimeCreateInFlight.delete(sessionId);
    });
    this.sessionRuntimeCreateInFlight.set(sessionId, promise);
    return promise;
  }

  private async createSessionRuntime(
    sessionId: number,
    session: AgentRuntimeSession,
    state: RuntimeState,
  ): Promise<ClaudeSessionRuntime> {
    const existing = this.sessionRuntimes.get(sessionId);
    if (existing) {
      return existing;
    }

    // Record the surface + autonomy on the runtime state so the permission policy
    // (createCanUseTool) and system-prompt append (buildQueryOptions) can consult
    // them without re-fetching the session row.
    state.surface = session.surface ?? 'session';
    state.agentAutonomyMode = session.agentAutonomyMode ?? null;
    // Cached so an autonomous background run — which is registered synchronously
    // from the message pump and cannot await a session lookup — still resolves
    // relative edit paths for permission diff previews.
    state.worktreePath = session.worktreePath;

    await this.rebindTranscript(sessionId, session);
    const canUseTool = this.createCanUseTool(sessionId, state);
    const onElicitation = this.createOnElicitation(sessionId, state);
    const options = await this.buildQueryOptions(
      sessionId,
      session.worktreePath,
      session.claudeSessionId,
      state.modelSelection ? state.modelSelection.model : state.selectedModel,
      state.reasoningEffort,
      state.fastMode,
      state.selectedPermissionMode,
      state.planMode,
      canUseTool,
      onElicitation,
      state.surface,
      state.agentAutonomyMode,
      session.workspaceId,
    );
    if (this.invalidatedSessions.has(sessionId)) {
      throw new Error(`Session ${sessionId} was invalidated before startup`);
    }

    const runtime = new ClaudeSessionRuntime({
      sessionId,
      options,
      onMessage: async (message) => {
        await this.handleSdkMessage(sessionId, message);
        if (message.type === 'stream_event') {
          await flushIo();
        }
      },
      onFatal: (error) => this.handleRuntimeFatal(sessionId, error),
      onClosed: () => this.handleRuntimeClosed(sessionId, runtime),
      onWarmStateChange: (warmState) =>
        this.updateRuntimeWarmState(sessionId, state, runtime, warmState),
      prewarmIdleShutdownMs: CLAUDE_PREWARM_IDLE_SHUTDOWN_MS,
      postTurnIdleShutdownMs: CLAUDE_POST_TURN_IDLE_SHUTDOWN_MS,
      isBackgroundWorkActive: () => this.isBackgroundWorkLive(sessionId),
    });

    this.sessionRuntimes.set(sessionId, runtime);
    return runtime;
  }

  private handleRuntimeFatal(sessionId: number, error: unknown): void {
    if (this.invalidatedSessions.has(sessionId)) {
      return;
    }

    const state = this.ensureRuntimeState(sessionId);
    const run = this.activeRuns.get(sessionId);
    if (!run) {
      this.logger.debug(
        `Claude idle runtime stopped session=${sessionId}: ${String(error)}`,
      );
      return;
    }
    if (this.isIgnorableInterruptedRunError(error) && run.interruptRequested) {
      return;
    }

    const message = error instanceof Error ? error.message : String(error);
    state.lastError = message;
    state.runPhase = 'error';
    state.sessionState = 'idle';
    state.canInterrupt = false;
    this.emitEvent({ type: 'error', payload: { sessionId, message } });
    this.emitRunState(sessionId);
    void this.claudeHooksService.updateStatus(sessionId, 'idle', {
      markCompletion: false,
    });
  }

  private handleRuntimeClosed(
    sessionId: number,
    runtime: ClaudeSessionRuntime,
  ): void {
    const currentRuntime = this.sessionRuntimes.get(sessionId);
    if (currentRuntime && currentRuntime !== runtime) {
      return;
    }
    if (currentRuntime === runtime) {
      this.sessionRuntimes.delete(sessionId);
    }

    const state = this.runtimeStates.get(sessionId);
    if (!state || this.invalidatedSessions.has(sessionId)) {
      return;
    }
    // Background work executes inside the process that just went away, so it is
    // gone with it whether or not we ever saw its stop hooks. Clearing here is
    // what stops a crashed or evicted runtime from leaving the session pinned
    // as "background busy" forever, silently queueing every later prompt.
    this.clearAllBackgroundWork(sessionId, 'runtime_closed');
    for (const pending of state.permissionRequests.values())
      pending.resolve({ behavior: 'deny', message: 'Claude runtime closed.' });
    for (const pending of state.userInputRequests.values())
      pending.resolve({ action: 'cancel' });
    state.permissionRequests.clear();
    state.permissionRequestOrder = [];
    state.userInputRequests.clear();
    state.pendingPermissionRequest = null;
    state.pendingUserInputRequest = null;
    for (const task of state.tasks.filter(
      (task) => isLiveClaudeTask(task) && task.taskType !== 'task_board',
    )) {
      const ended = this.upsertTask(sessionId, {
        taskId: task.taskId,
        runId: task.runId,
        status: 'unavailable',
        updatedAt: new Date().toISOString(),
      });
      this.emitEvent({
        type: 'task_updated',
        payload: { sessionId, task: ended },
      });
    }
    state.backgroundSetAuthoritative = false;
    for (const agent of state.subagents.filter(
      (item) => item.status === 'started',
    ))
      this.publishSubagent(sessionId, {
        ...agent,
        status: 'stopped',
        executionStatus: 'unavailable',
        timestamp: new Date().toISOString(),
      });
    const backgroundRun = this.activeRuns.get(sessionId);
    if (backgroundRun?.isBackground) {
      this.logger.warn(
        `Claude background run lost its runtime session=${sessionId} run=${backgroundRun.runId}`,
      );
      this.finishRun(sessionId, false);
    }
    this.updateRuntimeWarmState(sessionId, state, runtime, 'cold');
    this.drainPendingPrompts(sessionId);
  }

  private updateRuntimeWarmState(
    sessionId: number,
    state: RuntimeState,
    runtime: ClaudeSessionRuntime,
    warmState: ClaudeRuntimeWarmState,
  ): void {
    state.warmState = warmState;
    state.lastWarmedAt =
      runtime.lastWarmedAtMs == null
        ? state.lastWarmedAt
        : new Date(runtime.lastWarmedAtMs).toISOString();
    this.emitEvent({
      type: 'runtime_warm_state',
      payload: {
        sessionId,
        warmState: state.warmState,
        lastWarmedAt: state.lastWarmedAt,
      },
    });
  }

  private enforceIdleRuntimeLimit(preferredSessionId?: number): void {
    const idleRuntimes = [...this.sessionRuntimes.entries()]
      .filter(([sessionId, runtime]) => {
        if (sessionId === preferredSessionId) return false;
        if (this.activeRuns.has(sessionId)) return false;
        // Evicting a runtime kills whatever is running inside it, so use the
        // generous signal here.
        if (this.isBackgroundWorkLive(sessionId)) return false;
        return runtime.isIdle && runtime.warmState !== 'closing';
      })
      .sort(([, left], [, right]) => {
        const leftUsed = left.lastUsedAtMs ?? 0;
        const rightUsed = right.lastUsedAtMs ?? 0;
        return leftUsed - rightUsed;
      });

    const allowedIdleRuntimes =
      preferredSessionId == null
        ? MAX_IDLE_CLAUDE_RUNTIMES
        : Math.max(0, MAX_IDLE_CLAUDE_RUNTIMES - 1);
    while (idleRuntimes.length > allowedIdleRuntimes) {
      const [sessionId, runtime] = idleRuntimes.shift()!;
      void runtime
        .close()
        .catch((error) => {
          this.logger.debug(
            `Claude idle runtime eviction failed session=${sessionId}: ${String(error)}`,
          );
        })
        .finally(() => {
          if (this.sessionRuntimes.get(sessionId) === runtime) {
            this.sessionRuntimes.delete(sessionId);
          }
        });
    }
  }

  async reloadMcpConfiguration(sessionId: number): Promise<void> {
    if (this.activeRuns.has(sessionId) || this.initializingRuns.has(sessionId) || this.sessionRuntimeCreateInFlight.has(sessionId) || this.isBackgroundWorkLive(sessionId))
      throw new ConflictException('Finish the current response and background tasks before reloading tools. Your configuration is saved.');
    const runtime = this.sessionRuntimes.get(sessionId);
    if (runtime) {
      this.sessionRuntimes.delete(sessionId);
      this.sessionRuntimeCreateInFlight.delete(sessionId);
      this.lastPrewarmAt.delete(sessionId);
      await runtime.close();
    }
    const state = this.runtimeStates.get(sessionId);
    if (state?.sessionMetadata) {
      state.sessionMetadata.mcpServers = [];
      state.sessionMetadata.tools = state.sessionMetadata.tools.filter(name => !name.startsWith('mcp__'));
    }
    if (state?.contextUsage) state.contextUsage.mcpTools = [];
    // The next prompt starts a runtime with the newly saved native configuration.
  }

  private restartIdleRuntimeForOptionChange(sessionId: number): void {
    const runtime = this.sessionRuntimes.get(sessionId);
    if (
      !runtime ||
      !runtime.isIdle ||
      this.activeRuns.has(sessionId) ||
      // Restarting tears the process down, so use the generous signal.
      this.isBackgroundWorkLive(sessionId)
    ) {
      return;
    }

    this.sessionRuntimes.delete(sessionId);
    this.sessionRuntimeCreateInFlight.delete(sessionId);
    this.lastPrewarmAt.delete(sessionId);
    void runtime.close().catch((error) => {
      this.logger.debug(
        `Claude idle runtime close failed during option change session=${sessionId}: ${String(error)}`,
      );
    });
    void this.prewarmSession(sessionId);
  }

  /** Return when accepted, while the persistent runtime owns turn completion. */
  async submitPrompt(
    sessionId: number,
    prompt: string,
    titlePrompt?: string,
    images?: ClaudeImageInput[],
    options: AgentPromptOptions = {},
  ): Promise<void> {
    let accepted!: () => void;
    const receipt = new Promise<void>((resolve) => {
      accepted = resolve;
    });
    const completion = this.runPrompt(sessionId, prompt, titlePrompt, images, {
      ...options,
      onAccepted: (disposition) => {
        options.onAccepted?.(disposition);
        accepted();
      },
    });
    // The completion rejection stays observed after acceptance, and the worker
    // publishes later failures through its normal error/run-state pipeline.
    await Promise.race([receipt, completion]);
  }

  private async runPrompt(
    sessionId: number,
    prompt: string,
    titlePrompt?: string,
    images?: ClaudeImageInput[],
    options: AgentPromptOptions = {},
  ): Promise<void> {
    if (this.rewinding.has(sessionId))
      throw new ConflictException('A Claude message edit is already in progress.');
    const generation = this.sessionGenerations.get(sessionId) ?? 0;
    const startedAtMs = Date.now();
    const runId = randomUUID().slice(0, 8);
    const trimmedPrompt = prompt.trim();
    const validatedImages = this.validateImageInputs(sessionId, images);
    if (!trimmedPrompt && !validatedImages.length) {
      return;
    }

    const running = this.activeRuns.get(sessionId);
    const preserveQueueOrder = options.preferSteering && !options.requireSteering;
    if (
      running &&
      !running.interruptRequested &&
      running.query.canSteer &&
      !options.queue &&
      !this.runtimeStates.get(sessionId)?.queuePaused &&
      !(preserveQueueOrder && this.runtimeStates.get(sessionId)?.pendingPrompts.length)
    ) {
      await this.sessionsService.assertSessionWorkspaceLinked(sessionId);
      if (
        this.activeRuns.get(sessionId) !== running ||
        running.interruptRequested ||
        this.runtimeStates.get(sessionId)?.queuePaused ||
        (preserveQueueOrder && this.runtimeStates.get(sessionId)?.pendingPrompts.length)
      )
        return this.runPrompt(sessionId, prompt, titlePrompt, images, options);
      options.beforeDispatch?.('steered');
      running.query.steer(
        this.buildSdkUserMessage(trimmedPrompt, validatedImages, options.human),
      );
      options.onAccepted?.('steered');
      return;
    }
    if (options?.requireSteering)
      throw new ConflictException('No active turn can accept live steering.');
    if (
      this.activeRuns.has(sessionId) ||
      this.initializingRuns.has(sessionId) ||
      this.runtimeStates.get(sessionId)?.queuePaused
    ) {
      await this.queuePendingPrompt(
        sessionId,
        trimmedPrompt,
        validatedImages,
        options,
      );
      options.onAccepted?.('queued');
      return;
    }

    // Register before the first await so that an interrupt() arriving during
    // initialization is recorded against this specific runId and honored after
    // activeRuns.set is called below.
    this.initializingRuns.set(sessionId, runId);

    let initializationState: RuntimeState | null = null;
    let runRegistered = false;
    try {
      await this.sessionsService.assertSessionWorkspaceLinked(sessionId);
      const rawSession = await this.sessionsService.findOne(sessionId);
      if (
        this.invalidatedSessions.has(sessionId) ||
        generation !== (this.sessionGenerations.get(sessionId) ?? 0)
      ) {
        throw new ConflictException(
          'This session was closed. Reopen its task before continuing.',
        );
      }
      // Detect blank TUI sessions: claudeSessionId was set by the SessionStart hook
      // when the TUI launched, but no messages were ever sent so no real conversation
      // exists. The previous hydrate will have recorded lastHistoryItemCount=0 /
      // lastHistorySource=null. Resuming with a stale ID causes Claude Code to return
      // "No conversation found" and the user's first message is lost. Clear the ID now
      // so the runtime starts a fresh session instead.
      const preExistingState = this.runtimeStates.get(sessionId);
      const isBlankTuiSession =
        Boolean(
          rawSession.claudeSessionId && rawSession.claudeSessionId !== '-1',
        ) &&
        preExistingState?.lastHistoryItemCount === 0 &&
        preExistingState?.lastHistorySource === null;
      if (isBlankTuiSession) {
        this.logger.log(
          `Claude blank TUI session detected, clearing stale session ID session=${sessionId} claudeSessionId=${rawSession.claudeSessionId}`,
        );
        void this.sessionsService
          .updateClaudeSessionId(sessionId, '-1')
          .catch((e) => {
            this.logger.warn(
              `Failed to clear blank TUI session ID session=${sessionId}: ${String(e)}`,
            );
          });
      }
      const session = isBlankTuiSession
        ? { ...rawSession, claudeSessionId: null }
        : rawSession;
      const shouldGenerateSessionTitle =
        (!session.claudeSessionId || session.claudeSessionId === '-1') &&
        this.titleService.isAutoGeneratedName(session.name);
      const sessionTitlePrompt = (titlePrompt ?? trimmedPrompt).trim();
      this.logger.log(
        `Claude session title eligibility checked session=${sessionId} hasClaudeSessionId=${Boolean(session.claudeSessionId && session.claudeSessionId !== '-1')} currentName=${JSON.stringify(session.name)} shouldGenerate=${shouldGenerateSessionTitle}`,
      );
      this.logStartupTiming(sessionId, runId, startedAtMs, 'submit_start');
      this.logStartupTiming(sessionId, runId, startedAtMs, 'session_loaded', {
        hasClaudeSessionId:
          Boolean(session.claudeSessionId) && session.claudeSessionId !== '-1',
      });
      const state = this.ensureSessionState(sessionId, session);
      initializationState = state;
      state.liveItems = [];
      state.pendingPermissionRequest = null;
      this.restorePendingChildPermission(state);
      state.pendingUserInputRequest = null;
      state.lastError = null;
      state.runPhase = 'running';
      state.sessionState = 'running';
      state.canInterrupt = true;
      void Promise.resolve(
        this.sessionsService.updateStatus(sessionId, 'active'),
      )
        .then(() => {
          this.logStartupTiming(
            sessionId,
            runId,
            startedAtMs,
            'session_status_marked_active',
          );
        })
        .catch((error) => {
          this.logger.warn(
            `Failed to mark session active session=${sessionId}: ${String(error)}`,
          );
        });
      void Promise.resolve(
        this.claudeHooksService.updateStatus(sessionId, 'running', {
          markCompletion: false,
        }),
      )
        .then(() => {
          this.logStartupTiming(
            sessionId,
            runId,
            startedAtMs,
            'hook_status_marked_running',
          );
        })
        .catch((error) => {
          this.logger.warn(
            `Failed to mark Claude hook status running session=${sessionId}: ${String(error)}`,
          );
        });
      this.emitRunState(sessionId);

      if (shouldGenerateSessionTitle && sessionTitlePrompt) {
        this.logger.log(
          `Claude session title generation scheduled session=${sessionId} timing=submit_start worktreePath=${JSON.stringify(session.worktreePath)} promptLength=${sessionTitlePrompt.length}`,
        );
        setImmediate(() => {
          this.generateAndSaveSessionTitle(
            sessionId,
            session.worktreePath,
            sessionTitlePrompt,
          ).catch((error) => {
            this.logger.warn(
              `Session title generation failed session=${sessionId}: ${String(error)}`,
            );
          });
        });
      } else if (shouldGenerateSessionTitle) {
        this.logger.warn(
          `Claude session title generation skipped session=${sessionId} reason=empty_prompt`,
        );
      }

      let resolveCompletion = () => {};
      const completionPromise = new Promise<void>((resolve) => {
        resolveCompletion = resolve;
      });

      const runtime = await this.ensureSessionRuntime(
        sessionId,
        session,
        state,
      );
      if (
        this.invalidatedSessions.has(sessionId) ||
        generation !== (this.sessionGenerations.get(sessionId) ?? 0)
      ) {
        throw new ConflictException(
          'This session was closed. Reopen its task before continuing.',
        );
      }
      const hadStartedRuntime = runtime.startedAtMs != null;
      const queryCreatedAtMs = Date.now();
      const resume =
        Boolean(session.claudeSessionId) && session.claudeSessionId !== '-1';
      this.logStartupTiming(
        sessionId,
        runId,
        startedAtMs,
        hadStartedRuntime ? 'runtime_query_reused' : 'runtime_query_created',
        {
          resume: resume,
          model: state.selectedModel ?? 'default',
          permissionMode: state.selectedPermissionMode ?? 'default',
          warmState: runtime.warmState,
          claudeBinary: this.claudeCliOverride?.path ?? 'claude',
          historyItems: state.lastHistoryItemCount,
          historySource: state.lastHistorySource,
          historyAgeMs:
            state.lastHistoryLoadedAtMs == null
              ? null
              : startedAtMs - state.lastHistoryLoadedAtMs,
          transcriptFallbackUsed: state.transcriptFallbackUsed,
        },
      );
      if (resume) {
        this.logStartupTiming(
          sessionId,
          runId,
          startedAtMs,
          'resume_diagnostics',
          {
            hasClaudeSessionId: true,
            historyItems: state.lastHistoryItemCount,
            historySource: state.lastHistorySource,
            historyAgeMs:
              state.lastHistoryLoadedAtMs == null
                ? null
                : startedAtMs - state.lastHistoryLoadedAtMs,
            transcriptFallbackUsed: state.transcriptFallbackUsed,
          },
        );
      }

      this.activeRuns.set(sessionId, {
        query: runtime,
        worktreePath: session.worktreePath,
        interruptRequested: false,
        tornDown: false,
        permissionRequests: state.permissionRequests,
        permissionRequestOrder: state.permissionRequestOrder,
        userInputRequests: state.userInputRequests,
        partialAssistantItems: new Map(),
        partialThinkingItems: new Map(),
        currentStreamMessageId: null,
        completionPromise,
        resolveCompletion,
        isBackground: false,
        startedAtMs,
        runId,
        queryCreatedAtMs,
        firstSdkMessageAtMs: null,
        firstVisibleAtMs: null,
        sawFirstSdkMessage: false,
        sawFirstVisibleItem: false,
        systemSubtypesBeforeVisible: [],
        observedPreVisibleMarkers: new Set(),
      });
      runRegistered = true;

      // Honor any interrupt() that arrived during initialization (before this
      // activeRuns.set call).  requestRunTeardown sets run.interruptRequested
      // synchronously, so handleSdkMessage will see it on the very first tick.
      const pendingRunId = this.pendingInterrupts.get(sessionId);
      this.initializingRuns.delete(sessionId);
      if (pendingRunId === runId) {
        this.pendingInterrupts.delete(sessionId);
        const registeredRun = this.activeRuns.get(sessionId)!;
        void this.requestRunTeardown(sessionId, registeredRun);
      }

      this.emitRunState(sessionId);
      let changeCapture: TurnChangeCapture | undefined;
      try {
        await this.sessionsService.assertSessionWorkspaceLinked(sessionId);
        const run = this.activeRuns.get(sessionId);
        if (run && run.runId === runId && !run.interruptRequested) {
          changeCapture = await this.turnChanges?.begin(sessionId, 'claude', session.worktreePath, state.claudeSessionId);
          if (!run.interruptRequested && this.activeRuns.get(sessionId) === run) await runtime.submitTurn(
            this.buildSdkUserMessage(
              markSessionAgentTurn(trimmedPrompt, options.agentMessage),
              validatedImages,
              options.human,
            ),
            () => options.onAccepted?.('running'),
            options.beforeDispatch,
          );
        }
      } catch (error) {
        const run = this.activeRuns.get(sessionId);
        if (
          run?.interruptRequested &&
          (this.isIgnorableInterruptedRunError(error) ||
            this.invalidatedSessions.has(sessionId))
        ) {
          return;
        }

        const message = error instanceof Error ? error.message : String(error);
        state.lastError = message;
        state.runPhase = 'error';
        state.sessionState = 'idle';
        state.canInterrupt = false;
        this.emitEvent({ type: 'error', payload: { sessionId, message } });
        this.emitRunState(sessionId);
        void this.claudeHooksService.updateStatus(sessionId, 'idle', {
          markCompletion: false,
        });
        throw error;
      } finally {
        // Keep the initialization guard clear across normal, interrupted, and
        // runtime-error paths after activeRuns registration.
        this.initializingRuns.delete(sessionId);
        const run = this.activeRuns.get(sessionId);
        const interrupted = Boolean(run?.interruptRequested);
        this.activeRuns.delete(sessionId);
        state.pendingPermissionRequest = null;
        this.restorePendingChildPermission(state);
        this.restorePendingUserInput(state);
        state.canInterrupt = false;
        run?.resolveCompletion();
        if (interrupted) {
          this.finalizeInterruptedRun(sessionId);
        } else this.pauseQueueAfterFailure(sessionId, state);
        // Deferred so background bookkeeping triggered by this run's final
        // messages settles first; drainPendingPrompts re-checks whether the
        // session is actually free before sending anything.
        setImmediate(() => this.drainPendingPrompts(sessionId));
        this.enforceIdleRuntimeLimit(sessionId);
        // Diffing a large checkout can take far longer than the turn. The
        // session is already free for the next message while it runs.
        await this.publishTurnChanges(sessionId, state, changeCapture);
      }
    } catch (error) {
      if (this.initializingRuns.get(sessionId) === runId)
        this.initializingRuns.delete(sessionId);
      if (this.pendingInterrupts.get(sessionId) === runId) {
        this.pendingInterrupts.delete(sessionId);
      }
      if (
        !runRegistered &&
        initializationState &&
        generation === (this.sessionGenerations.get(sessionId) ?? 0)
      ) {
        const message = error instanceof Error ? error.message : String(error);
        initializationState.lastError = message;
        initializationState.runPhase = 'error';
        initializationState.sessionState = 'idle';
        initializationState.canInterrupt = false;
        this.pauseQueueAfterFailure(sessionId, initializationState);
        this.emitEvent({ type: 'error', payload: { sessionId, message } });
        this.emitRunState(sessionId);
        void this.claudeHooksService.updateStatus(sessionId, 'idle', {
          markCompletion: false,
        });
      }
      throw error;
    }
  }

  private async publishTurnChanges(
    sessionId: number, state: RuntimeState, capture: TurnChangeCapture | undefined,
  ): Promise<void> {
    const changes = await this.turnChanges?.finish(capture, state.claudeSessionId).catch((error: unknown) => {
      this.logger.warn(`Could not publish Claude changes for session ${sessionId}: ${String(error)}`);
      return undefined;
    });
    if (!changes || this.invalidatedSessions.has(sessionId) || this.runtimeStates.get(sessionId) !== state) return;
    if (!this.activeRuns.has(sessionId) && !this.initializingRuns.has(sessionId)) this.pushItem(sessionId, changes);
    // The saved marker belongs to the turn before the one now streaming.
    else this.emitEvent({ type: 'message_start', payload: { sessionId, item: changes, historyChanged: true } });
  }

  /** A failed turn holds queued messages. Show that as a paused queue, which can be resumed. */
  private pauseQueueAfterFailure(sessionId: number, state: RuntimeState): void {
    if (!state.lastError || state.queuePaused || !state.pendingPrompts.length) return;
    state.queuePaused = true;
    this.emitRunState(sessionId);
  }

  private async queuePendingPrompt(
    sessionId: number,
    prompt: string,
    images: ClaudeImageInput[],
    options: AgentPromptOptions,
  ): Promise<void> {
    const generation = this.sessionGenerations.get(sessionId);
    const existingSession = await this.sessionsService.findOne(sessionId);
    if (this.invalidatedSessions.has(sessionId) ||
        this.sessionGenerations.get(sessionId) !== generation ||
        existingSession.status === 'archived')
      throw new ConflictException('This session was closed. Reopen its task before continuing.');
    const existingState = this.ensureSessionState(sessionId, existingSession);
    options.beforeDispatch?.('queued');
    existingState.pendingPrompts = [
      ...existingState.pendingPrompts,
      {
        id: randomUUID(),
        prompt,
        human: options.human ?? false,
        ...(options.agentMessage ? { agentMessage: true as const } : {}),
        queuedAt: new Date().toISOString(),
        ...(images.length ? { images } : {}),
      },
    ];
    if (this.activeRuns.get(sessionId)?.interruptRequested) {
      // Stop holds earlier and automatic messages. One the user sends after
      // pressing Stop is their next instruction, so it follows the stopped turn.
      if (options.human && !existingState.queuePaused) this.sentAfterStop.add(existingState);
      else existingState.queuePaused = true;
    }
    this.emitRunState(sessionId);
    // The previous turn can finish while the session row is being read.
    this.drainPendingPrompts(sessionId);
  }

  private static readonly IMAGE_MIME_ALLOWLIST: readonly ClaudeImageMediaType[] =
    ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
  private static readonly IMAGE_MAX_BYTES_PER_IMAGE = 5 * 1024 * 1024;
  private static readonly IMAGE_MAX_BYTES_TOTAL = 20 * 1024 * 1024;

  private validateImageInputs(
    sessionId: number,
    images: ClaudeImageInput[] | undefined,
  ): ClaudeImageInput[] {
    if (!images || !images.length) return [];
    const allowlist = ClaudeRuntimeService.IMAGE_MIME_ALLOWLIST;
    const result: ClaudeImageInput[] = [];
    let total = 0;
    for (const image of images) {
      if (!image || typeof image.data !== 'string' || !image.data.length) {
        this.emitImageRejection(sessionId, 'Image attachment is empty.');
        return [];
      }
      if (!allowlist.includes(image.mediaType)) {
        this.emitImageRejection(
          sessionId,
          `Unsupported image type: ${image.mediaType}. Allowed: ${allowlist.join(', ')}.`,
        );
        return [];
      }
      const approxBytes = Math.floor((image.data.length * 3) / 4);
      if (approxBytes > ClaudeRuntimeService.IMAGE_MAX_BYTES_PER_IMAGE) {
        this.emitImageRejection(
          sessionId,
          'One of the images exceeds the 5 MB per-image limit.',
        );
        return [];
      }
      total += approxBytes;
      if (total > ClaudeRuntimeService.IMAGE_MAX_BYTES_TOTAL) {
        this.emitImageRejection(
          sessionId,
          'Attached images exceed the 20 MB total limit.',
        );
        return [];
      }
      result.push({ mediaType: image.mediaType, data: image.data });
    }
    return result;
  }

  private emitImageRejection(sessionId: number, message: string): void {
    this.emitEvent({ type: 'error', payload: { sessionId, message } });
  }

  private buildSdkUserMessage(
    text: string,
    images: ClaudeImageInput[],
    human = false,
  ): SDKUserMessage {
    const content: Array<
      | { type: 'text'; text: string }
      | {
          type: 'image';
          source: {
            type: 'base64';
            media_type: ClaudeImageMediaType;
            data: string;
          };
        }
    > = [];
    if (text) content.push({ type: 'text', text });
    for (const img of images) {
      content.push({
        type: 'image',
        source: { type: 'base64', media_type: img.mediaType, data: img.data },
      });
    }
    return {
      type: 'user',
      message: {
        role: 'user',
        content: images.length ? content : text,
      },
      parent_tool_use_id: null,
      uuid: randomUUID(),
      ...(human ? { origin: { kind: 'human' as const } } : {}),
    };
  }

  async cancelPendingPrompt(sessionId: number, id: string): Promise<void> {
    const state = this.ensureRuntimeState(sessionId);
    const before = state.pendingPrompts.length;
    state.pendingPrompts = state.pendingPrompts.filter((p) => p.id !== id);
    if (state.pendingPrompts.length === 0) state.queuePaused = false;
    if (state.pendingPrompts.length !== before) {
      this.emitRunState(sessionId);
    }
  }

  async steerPendingPrompt(sessionId: number, id: string): Promise<void> {
    const state = this.ensureRuntimeState(sessionId);
    const selected = state.pendingPrompts.find((prompt) => prompt.id === id);
    if (!selected) return;

    const run = this.activeRuns.get(sessionId);
    if (run?.query.canSteer && !run.interruptRequested) {
      await this.sessionsService.assertSessionWorkspaceLinked(sessionId);
      if (this.runtimeStates.get(sessionId) !== state || !state.pendingPrompts.includes(selected)) return;
    }
    if (run?.query.canSteer && !run.interruptRequested && this.activeRuns.get(sessionId) === run) {
      run.query.steer(
        this.buildSdkUserMessage(
          selected.prompt,
          selected.images ?? [],
          selected.human,
        ),
      );
      state.pendingPrompts = state.pendingPrompts.filter(
        (prompt) => prompt.id !== id,
      );
      this.queuedDispatches.begin(state, selected);
      state.queuePaused = false;
      this.emitRunState(sessionId);
      return;
    }
    state.pendingPrompts = [
      selected,
      ...state.pendingPrompts.filter((prompt) => prompt.id !== id),
    ];
    // On older Claude versions the selected input can run next while the
    // current turn finishes naturally.
    state.queuePaused = false;
    state.lastError = null;
    this.emitRunState(sessionId);
    this.drainPendingPrompts(sessionId);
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
      // The run may still be initializing (between submitPrompt start and
      // activeRuns.set).  Record the interrupt so it is honoured the moment
      // the run is registered.
      const initRunId = this.initializingRuns.get(sessionId);
      if (initRunId) {
        this.pendingInterrupts.set(sessionId, initRunId);
      }
      return;
    }

    await this.requestRunTeardown(sessionId, run);
    await run.completionPromise.catch(() => undefined);
    if (this.activeRuns.get(sessionId) === run) {
      this.activeRuns.delete(sessionId);
      this.finalizeInterruptedRun(sessionId);
      this.drainPendingPrompts(sessionId);
    }
  }

  resumePendingPrompts(sessionId: number): Promise<void> {
    const state = this.ensureRuntimeState(sessionId);
    if (!state.pendingPrompts.length) return Promise.resolve();
    state.queuePaused = false;
    state.lastError = null;
    this.emitRunState(sessionId);
    this.drainPendingPrompts(sessionId);
    return Promise.resolve();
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
    const stateForRequest = this.ensureRuntimeState(sessionId);
    const run = this.permissionOwner(
      sessionId,
      stateForRequest,
      stateForRequest.permissionRequests.get(requestId)?.request.agentId,
    );
    const request = run?.permissionRequests.get(requestId);
    if (!run || !request) {
      return;
    }

    const state = this.ensureRuntimeState(sessionId);
    const kind = this.getInteractionKind(request.request.toolName);
    if (kind === 'plan_mode') {
      state.planMode = true;
      this.emitRunState(sessionId);
    } else if (kind === 'exit_plan_mode') {
      state.planMode = false;
      const runtime = this.sessionRuntimes.get(sessionId);
      if (runtime) {
        await runtime.setPermissionMode(
          this.effectivePermissionMode(state) as PermissionMode,
        );
      }
      this.emitRunState(sessionId);
    }

    const decision: PermissionDecision = {
      behavior: 'allow',
      remember: remember && !request.request.suppressAlwaysAllowRule,
      content,
    };
    this.resolvePermissionBatch(run, request, decision);
  }

  async denyPermission(
    sessionId: number,
    requestId: string,
    message?: string,
  ): Promise<void> {
    const stateForRequest = this.ensureRuntimeState(sessionId);
    const run = this.permissionOwner(
      sessionId,
      stateForRequest,
      stateForRequest.permissionRequests.get(requestId)?.request.agentId,
    );
    const request = run?.permissionRequests.get(requestId);
    if (!run || !request) {
      return;
    }

    this.resolvePermissionBatch(run, request, { behavior: 'deny', message });
  }

  private resolvePermissionBatch(
    run: PermissionOwner,
    request: ActivePermissionRequest,
    decision: PermissionDecision,
  ): void {
    const batch = run.permissionBatchesByToolUseId?.get(
      request.request.toolUseId,
    );
    if (!batch) {
      request.resolve(decision);
      return;
    }

    batch.decision = decision;
    const toolUseIds = new Set(batch.items.map((item) => item.toolUseId));
    for (const pending of run.permissionRequests.values()) {
      if (toolUseIds.has(pending.request.toolUseId)) {
        pending.resolve(decision);
      }
    }
  }

  private permissionOwner(
    sessionId: number,
    state: RuntimeState,
    agentId?: string,
  ): PermissionOwner | undefined {
    const run = this.activeRuns.get(sessionId);
    if (run) {
      state.permissionRequests = run.permissionRequests;
      state.permissionRequestOrder = run.permissionRequestOrder;
      return run;
    }
    if (
      agentId &&
      this.sessionRuntimes.has(sessionId) &&
      !this.invalidatedSessions.has(sessionId)
    )
      return {
        permissionRequests: state.permissionRequests,
        permissionRequestOrder: state.permissionRequestOrder,
        interruptRequested: false,
      };
    return this.ensureActiveRunForCallback(sessionId, state);
  }

  private childPermissionIsBackground(
    state: RuntimeState,
    request: ClaudePermissionRequest,
  ): boolean {
    return Boolean(
      request.agentId &&
      state.subagents.find((agent) => agent.agentId === request.agentId)
        ?.isBackgrounded === true,
    );
  }

  private restorePendingUserInput(state: RuntimeState): void {
    state.pendingUserInputRequest =
      state.userInputRequests.values().next().value?.request ?? null;
    if (state.pendingUserInputRequest) {
      state.runPhase = 'waiting';
      state.sessionState = 'requires_action';
    }
  }

  private restorePendingChildPermission(state: RuntimeState): void {
    const pending = state.permissionRequestOrder
      .map((id) => state.permissionRequests.get(id)?.request)
      .find((request) => request?.agentId);
    if (!pending) return;
    state.pendingPermissionRequest = pending;
    state.sessionState = 'requires_action';
  }

  private promoteNextPendingPermissionRequest(
    sessionId: number,
    state: RuntimeState,
    run: PermissionOwner,
  ): void {
    if (run.interruptRequested || this.invalidatedSessions.has(sessionId)) {
      return;
    }
    const nextRequestId = run.permissionRequestOrder[0];
    if (!nextRequestId) {
      state.pendingPermissionRequest = null;
      state.runPhase = this.activeRuns.has(sessionId) ? 'running' : 'idle';
      state.sessionState = state.pendingUserInputRequest
        ? 'requires_action'
        : state.runPhase === 'running'
          ? 'running'
          : 'idle';
      this.emitRunState(sessionId);
      void this.claudeHooksService.updateStatus(sessionId, 'running', {
        markCompletion: false,
      });
      return;
    }

    const nextPermission = run.permissionRequests.get(nextRequestId);
    if (!nextPermission) {
      run.permissionRequestOrder.shift();
      this.promoteNextPendingPermissionRequest(sessionId, state, run);
      return;
    }

    if (
      state.pendingPermissionRequest?.requestId ===
      nextPermission.request.requestId
    ) {
      return;
    }

    state.pendingPermissionRequest = nextPermission.request;
    state.runPhase =
      this.childPermissionIsBackground(state, nextPermission.request) ||
      (nextPermission.request.agentId && !this.activeRuns.has(sessionId))
        ? this.activeRuns.has(sessionId)
          ? 'running'
          : 'idle'
        : 'waiting';
    state.sessionState = 'requires_action';
    this.emitEvent({
      type: 'permission_request',
      payload: { sessionId, request: nextPermission.request },
    });
    this.emitRunState(sessionId);
    void this.claudeHooksService.updateStatus(sessionId, 'waiting', {
      markCompletion: false,
    });
  }

  async answerUserInput(
    sessionId: number,
    requestId: string,
    action: 'accept' | 'decline' | 'cancel' = 'accept',
    content?: UserInputContent,
    options?: { requirePending: true },
  ): Promise<void> {
    const state = this.ensureRuntimeState(sessionId);
    const request = (this.activeRuns.get(sessionId)?.userInputRequests.get(requestId) ??
      state.userInputRequests.get(requestId))?.request;
    if (!request || this.invalidatedSessions.has(sessionId) ||
        (options?.requirePending && state.pendingUserInputRequest?.requestId !== requestId)) {
      if (options?.requirePending)
        throw new ConflictException('This request is no longer pending.');
      return;
    }
    if (action === 'accept' && request.decision === 'unsupported')
      throw new BadRequestException('This elicitation cannot be answered by this engine.');
    if (action === 'accept' && request.decision === 'confirm' && content && Object.keys(content).length)
      throw new BadRequestException('This confirmation does not accept form answers.');
    this.settleUserInput(sessionId, state, requestId, {
      action,
      content: request.decision === 'confirm' ? (action === 'accept' ? {} : undefined) : content,
    });
  }

  private settleUserInput(
    sessionId: number,
    state: RuntimeState,
    requestId: string,
    decision: UserInputDecision,
  ): void {
    const run = this.activeRuns.get(sessionId);
    const request = run?.userInputRequests.get(requestId) ?? state.userInputRequests.get(requestId);
    if (!request) return;
    run?.userInputRequests.delete(requestId);
    state.userInputRequests.delete(requestId);
    request.resolve(decision);
    if (this.invalidatedSessions.has(sessionId) || this.runtimeStates.get(sessionId) !== state ||
        state.pendingUserInputRequest?.requestId !== requestId) return;

    state.pendingUserInputRequest =
      state.userInputRequests.values().next().value?.request ?? null;
    if (state.pendingUserInputRequest)
      this.emitEvent({
        type: 'user_input_request',
        payload: { sessionId, request: state.pendingUserInputRequest },
      });
    const permission = state.pendingPermissionRequest;
    const blockingPermission = permission && !this.childPermissionIsBackground(state, permission) &&
      (!permission.agentId || !!run);
    state.runPhase = state.pendingUserInputRequest || blockingPermission
      ? 'waiting'
      : run
        ? 'running'
        : 'idle';
    state.sessionState =
      state.pendingUserInputRequest || state.pendingPermissionRequest
        ? 'requires_action'
        : state.runPhase === 'running'
          ? 'running'
          : 'idle';
    this.emitRunState(sessionId);
  }

  getPendingMcpAuthUrl(sessionId: number, serverName: string): string | null {
    const pendingRequest =
      this.runtimeStates.get(sessionId)?.pendingUserInputRequest;
    if (
      pendingRequest?.serverName === serverName &&
      pendingRequest.mode === 'url' &&
      typeof pendingRequest.url === 'string' &&
      pendingRequest.url.trim()
    ) {
      return pendingRequest.url;
    }

    return null;
  }

  async startMcpAuthFlow(
    sessionId: number,
    serverName: string,
  ): Promise<string | null> {
    const pendingUrl = this.getPendingMcpAuthUrl(sessionId, serverName);
    if (pendingUrl) {
      return pendingUrl;
    }

    // If the caller re-clicks "Authenticate" before finishing a prior flow for
    // the same (session, server), kill the old subprocess first so we don't
    // leak it and so the new one owns the next callback port.
    this.teardownMcpAuthFlow(this.mcpAuthFlowKey(sessionId, serverName));

    const session = await this.sessionsService.findOne(sessionId);
    const abortController = new AbortController();
    const runtimeQuery = query({
      prompt: this.createIdlePrompt(abortController.signal),
      options: await this.buildMcpAuthQueryOptions(
        sessionId,
        session.worktreePath,
        serverName,
        abortController,
      ),
    }) as McpAuthControlQuery;

    let authUrl: string | null = null;
    try {
      await withTimeout(
        runtimeQuery.initializationResult(),
        15_000,
        `Timed out initializing Claude Code for MCP auth on "${serverName}".`,
      );
      const result = await withTimeout(
        runtimeQuery.mcpAuthenticate(serverName),
        30_000,
        `Timed out starting MCP auth for "${serverName}".`,
      );

      authUrl =
        typeof result.authUrl === 'string' && result.authUrl.trim()
          ? result.authUrl
          : null;
    } catch (error) {
      abortController.abort();
      runtimeQuery.close();
      throw error;
    }

    // The Claude CLI subprocess owns the loopback OAuth callback server (e.g.
    // 127.0.0.1:58846). It MUST stay alive until the browser redirects back —
    // tearing it down here would make the provider's later redirect hit a dead
    // port and render the "callback unavailable" page. Park the runtime in
    // `pendingMcpAuthFlows`; teardown happens on callback hit, restart,
    // session cleanup, or the safety timeout below.
    const callbackPort = authUrl ? this.parseLoopbackPort(authUrl) : null;
    if (!authUrl || callbackPort === null) {
      abortController.abort();
      runtimeQuery.close();
      return authUrl;
    }

    const key = this.mcpAuthFlowKey(sessionId, serverName);
    const teardownTimer = setTimeout(() => {
      this.teardownMcpAuthFlow(key);
    }, MCP_AUTH_FLOW_TIMEOUT_MS);
    // Don't keep the process alive solely for an unfinished auth flow.
    teardownTimer.unref?.();

    this.pendingMcpAuthFlows.set(key, {
      sessionId,
      serverName,
      port: callbackPort,
      runtimeQuery,
      abortController,
      teardownTimer,
    });
    this.pendingMcpAuthFlowsByPort.set(callbackPort, key);

    return authUrl;
  }

  /**
   * Called by the `/api/mcp-auth-proxy/:port` handler when the loopback OAuth
   * callback server actually answers a request. That is the only thing that
   * server serves, so a successful response means the SDK has consumed the
   * provider's redirect and the CLI subprocess can be retired.
   */
  notifyMcpAuthCallback(port: number): void {
    const key = this.pendingMcpAuthFlowsByPort.get(port);
    if (!key) {
      return;
    }
    const flow = this.pendingMcpAuthFlows.get(key);
    if (!flow) {
      return;
    }
    // Don't tear down immediately: the CLI still has to exchange the code for
    // tokens and persist them after it answered the browser. Replace the long
    // safety timer with a short grace delay so the subprocess survives the
    // exchange but the (now successful) flow still gets cleaned up promptly.
    clearTimeout(flow.teardownTimer);
    flow.teardownTimer = setTimeout(() => {
      this.teardownMcpAuthFlow(key);
    }, MCP_AUTH_CALLBACK_GRACE_MS);
    flow.teardownTimer.unref?.();
  }

  cancelMcpAuthFlowsForSession(sessionId: number): void {
    for (const [key, flow] of this.pendingMcpAuthFlows) {
      if (flow.sessionId === sessionId) {
        this.teardownMcpAuthFlow(key);
      }
    }
  }

  private mcpAuthFlowKey(sessionId: number, serverName: string): string {
    return `${sessionId}:${serverName}`;
  }

  private parseLoopbackPort(url: string): number | null {
    const portFromLoopbackUrl = (candidate: string): number | null => {
      try {
        const parsed = new URL(candidate);
        if (!isLoopbackHostname(parsed.hostname) || !parsed.port) {
          return null;
        }
        const port = Number.parseInt(parsed.port, 10);
        return Number.isInteger(port) && port > 0 && port <= 65535
          ? port
          : null;
      } catch {
        return null;
      }
    };

    // The value we get back from `mcpAuthenticate` is almost always the OAuth
    // *provider's* authorize URL (e.g. https://app.datadoghq.com/oauth/...).
    // The loopback callback server the Claude CLI subprocess owns lives in the
    // `redirect_uri` query parameter (http://localhost:<port>/callback), not in
    // the authorize URL's own host. Check the URL itself first (in case the SDK
    // ever hands us a loopback URL directly), then fall back to redirect_uri.
    // Getting this wrong means we never find a port, immediately tear down the
    // subprocess, and the provider's later redirect hits a dead port — the
    // "MCP authentication callback unavailable" page.
    const direct = portFromLoopbackUrl(url);
    if (direct !== null) {
      return direct;
    }

    try {
      const redirectUri = new URL(url).searchParams.get('redirect_uri');
      return redirectUri ? portFromLoopbackUrl(redirectUri) : null;
    } catch {
      return null;
    }
  }

  private teardownMcpAuthFlow(key: string): void {
    const flow = this.pendingMcpAuthFlows.get(key);
    if (!flow) {
      return;
    }
    this.pendingMcpAuthFlows.delete(key);
    this.pendingMcpAuthFlowsByPort.delete(flow.port);
    clearTimeout(flow.teardownTimer);
    flow.abortController.abort();
    try {
      flow.runtimeQuery.close();
    } catch {
      // The SDK occasionally throws if close() races with the aborted prompt;
      // we've already aborted, so the subprocess is going away regardless.
    }
  }

  // Background work owns process lifetime, independently of parent input.
  // Native membership snapshots are authoritative; older CLIs use task edges.
  /**
   * Grace window, after an item is retired via clearBackgroundWork, during
   * which an inbound assistant/stream_event/user message still counts as
   * that item's resume report even though backgroundWork is already empty.
   * The SubagentStop/TaskCompleted hook (HTTP) and the SDK message that
   * reports the result (subprocess stdout) are independent transports with
   * no ordering guarantee — without this window, whichever happens to be
   * processed first wins the race, and if the hook wins,
   * reconcileBackgroundResume finds no live background work and never flips
   * the session back to "running", leaving the UI stuck on idle while
   * Claude is actively producing output.
   */
  private static readonly BACKGROUND_RESUME_GRACE_MS = 4 * 1000;

  private isBackgroundWorkLive(sessionId: number): boolean {
    const state = this.runtimeStates.get(sessionId);
    if (!state) return false;
    return (
      Boolean(this.activeRuns.get(sessionId)?.isBackground) ||
      state.backgroundWork.length > 0 ||
      state.subagents.some((agent) => agent.status === 'started')
    );
  }

  private upsertBackgroundWork(
    sessionId: number,
    item: Omit<ClaudeBackgroundWorkItem, 'updatedAt' | 'startedAt'> &
      Partial<Pick<ClaudeBackgroundWorkItem, 'startedAt'>>,
  ): void {
    const state = this.ensureRuntimeState(sessionId);
    const now = new Date().toISOString();
    const existing = state.backgroundWork.find(
      (candidate) => candidate.id === item.id,
    );
    const next: ClaudeBackgroundWorkItem = {
      id: item.id,
      kind: item.kind,
      label: item.label || existing?.label || item.kind,
      detail: item.detail ?? existing?.detail,
      startedAt: existing?.startedAt ?? item.startedAt ?? now,
      updatedAt: now,
    };
    state.backgroundWork = [
      ...state.backgroundWork.filter((candidate) => candidate.id !== item.id),
      next,
    ];
    this.emitBackgroundWork(sessionId, state);
  }

  private clearBackgroundWork(sessionId: number, id: string): void {
    const state = this.ensureRuntimeState(sessionId);
    if (!state.backgroundWork.some((item) => item.id === id)) {
      return;
    }
    state.backgroundWork = state.backgroundWork.filter(
      (item) => item.id !== id,
    );
    state.lastBackgroundWorkFinishedAtMs = Date.now();
    this.emitBackgroundWork(sessionId, state);
    this.drainPendingPrompts(sessionId);
  }

  /**
   * Drops every background item for a session. Called when the underlying
   * runtime process goes away: background work lives *inside* that process, so
   * once it is gone the work is definitively gone with it, whether or not we
   * ever saw the matching stop hooks.
   */
  private clearAllBackgroundWork(sessionId: number, reason: string): void {
    const state = this.runtimeStates.get(sessionId);
    if (!state?.backgroundWork.length) {
      return;
    }
    this.logger.log(
      `Claude background work cleared session=${sessionId} reason=${reason} count=${state.backgroundWork.length}`,
    );
    state.backgroundWork = [];
    this.emitBackgroundWork(sessionId, state);
  }

  private emitBackgroundWork(sessionId: number, state: RuntimeState): void {
    if (this.invalidatedSessions.has(sessionId)) {
      return;
    }
    this.emitEvent({
      type: 'background_work',
      payload: { sessionId, backgroundWork: [...state.backgroundWork] },
    });
  }

  /**
   * Wakes the session back up when the SDK stream produces conversational
   * activity with no elevenex-initiated run in flight. This happens when
   * background work finishes and Claude Code autonomously resumes the same
   * persistent connection to report back.
   *
   * The resumed turn is registered as a real run so it is indistinguishable
   * from a user-submitted one downstream: partial/stream events render, thinking
   * blocks animate, Stop is live, and the normal result -> finishRun path ends
   * it. Native results, idle reports, and process closure retire it.
   */
  private reconcileBackgroundResume(
    sessionId: number,
    message: SDKMessage,
  ): void {
    // Deliberately limited to actual conversational output. Task bookkeeping
    // (task_started/task_updated/task_notification) is NOT a resume signal:
    // those routinely trail the result of the turn that just ended — a
    // backgrounded task is typically marked completed after it — and treating
    // them as a wake-up registers a second run that no result will ever close,
    // leaving the session stuck on "running" until the user hits Stop. When
    // Claude genuinely resumes to report back it emits assistant/stream_event
    // output immediately, so nothing is lost by waiting for that instead.
    if ('parent_tool_use_id' in message && message.parent_tool_use_id) return;
    if ('agent_id' in message && message.agent_id) return;
    const isResumeSignal =
      message.type === 'assistant' ||
      message.type === 'stream_event' ||
      message.type === 'user';
    if (!isResumeSignal) {
      return;
    }

    const state = this.ensureRuntimeState(sessionId);
    // A prewarm/rebuilt connection (e.g. after a model or effort change)
    // replays its own init/hydration chatter through this same message path
    // with no elevenex-initiated run — without this check that chatter looks
    // identical to real background work waking the session back up. Also
    // accept the grace window right after backgroundWork was cleared: the
    // clearing hook and this resume message race over independent
    // transports, so the work can already look "gone" by the time the
    // message that reports on it arrives (see BACKGROUND_RESUME_GRACE_MS).
    const hasLiveBackgroundWork = state.backgroundWork.length > 0;
    const recentlyFinishedBackgroundWork =
      state.lastBackgroundWorkFinishedAtMs !== null &&
      Date.now() - state.lastBackgroundWorkFinishedAtMs <
        ClaudeRuntimeService.BACKGROUND_RESUME_GRACE_MS;
    const nativeInput =
      'user_message_uuid' in message
        ? message.user_message_uuid
        : message.type === 'user'
          ? message.uuid
          : undefined;
    const origin = message.type === 'user' ? message.origin?.kind : undefined;
    const explicitResume =
      this.sessionRuntimes.get(sessionId)?.ownsInput?.(nativeInput) ||
      origin === 'task-notification' ||
      origin === 'peer' ||
      origin === 'channel';
    if (
      !hasLiveBackgroundWork &&
      !recentlyFinishedBackgroundWork &&
      !explicitResume
    ) {
      return;
    }
    state.lastBackgroundWorkFinishedAtMs = null;

    const runtime = this.sessionRuntimes.get(sessionId);
    if (!runtime) {
      return;
    }

    this.startBackgroundRun(sessionId, state, runtime);
  }

  /**
   * Registers a fresh autonomous run for a session with nothing currently
   * tracked in `activeRuns`, and flips the session to "running" for it.
   *
   * Used from two call sites that both discover the same situation — Claude
   * resumed the persistent connection with no elevenex-initiated run to own
   * it — from different signals:
   *   - reconcileBackgroundResume, on conversational SDK output, gated on
   *     backgroundWork so prewarm/rebuild chatter isn't mistaken for it.
   *   - createCanUseTool / createOnElicitation, on a live permission or
   *     elicitation RPC. That RPC is itself unambiguous proof the runtime is
   *     mid-turn right now — there is no chatter that could fake it — so
   *     those call sites need no equivalent gate; the alternative to
   *     registering a run here is answering on nobody's behalf, which is the
   *     "declined and couldn't be answered" bug this closes.
   */
  private startBackgroundRun(
    sessionId: number,
    state: RuntimeState,
    runtime: ClaudeSessionRuntime,
  ): ActiveRunState {
    let resolveCompletion!: () => void;
    const completionPromise = new Promise<void>((resolve) => {
      resolveCompletion = resolve;
    });
    const startedAtMs = Date.now();
    const runId = `bg-${randomUUID().slice(0, 6)}`;

    state.liveItems = [];
    state.lastError = null;
    state.runPhase = 'running';
    state.sessionState = 'running';
    state.canInterrupt = true;

    const run: ActiveRunState = {
      query: runtime,
      worktreePath: state.worktreePath ?? '',
      isBackground: true,
      interruptRequested: false,
      tornDown: false,
      permissionRequests: state.permissionRequests,
      permissionRequestOrder: state.permissionRequestOrder,
      userInputRequests: state.userInputRequests,
      partialAssistantItems: new Map(),
      partialThinkingItems: new Map(),
      currentStreamMessageId: null,
      completionPromise,
      resolveCompletion,
      startedAtMs,
      runId,
      queryCreatedAtMs: startedAtMs,
      firstSdkMessageAtMs: null,
      firstVisibleAtMs: null,
      sawFirstSdkMessage: false,
      sawFirstVisibleItem: false,
      systemSubtypesBeforeVisible: [],
      observedPreVisibleMarkers: new Set(),
    };
    this.activeRuns.set(sessionId, run);

    this.logger.log(
      `Claude background run started session=${sessionId} run=${runId} pendingBackgroundItems=${state.backgroundWork.length}`,
    );
    this.emitRunState(sessionId);
    void this.claudeHooksService.updateStatus(sessionId, 'running', {
      markCompletion: false,
    });
    return run;
  }

  /**
   * Returns the run currently registered for a session, or registers one on
   * the spot when the runtime is still alive. Shared by the permission and
   * elicitation callbacks so a live RPC from the CLI is never answered with
   * an unattended auto-deny just because our own bookkeeping hasn't (yet)
   * recognised the turn that produced it.
   */
  private ensureActiveRunForCallback(
    sessionId: number,
    state: RuntimeState,
  ): ActiveRunState | undefined {
    const existing = this.activeRuns.get(sessionId);
    if (existing) {
      state.permissionRequests = existing.permissionRequests;
      state.permissionRequestOrder = existing.permissionRequestOrder;
      return existing;
    }
    if (this.invalidatedSessions.has(sessionId)) {
      return undefined;
    }
    const runtime = this.sessionRuntimes.get(sessionId);
    if (!runtime) {
      return undefined;
    }
    return this.startBackgroundRun(sessionId, state, runtime);
  }

  /**
   * Submits the oldest queued prompt if the session is now free to run it.
   * Queued prompts used to drain only from the tail of a user-submitted run, so
   * anything queued behind background work sat there until the next manual
   * send. Every path that can free the session calls this.
   */
  private drainPendingPrompts(sessionId: number): void {
    const state = this.runtimeStates.get(sessionId);
    if (!state || this.invalidatedSessions.has(sessionId)) {
      return;
    }
    if (!state.pendingPrompts.length || state.lastError || state.queuePaused) {
      return;
    }
    if (
      this.activeRuns.has(sessionId) ||
      this.initializingRuns.has(sessionId)
    ) {
      return;
    }

    this.sentAfterStop.delete(state);
    const [next, ...rest] = state.pendingPrompts;
    state.pendingPrompts = rest;
    const finishDispatch = this.queuedDispatches.begin(state, next);
    this.emitRunState(sessionId);
    setImmediate(() => {
      if (this.runtimeStates.get(sessionId) !== state || this.invalidatedSessions.has(sessionId)) return;
      let dispatched = false;
      void this.submitPrompt(sessionId, next.prompt, undefined, next.images, {
        human: next.human,
        agentMessage: next.agentMessage,
        beforeDispatch: () => { dispatched = true; },
      }).then(() => {
        // Stopped during startup. The CLI never received this message.
        if (dispatched) return;
        finishDispatch();
        this.restoreQueuedPrompt(sessionId, state, next);
      }, (error) => {
        this.logger.error(
          `Pending prompt drain failed session=${sessionId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        if (!dispatched) this.restoreQueuedPrompt(sessionId, state, next);
        if (finishDispatch() && this.runtimeStates.get(sessionId) === state)
          this.emitRunState(sessionId);
      });
    });
  }

  /** Put back a message that provably never reached the CLI, for the user to resume. */
  private restoreQueuedPrompt(
    sessionId: number, state: RuntimeState, prompt: RuntimeState['pendingPrompts'][number],
  ): void {
    if (this.runtimeStates.get(sessionId) !== state || this.invalidatedSessions.has(sessionId)) return;
    state.pendingPrompts = [prompt, ...state.pendingPrompts];
    state.queuePaused = true;
    this.emitRunState(sessionId);
  }

  private async handleSdkMessage(
    sessionId: number,
    message: SDKMessage,
  ): Promise<void> {
    if (this.invalidatedSessions.has(sessionId)) {
      return;
    }

    const agentId = 'agent_id' in message ? message.agent_id : undefined;
    if ((message.type === 'assistant' || message.type === 'user') && agentId) {
      const state = this.ensureRuntimeState(sessionId);
      const agent = state.subagents.find((item) => item.agentId === agentId);
      message = {
        ...message,
        parent_tool_use_id:
          message.parent_tool_use_id ??
          agent?.parentToolUseId ??
          `claude-agent:${agentId}`,
      };
      if (agent && message.type === 'assistant' && message.message.model)
        this.publishSubagent(sessionId, {
          ...agent,
          model: message.message.model,
          timestamp: this.resolveMessageTimestamp(message),
        });
    }
    // Always capture the Claude session ID even when interrupted — if the
    // system:init arrives after the user stops, we still need to persist the
    // session ID so that getHistory can load it and the next run can resume.
    this.captureClaudeSessionId(sessionId, message);
    // Native set_model receipts are control traffic, even during the grace
    // window for background replies. They must never create a user turn/run.
    if (
      (message.type === 'user' &&
        this.isModelChangeOutput(message.message.content)) ||
      (message.type === 'system' &&
        message.subtype === 'local_command_output' &&
        this.isModelChangeOutput(message.content, false))
    )
      return;
    if (
      this.activeRuns.get(sessionId)?.interruptRequested &&
      (message.type === 'assistant' ||
        message.type === 'stream_event' ||
        message.type === 'result')
    ) {
      return;
    }

    if (!this.activeRuns.has(sessionId)) {
      this.reconcileBackgroundResume(sessionId, message);
    }

    // Re-read: reconcileBackgroundResume may have just registered an autonomous
    // background run, and everything below must treat it as the active run so
    // the resumed turn streams and renders exactly like a submitted one.
    const run = this.activeRuns.get(sessionId);
    const messageIsChild =
      ('parent_tool_use_id' in message &&
        Boolean(message.parent_tool_use_id)) ||
      ('agent_id' in message && Boolean(message.agent_id));
    if (
      run &&
      !messageIsChild &&
      run.query.pendingInputCount > 0 &&
      this.ensureRuntimeState(sessionId).runPhase === 'idle' &&
      ['assistant', 'stream_event'].includes(message.type)
    ) {
      const state = this.ensureRuntimeState(sessionId);
      state.runPhase = 'running';
      state.sessionState = 'running';
      state.canInterrupt = true;
      this.emitRunState(sessionId);
    }

    if (!run && message.type === 'result') {
      return;
    }

    if (run && !run.sawFirstSdkMessage) {
      run.sawFirstSdkMessage = true;
      run.firstSdkMessageAtMs = Date.now();
      const details =
        message.type === 'system' ? { subtype: message.subtype } : undefined;
      this.logStartupTiming(
        sessionId,
        run.runId,
        run.startedAtMs,
        `first_sdk_message:${message.type}`,
        details,
      );
    }

    if (run && !run.sawFirstVisibleItem) {
      this.logPreVisibleMessage(sessionId, run, message);
    }

    this.logSdkMessageDiagnostics(sessionId, message);

    // Metadata requests must never hold up the SDK message pump. Refresh on
    // activity (throttled/coalesced), with a fresh read at context boundaries.
    const childMessage =
      ('parent_tool_use_id' in message &&
        Boolean(message.parent_tool_use_id)) ||
      ('agent_id' in message && Boolean(message.agent_id));
    const forceContextRefresh =
      message.type === 'assistant' ||
      (message.type === 'system' &&
        (message.subtype === 'init' || message.subtype === 'compact_boundary'));
    const streamEventType =
      message.type === 'stream_event' ? message.event.type : null;
    if (
      !childMessage &&
      (message.type !== 'stream_event' ||
        streamEventType === 'message_start' ||
        streamEventType === 'message_delta' ||
        streamEventType === 'content_block_delta')
    ) {
      void this.refreshRuntimeMetadata(sessionId, {
        force: forceContextRefresh,
        reason: 'sdk_activity',
      }).catch(() => undefined);
    }

    if (message.type === 'stream_event') {
      this.handlePartialAssistantMessage(sessionId, message);
      return;
    }

    if (message.type === 'assistant') {
      await this.handleAssistantMessage(sessionId, message);
      return;
    }

    if (message.type === 'user') {
      this.handleUserMessage(sessionId, message);
      return;
    }

    if (message.type === 'result') {
      this.handleResultMessage(sessionId, message);
      return;
    }

    if (message.type === 'tool_progress') {
      this.handleToolProgressMessage(sessionId, message);
      return;
    }

    if (message.type === 'tool_use_summary') {
      this.handleToolUseSummaryMessage(sessionId, message);
      return;
    }

    if (message.type === 'auth_status') {
      this.handleAuthStatusMessage(sessionId, message);
      return;
    }

    if (message.type === 'rate_limit_event') {
      this.handleRateLimitEvent(sessionId, message);
      return;
    }

    if (message.type === 'prompt_suggestion') {
      this.handlePromptSuggestionMessage(sessionId, message);
      return;
    }

    if (message.type === 'system') {
      this.handleSystemMessage(sessionId, message);
      return;
    }

    await this.refreshRuntimeMetadata(sessionId);
    this.emitRunState(sessionId);
  }

  private handlePartialAssistantMessage(
    sessionId: number,
    message: SDKPartialAssistantMessage,
  ): void {
    const run = this.activeRuns.get(sessionId);
    if (!run) {
      return;
    }

    const event = message.event as Record<string, any>;
    if (event.type === 'message_start') {
      const streamedMessageId = event.message?.id;
      if (typeof streamedMessageId === 'string' && streamedMessageId) {
        run.currentStreamMessageId = streamedMessageId;
      }
      return;
    }

    if (event.type === 'message_stop') {
      run.partialAssistantItems.clear();
      run.partialThinkingItems.clear();
      run.currentStreamMessageId = null;
      return;
    }

    const streamMessageId = run.currentStreamMessageId ?? message.uuid;
    const blockKey = `${streamMessageId}:${String(event.index ?? 0)}`;
    const receivedAt = this.resolveMessageTimestamp(message);

    if (event.type === 'content_block_start') {
      const contentBlock = event.content_block as Record<string, any>;
      if (contentBlock?.type === 'text') {
        const item: ClaudeTranscriptItem = {
          id: blockKey,
          kind: 'assistant',
          content: '',
          sourceMessageId: streamMessageId,
          transcriptMessageId: message.uuid,
          timestamp: receivedAt,
          receivedAt,
        };
        run.partialAssistantItems.set(blockKey, item.id);
        this.pushItem(sessionId, item, 'message_start');
      } else if (contentBlock?.type === 'thinking') {
        const item: ClaudeTranscriptItem = {
          id: blockKey,
          kind: 'thinking',
          content: '',
          sourceMessageId: streamMessageId,
          transcriptMessageId: message.uuid,
          timestamp: receivedAt,
          receivedAt,
        };
        run.partialThinkingItems.set(blockKey, item.id);
        this.pushItem(sessionId, item, 'thinking_start');
      }
      return;
    }

    if (event.type === 'content_block_delta') {
      const delta = event.delta as Record<string, any>;
      if (delta?.type === 'text_delta') {
        const itemId = run.partialAssistantItems.get(blockKey);
        if (itemId && delta.text) {
          this.appendDelta(sessionId, itemId, delta.text, 'message_delta');
        } else if (delta.text) {
          this.logger.debug(
            `Claude stream delta dropped session=${sessionId} blockKey=${blockKey} reason=missing_assistant_item`,
          );
        }
      } else if (delta?.type === 'thinking_delta') {
        const itemId = run.partialThinkingItems.get(blockKey);
        if (itemId && delta.thinking) {
          this.appendDelta(sessionId, itemId, delta.thinking, 'thinking_delta');
        } else if (delta.thinking) {
          this.logger.debug(
            `Claude stream delta dropped session=${sessionId} blockKey=${blockKey} reason=missing_thinking_item`,
          );
        }
      }
      return;
    }

    if (event.type === 'content_block_stop') {
      const assistantItemId = run.partialAssistantItems.get(blockKey);
      if (assistantItemId) {
        this.emitEvent({
          type: 'message_complete',
          payload: { sessionId, itemId: assistantItemId },
        });
      }

      const thinkingItemId = run.partialThinkingItems.get(blockKey);
      if (thinkingItemId) {
        this.emitEvent({
          type: 'thinking_complete',
          payload: { sessionId, itemId: thinkingItemId },
        });
      }
    }
  }

  private async handleAssistantMessage(
    sessionId: number,
    message: SDKAssistantMessage,
  ): Promise<void> {
    const content = Array.isArray(message.message.content)
      ? message.message.content
      : [];
    const run = this.activeRuns.get(sessionId);
    const receivedAt = this.resolveMessageTimestamp(message);
    const streamMessageId =
      message.message.id ?? run?.currentStreamMessageId ?? message.uuid;
    this.registerParallelMcpPermissionBatches(content, run);
    let assistantPartOrdinal = 0;
    let thinkingPartOrdinal = 0;
    for (const [partIndex, part] of (
      content as Array<Record<string, any>>
    ).entries()) {
      if (part.type === 'text' && typeof part.text === 'string') {
        const partialKey = this.resolvePartialContentBlockKey(
          run,
          'assistant',
          streamMessageId,
          partIndex,
          assistantPartOrdinal,
        );
        const partialId = partialKey
          ? run?.partialAssistantItems.get(partialKey)
          : undefined;
        if (partialId && partialKey) {
          const item = this.findLiveItem(sessionId, partialId);
          if (item && item.content !== part.text) {
            const suffix = part.text.slice(item.content?.length ?? 0);
            if (suffix) {
              this.appendDelta(sessionId, partialId, suffix, 'message_delta');
            }
          }
          run?.partialAssistantItems.delete(partialKey);
          this.emitEvent({
            type: 'message_complete',
            payload: { sessionId, itemId: partialId },
          });
        } else {
          const id = `${streamMessageId}:assistant:${partIndex}`;
          const previous = this.findLiveItem(sessionId, id);
          const item: ClaudeTranscriptItem = {
            id: previous && previous.transcriptMessageId !== message.uuid ? `${id}:${message.uuid}` : id,
            kind: 'assistant',
            agentId: message.agent_id,
            content: part.text,
            parentToolUseId: message.parent_tool_use_id ?? undefined,
            sourceMessageId: streamMessageId,
            transcriptMessageId: message.uuid,
            timestamp: receivedAt,
            receivedAt,
          };
          this.pushItem(sessionId, item, 'message_start');
          this.emitEvent({
            type: 'message_complete',
            payload: { sessionId, itemId: item.id },
          });
        }
        assistantPartOrdinal += 1;
      } else if (
        part.type === 'thinking' &&
        typeof part.thinking === 'string'
      ) {
        const partialKey = this.resolvePartialContentBlockKey(
          run,
          'thinking',
          streamMessageId,
          partIndex,
          thinkingPartOrdinal,
        );
        const partialId = partialKey
          ? run?.partialThinkingItems.get(partialKey)
          : undefined;
        if (partialId && partialKey) {
          const item = this.findLiveItem(sessionId, partialId);
          if (item && item.content !== part.thinking) {
            const suffix = part.thinking.slice(item.content?.length ?? 0);
            if (suffix) {
              this.appendDelta(sessionId, partialId, suffix, 'thinking_delta');
            }
          }
          run?.partialThinkingItems.delete(partialKey);
          this.emitEvent({
            type: 'thinking_complete',
            payload: { sessionId, itemId: partialId },
          });
        } else {
          const id = `${streamMessageId}:thinking:${partIndex}`;
          const previous = this.findLiveItem(sessionId, id);
          const item: ClaudeTranscriptItem = {
            id: previous && previous.transcriptMessageId !== message.uuid ? `${id}:${message.uuid}` : id,
            kind: 'thinking',
            agentId: message.agent_id,
            content: part.thinking,
            parentToolUseId: message.parent_tool_use_id ?? undefined,
            sourceMessageId: streamMessageId,
            transcriptMessageId: message.uuid,
            timestamp: receivedAt,
            receivedAt,
          };
          this.pushItem(sessionId, item, 'thinking_start');
          this.emitEvent({
            type: 'thinking_complete',
            payload: { sessionId, itemId: item.id },
          });
        }
        thinkingPartOrdinal += 1;
      } else if (part.type === 'tool_use') {
        const providerToolInput = await this.enrichEditToolInput(
          part.name,
          part.input,
          sessionId,
        );
        const canonicalTool = canonicalizeAgentTool(
          part.name,
          providerToolInput,
        );
        const item: ClaudeTranscriptItem = {
          // Match normalizeHistory so reopening an active turn replaces the
          // saved call instead of appending a duplicate beyond its result.
          id: `${streamMessageId}:tool_use:${part.id ?? partIndex}`,
          kind: 'tool_use',
          agentId: message.agent_id,
          toolUseId: part.id,
          parentToolUseId: message.parent_tool_use_id ?? undefined,
          toolName: part.name,
          providerToolName: part.name,
          toolKind: canonicalTool.toolKind,
          toolDisplayName: canonicalTool.toolDisplayName,
          toolInput: canonicalTool.toolInput,
          providerToolInput,
          sourceMessageId: streamMessageId,
          transcriptMessageId: message.uuid,
          timestamp: receivedAt,
          receivedAt,
        };
        this.pushItem(sessionId, item, 'tool_use');
        if (
          (part.name === 'Agent' || part.name === 'Task') &&
          typeof part.id === 'string'
        ) {
          const state = this.ensureRuntimeState(sessionId);
          state.agentAssignments.set(part.id, {
            ...part.input,
            parentAgentId: message.agent_id,
          });
          while (state.agentAssignments.size > 500)
            state.agentAssignments.delete(
              state.agentAssignments.keys().next().value!,
            );
        }
        if (
          (part.name === 'Agent' || part.name === 'Task') &&
          typeof part.id === 'string' &&
          (part.input as { run_in_background?: unknown } | undefined)
            ?.run_in_background === true
        ) {
          this.ensureRuntimeState(sessionId).pendingBackgroundAgentToolUses.add(
            part.id,
          );
        }
      }
    }
  }

  private registerParallelMcpPermissionBatches(
    content: unknown[],
    run: ActiveRunState | undefined,
  ): void {
    if (!run) return;
    run.permissionBatchesByToolUseId ??= new Map();
    const itemsByToolName = new Map<
      string,
      NonNullable<ClaudePermissionRequest['batch']>
    >();

    for (const part of content as Array<Record<string, unknown>>) {
      if (
        part['type'] !== 'tool_use' ||
        typeof part['id'] !== 'string' ||
        typeof part['name'] !== 'string' ||
        !part['name'].startsWith('mcp__')
      ) {
        continue;
      }
      const canonical = canonicalizeAgentTool(part['name'], part['input']);
      const items = itemsByToolName.get(part['name']) ?? [];
      items.push({
        toolUseId: part['id'],
        toolName: part['name'],
        toolDisplayName: canonical.toolDisplayName,
        input: canonical.toolInput,
      });
      itemsByToolName.set(part['name'], items);
    }

    for (const items of itemsByToolName.values()) {
      if (items.length < 2) continue;
      const batch: ActivePermissionBatch = { items };
      for (const item of items) {
        run.permissionBatchesByToolUseId.set(item.toolUseId, batch);
      }
    }
  }

  private async enrichEditToolInput(
    toolName: string,
    input: unknown,
    sessionId: number,
  ): Promise<unknown> {
    const normalized = toolName.toLowerCase().replace(/[_\-]/g, '');
    const isEdit =
      normalized === 'edit' ||
      normalized === 'strreplace' ||
      normalized === 'strreplacebasededittool' ||
      normalized === 'strreplacebasedeittool';
    const isMultiEdit = normalized === 'multiedit';
    if (!isEdit && !isMultiEdit) return input;

    const record =
      input && typeof input === 'object' && !Array.isArray(input)
        ? (input as Record<string, unknown>)
        : null;
    if (!record) return input;

    const worktreePath = this.activeRuns.get(sessionId)?.worktreePath;
    if (!worktreePath) return input;

    const rawPath =
      typeof record['file_path'] === 'string'
        ? record['file_path']
        : typeof record['filePath'] === 'string'
          ? record['filePath']
          : typeof record['path'] === 'string'
            ? record['path']
            : null;
    if (!rawPath) return input;

    const absolutePath = rawPath.startsWith('/')
      ? rawPath
      : join(worktreePath, rawPath);

    try {
      const content = await readFile(absolutePath, 'utf-8');

      if (isEdit) {
        const oldString =
          typeof record['old_string'] === 'string'
            ? record['old_string']
            : null;
        if (!oldString) return input;
        const idx = content.indexOf(oldString);
        if (idx === -1) return input;
        const startLine = content.slice(0, idx).split('\n').length;
        return { ...record, __startLine: startLine };
      }

      // multiedit: enrich each entry in the edits array
      const rawEdits = Array.isArray(record['edits']) ? record['edits'] : null;
      if (!rawEdits) return input;
      const enrichedEdits = rawEdits.map((edit) => {
        if (!edit || typeof edit !== 'object' || Array.isArray(edit))
          return edit;
        const e = edit as Record<string, unknown>;
        const oldStr =
          typeof e['old_string'] === 'string' ? e['old_string'] : null;
        if (!oldStr) return edit;
        const idx = content.indexOf(oldStr);
        if (idx === -1) return edit;
        const startLine = content.slice(0, idx).split('\n').length;
        return { ...e, __startLine: startLine };
      });
      return { ...record, edits: enrichedEdits };
    } catch {
      return input;
    }
  }

  private handleUserMessage(sessionId: number, message: SDKUserMessage): void {
    if (
      message.isSynthetic === true &&
      isImageSourceNote(message.message.content)
    ) {
      return;
    }
    const content = Array.isArray(message.message.content)
      ? message.message.content
      : typeof message.message.content === 'string'
        ? [{ type: 'text', text: message.message.content }]
        : [];
    const authoredAt = this.resolveMessageTimestamp(message);

    for (const [partIndex, part] of (
      content as Array<Record<string, any>>
    ).entries()) {
      if (part.type === 'tool_result') {
        this.reconcileResolvedPermissionFromToolResult(
          sessionId,
          part.tool_use_id,
        );
        const normalizedResult = normalizeToolResultContent(part.content);
        const assignment = typeof part.tool_use_id === 'string'
          ? this.ensureRuntimeState(sessionId).agentAssignments.get(part.tool_use_id) : undefined;
        const receipt = assignment ? claudeAgentReceipt(message.tool_use_result, normalizedResult.content ?? '', Boolean(part.is_error)) : undefined;
        const item: ClaudeTranscriptItem = {
          id: `${message.uuid ?? randomUUID()}:tool_result:${part.tool_use_id ?? partIndex}`,
          kind: 'tool_result',
          agentId: message.agent_id,
          providerToolResult: message.tool_use_result,
          ...(receipt ? { nativeTask: receipt } : {}),
          toolUseId: part.tool_use_id,
          parentToolUseId: message.parent_tool_use_id ?? undefined,
          content: normalizedResult.content,
          ...(normalizedResult.images.length
            ? { images: normalizedResult.images }
            : {}),
          isError: Boolean(part.is_error),
          transcriptMessageId: message.uuid,
          timestamp: authoredAt,
          authoredAt,
        };
        this.pushItem(sessionId, item, 'tool_result');
        if (assignment && receipt) this.reconcileAgentResult(sessionId, part.tool_use_id, assignment, receipt, authoredAt);
      } else if (
        part.type === 'text' &&
        typeof part.text === 'string' &&
        this.stripInjectedWorktreeContext(part.text).trim()
      ) {
        // Stream user text turns live so programmatically-submitted prompts
        // (e.g. from the agent itself) appear immediately instead of only
        // after the run completes and history syncs. The id/sourceMessageId
        // mirror normalizeHistory so the live item dedupes cleanly against the
        // persisted history item once the transcript reloads.
        const messageId = message.uuid ?? randomUUID();
        const strippedText = this.stripInjectedWorktreeContext(part.text);
        const display = claudeUserDisplay(strippedText, message);
        if (!display) continue;
        const item: ClaudeTranscriptItem = {
          id: `${messageId}:user:${partIndex}`,
          ...display,
          agentId: message.agent_id,
          parentToolUseId: message.parent_tool_use_id ?? undefined,
          sourceMessageId: message.uuid,
          transcriptMessageId: message.uuid,
          timestamp: authoredAt,
          authoredAt,
        };
        if (item.agentMessage?.senderId) {
          const message = item.agentMessage;
          const agents = this.ensureRuntimeState(sessionId).subagents;
          const byId = agents.find(agent => agent.agentId === message.senderId);
          const byName = byId ? [] : agents.filter(agent => agent.displayName === message.senderId);
          const sender = byId ?? (byName.length === 1 ? byName[0] : undefined);
          if (sender) Object.assign(item, claudeAgentMessageDisplay({ ...message, senderId: sender.agentId }, sender.displayName));
        }
        if (item.claudeTaskNotice) {
          const task = this.ensureRuntimeState(sessionId).subagents.find(agent => agent.agentId === item.claudeTaskNotice?.taskId ||
            (!!agent.parentToolUseId && agent.parentToolUseId === item.claudeTaskNotice?.toolUseId));
          if (task) Object.assign(item, claudeTaskNotice({
            task_id: item.claudeTaskNotice.taskId, status: item.claudeTaskNotice.status, summary: item.claudeTaskNotice.summary,
            result: item.claudeTaskNotice.result,
            tool_use_id: task.parentToolUseId,
          }, task.taskTitle ?? task.displayName, task.agentId));
        }
        if (item.notice) this.publishTranscriptNotice(sessionId, item);
        else this.pushItem(sessionId, item);
      }
    }
  }

  private reconcileAgentResult(
    sessionId: number,
    toolUseId: string,
    assignment: Record<string, unknown>,
    receipt: NonNullable<ClaudeTranscriptItem['nativeTask']>,
    timestamp: string,
  ): void {
    const state = this.ensureRuntimeState(sessionId);
    const id = receipt.agentId, asyncLaunch = receipt.status === 'running', failed = receipt.status === 'error';
    const task = state.tasks.find((item) => item.toolUseId === toolUseId);
    const existing = state.subagents.find((item) => item.agentId === id);
    if (
      task &&
      !asyncLaunch &&
      !task.isBackgrounded &&
      isLiveClaudeTask(task)
    ) {
      const ended = this.upsertTask(sessionId, {
        taskId: task.taskId,
        runId: task.runId,
        status: failed ? 'failed' : 'completed',
        summary: receipt.detail,
        updatedAt: timestamp,
      });
      this.syncTaskBackgroundWork(sessionId, ended, receipt.model);
      this.emitEvent({
        type: 'task_updated',
        payload: { sessionId, task: ended },
      });
      return;
    }
    const result = task
      ? taskSubagent(task, existing, assignment)
      : {
          agentId: id,
          agentType:
            typeof assignment.subagent_type === 'string'
              ? assignment.subagent_type
              : (existing?.agentType ?? 'general-purpose'),
          displayName:
            typeof assignment.name === 'string'
              ? assignment.name
              : typeof assignment.description === 'string'
                ? assignment.description
                : undefined,
          prompt:
            typeof assignment.prompt === 'string'
              ? assignment.prompt
              : undefined,
          parentToolUseId: toolUseId,
          status: asyncLaunch ? ('started' as const) : ('stopped' as const),
          executionStatus: asyncLaunch
            ? ('running' as const)
            : failed
              ? ('error' as const)
              : ('completed' as const),
          timestamp,
        };
    this.publishSubagent(sessionId, {
      ...result,
      ...(receipt.model ? { model: receipt.model } : {}),
      ...(receipt.detail ? { lastAssistantMessage: receipt.detail } : {}),
    });
  }

  private reconcileResolvedPermissionFromToolResult(
    sessionId: number,
    toolUseId: unknown,
  ): void {
    if (typeof toolUseId !== 'string' || !toolUseId) {
      return;
    }

    const state = this.ensureRuntimeState(sessionId);
    const pending = state.pendingPermissionRequest;
    if (!pending || pending.toolUseId !== toolUseId) {
      return;
    }

    const run = this.activeRuns.get(sessionId);
    const stillActive = run
      ? [...run.permissionRequests.values()].some(
          (request) => request.request.toolUseId === toolUseId,
        )
      : false;
    if (stillActive) {
      return;
    }

    state.pendingPermissionRequest = null;
    if (!state.pendingUserInputRequest) {
      state.runPhase = 'running';
      state.sessionState = 'running';
    }
    this.emitRunState(sessionId);
  }

  private handleResultMessage(
    sessionId: number,
    message: SDKResultMessage,
  ): void {
    if (this.invalidatedSessions.has(sessionId)) {
      return;
    }

    const run = this.activeRuns.get(sessionId);
    if (run?.interruptRequested) {
      return;
    }

    const state = this.ensureRuntimeState(sessionId);
    state.llmRunCount += 1;
    const resultUsage = (
      message as {
        usage?: { total_tokens?: number | null };
      }
    ).usage;
    const totalTokens =
      resultUsage && typeof resultUsage.total_tokens === 'number'
        ? resultUsage.total_tokens
        : null;
    const runId = run?.runId ?? 'unknown';
    this.logger.log(
      `Claude result complete session=${sessionId} run=${runId} totalTokens=${totalTokens ?? 'n/a'} runCount=${state.llmRunCount} isError=${Boolean(message.is_error)}`,
    );

    const stopped = message.terminal_reason === 'aborted_streaming' || message.terminal_reason === 'aborted_tools';
    if (stopped) {
      if (message.uuid && !state.liveItems.some(item => item.notice?.kind === 'interruption'))
        this.publishTranscriptNotice(sessionId, {
          ...transcriptNotice('interruption', 'Claude stopped'),
          id: message.uuid, timestamp: this.resolveMessageTimestamp(message),
        });
    } else if (message.is_error) {
      const subtypeFallback =
        message.subtype === 'error_max_turns'
          ? 'Reached maximum turn limit'
          : message.subtype === 'error_max_budget_usd'
            ? 'Reached cost budget limit'
            : message.subtype === 'error_max_structured_output_retries'
              ? 'Structured output retries exceeded'
              : 'Run failed';
      const errorMessage =
        ('errors' in message ? message.errors.join('\n') : '') ||
        subtypeFallback;
      state.lastError = errorMessage;
      if (message.uuid) this.publishTranscriptNotice(sessionId, {
        ...transcriptNotice('notification', 'Claude request failed', errorMessage, 'danger'),
        id: message.uuid, timestamp: this.resolveMessageTimestamp(message),
      });
      // If the error indicates that the stored session no longer exists
      // (e.g. corrupted file or Claude Code pruned the conversation), reset
      // the session ID so the next run starts a fresh session instead of
      // hitting the same error repeatedly.
      if (state.claudeSessionId && this.isStaleSessionIdError(errorMessage)) {
        this.resetStaleClaudeSessionId(sessionId, state);
      }
      this.emitEvent({
        type: 'error',
        payload: { sessionId, message: errorMessage },
      });
    }

    state.sessionState = 'idle';
    this.finishRun(sessionId, !stopped && !message.is_error);
  }

  private handleSystemMessage(
    sessionId: number,
    message: SDKMessage & { type: 'system' },
  ): void {
    if (message.subtype !== 'task_started' && message.subtype !== 'task_notification') {
      const notice = claudeSystemDisplay(message);
      if (notice && message.uuid) this.publishTranscriptNotice(sessionId, {
        ...notice, id: message.uuid, timestamp: this.resolveMessageTimestamp(message),
        transcriptMessageId: message.uuid,
        agentId: 'agent_id' in message && typeof message.agent_id === 'string' ? message.agent_id : undefined,
      });
    }
    switch (message.subtype) {
      case 'init':
        this.handleSessionInitMessage(sessionId, message);
        return;
      case 'status':
        this.handleStatusMessage(sessionId, message);
        return;
      case 'session_state_changed':
        this.handleSessionStateChangedMessage(sessionId, message);
        return;
      case 'notification':
        this.handleNotificationMessage(sessionId, message);
        return;
      case 'api_retry':
        this.handleApiRetryMessage(sessionId, message);
        return;
      case 'plugin_install':
        this.handlePluginInstallMessage(sessionId, message);
        return;
      case 'hook_started':
        this.handleHookStartedMessage(sessionId, message);
        return;
      case 'hook_progress':
        this.handleHookProgressMessage(sessionId, message);
        return;
      case 'hook_response':
        this.handleHookResponseMessage(sessionId, message);
        return;
      case 'background_tasks_changed':
        this.handleBackgroundTasksChanged(sessionId, message);
        return;
      case 'task_started':
        this.handleTaskStartedMessage(sessionId, message);
        return;
      case 'task_updated':
        this.handleTaskUpdatedMessage(sessionId, message);
        return;
      case 'task_progress':
        this.handleTaskProgressMessage(sessionId, message);
        return;
      case 'task_notification':
        this.handleTaskNotificationMessage(sessionId, message);
        return;
      case 'files_persisted':
        this.handleFilesPersistedEvent(sessionId, message);
        return;
      case 'memory_recall':
        this.handleMemoryRecallMessage(sessionId, message);
        return;
      case 'elicitation_complete':
        this.handleElicitationCompleteMessage(sessionId, message);
        return;
      case 'compact_boundary':
        this.handleCompactBoundaryMessage(sessionId, message);
        return;
      case 'mirror_error':
        this.handleMirrorErrorMessage(sessionId, message);
        return;
      case 'local_command_output':
      case 'informational':
      case 'permission_denied':
      case 'model_refusal_fallback':
      case 'model_refusal_no_fallback':
        return;
      default:
        void this.refreshRuntimeMetadata(sessionId).finally(() => {
          this.emitRunState(sessionId);
        });
    }
  }

  private handleSessionInitMessage(
    sessionId: number,
    message: SDKSystemMessage,
  ): void {
    const state = this.ensureRuntimeState(sessionId);
    const metadata: ClaudeRuntimeSessionMetadata = {
      cwd: message.cwd,
      model: message.model,
      permissionMode: message.permissionMode,
      claudeCodeVersion: message.claude_code_version,
      outputStyle: message.output_style,
      apiKeySource: String(message.apiKeySource),
      tools: [...message.tools],
      slashCommands: [...message.slash_commands],
      skills: [...message.skills],
      agents: [...(message.agents ?? [])],
      fastModeState: message.fast_mode_state ?? null,
      mcpServers: message.mcp_servers.map((server) => ({
        name: server.name,
        status: server.status,
      })),
      plugins: message.plugins.map((plugin) => ({
        name: plugin.name,
        path: plugin.path,
      })),
    };

    state.sessionMetadata = metadata;
    this.sessionRuntimes
      .get(sessionId)
      ?.setCliVersion(metadata.claudeCodeVersion);
    // The SDK only reports plan limits for claude.ai subscription auth. If a
    // session is backed by an API key, never carry a quota card into it.
    if (!allowsClaudePlanUsage(metadata.apiKeySource) && state.planUsage) {
      state.planUsage = null;
      this.emitEvent({
        type: 'plan_usage',
        payload: { sessionId, planUsage: null },
      });
    }
    if (message.permissionMode === 'plan') {
      state.planMode = true;
    }
    // init/context report the wire ID, which loses custom labels and model
    // capabilities if it replaces the alias chosen in the catalog.
    state.selectedModel ??= this.catalogModelId(state, metadata.model);
    this.emitEvent({
      type: 'session_metadata',
      payload: { sessionId, metadata },
    });
    this.emitRunState(sessionId);
  }

  private handleStatusMessage(
    sessionId: number,
    message: SDKStatusMessage,
  ): void {
    const state = this.ensureRuntimeState(sessionId);
    const runtimeStatus: ClaudeRuntimeStatus = {
      status: message.status,
      permissionMode: message.permissionMode,
      compactResult: message.compact_result,
      compactError: message.compact_error,
    };

    state.runtimeStatus = runtimeStatus;
    if (message.permissionMode === 'plan') {
      state.planMode = true;
    }
    if (message.permissionMode && state.sessionMetadata) {
      state.sessionMetadata = {
        ...state.sessionMetadata,
        permissionMode: message.permissionMode,
      };
    }

    this.emitEvent({
      type: 'runtime_status',
      payload: { sessionId, status: runtimeStatus },
    });
    this.emitRunState(sessionId);
  }

  private handleSessionStateChangedMessage(
    sessionId: number,
    message: SDKSessionStateChangedMessage,
  ): void {
    const state = this.ensureRuntimeState(sessionId);
    const run = this.activeRuns.get(sessionId);

    // 'running' with no registered run is the CLI starting a turn on its own,
    // typically to report a finished background task. Register a background
    // run for it right away, before the model produces any output: until then
    // the session would look idle and could be shut down mid-turn. The run
    // always has an owner that ends it, because the CLI follows every
    // 'running' with 'idle' (handled below), and process closure retires it
    // too. Turns we submit are registered before their input is sent, so they
    // never reach this branch.
    if (!run && message.state === 'running') {
      this.ensureActiveRunForCallback(sessionId, state);
      return;
    }

    // Conversely, 'idle' from the SDK is authoritative that the agent loop
    // concluded. For an autonomous background run that is a second completion
    // path alongside the result message — without it, a resume whose result we
    // never see could otherwise keep an already-idle parent marked running.
    if (run?.isBackground && message.state === 'idle') {
      state.sessionState = 'idle';
      this.logger.log(
        `Claude background run closed by session state session=${sessionId} run=${run.runId}`,
      );
      this.finishRun(sessionId, true);
      return;
    }

    state.sessionState = message.state;
    if (state.runPhase !== 'error') {
      state.runPhase =
        message.state === 'requires_action'
          ? state.pendingPermissionRequest &&
            (this.childPermissionIsBackground(
              state,
              state.pendingPermissionRequest,
            ) ||
              (state.pendingPermissionRequest.agentId && !run))
            ? run
              ? 'running'
              : 'idle'
            : 'waiting'
          : message.state === 'running'
            ? 'running'
            : 'idle';
    }
    this.emitRunState(sessionId);
  }

  private handleNotificationMessage(
    sessionId: number,
    message: SDKNotificationMessage,
  ): void {
    const state = this.ensureRuntimeState(sessionId);
    const notification: ClaudeNotification = {
      key: message.key,
      text: message.text,
      priority: message.priority,
      color: message.color,
      timeoutMs: message.timeout_ms,
      timestamp: new Date().toISOString(),
    };

    state.notifications = this.appendRecent(
      state.notifications,
      notification,
      MAX_RECENT_NOTIFICATIONS,
    );
    this.emitEvent({
      type: 'notification',
      payload: { sessionId, notification },
    });
  }

  private handleApiRetryMessage(
    sessionId: number,
    message: SDKAPIRetryMessage,
  ): void {
    const state = this.ensureRuntimeState(sessionId);
    const retry: ClaudeApiRetry = {
      attempt: message.attempt,
      maxRetries: message.max_retries,
      retryDelayMs: message.retry_delay_ms,
      errorStatus: message.error_status,
      error: message.error,
      timestamp: new Date().toISOString(),
    };
    state.latestApiRetry = retry;
    this.emitEvent({
      type: 'api_retry',
      payload: { sessionId, retry },
    });
  }

  private handlePluginInstallMessage(
    sessionId: number,
    message: SDKPluginInstallMessage,
  ): void {
    const state = this.ensureRuntimeState(sessionId);
    const progress: ClaudePluginInstallProgress = {
      status: message.status,
      name: message.name,
      error: message.error,
      timestamp: new Date().toISOString(),
    };
    state.latestPluginInstall = progress;
    this.emitEvent({
      type: 'plugin_install',
      payload: { sessionId, progress },
    });
  }

  private handleHookStartedMessage(
    sessionId: number,
    message: SDKHookStartedMessage,
  ): void {
    const startedAt = new Date().toISOString();
    const hook = this.upsertHookExecution(sessionId, {
      hookId: message.hook_id,
      hookName: message.hook_name,
      hookEvent: message.hook_event,
      status: 'running',
      startedAt,
      updatedAt: startedAt,
    });
    this.logger.debug(
      `Claude hook started session=${sessionId} hookId=${message.hook_id} hookName=${message.hook_name} hookEvent=${message.hook_event}${this.formatHookMessageDetails(message)}`,
    );
    this.emitEvent({ type: 'hook_started', payload: { sessionId, hook } });
  }

  private handleHookProgressMessage(
    sessionId: number,
    message: SDKHookProgressMessage,
  ): void {
    const updatedAt = new Date().toISOString();
    const hook = this.upsertHookExecution(sessionId, {
      hookId: message.hook_id,
      hookName: message.hook_name,
      hookEvent: message.hook_event,
      status: 'running',
      output: message.output,
      stdout: message.stdout,
      stderr: message.stderr,
      updatedAt,
    });
    this.logger.debug(
      `Claude hook progress session=${sessionId} hookId=${message.hook_id} hookName=${message.hook_name} hookEvent=${message.hook_event} elapsedMs=${this.computeHookElapsedMs(hook, updatedAt)} outputBytes=${this.byteLength(message.output)} stdoutBytes=${this.byteLength(message.stdout)} stderrBytes=${this.byteLength(message.stderr)}${this.formatHookMessageDetails(message)}`,
    );
    this.emitEvent({ type: 'hook_progress', payload: { sessionId, hook } });
  }

  private handleHookResponseMessage(
    sessionId: number,
    message: SDKHookResponseMessage,
  ): void {
    const updatedAt = new Date().toISOString();
    const hook = this.upsertHookExecution(sessionId, {
      hookId: message.hook_id,
      hookName: message.hook_name,
      hookEvent: message.hook_event,
      status: message.outcome,
      output: message.output,
      stdout: message.stdout,
      stderr: message.stderr,
      exitCode: message.exit_code,
      updatedAt,
    });
    this.logger.debug(
      `Claude hook completed session=${sessionId} hookId=${message.hook_id} hookName=${message.hook_name} hookEvent=${message.hook_event} outcome=${message.outcome} exitCode=${String(message.exit_code ?? 'null')} elapsedMs=${this.computeHookElapsedMs(hook, updatedAt)} outputBytes=${this.byteLength(message.output)} stdoutBytes=${this.byteLength(message.stdout)} stderrBytes=${this.byteLength(message.stderr)}${this.formatHookMessageDetails(message)}`,
    );
    this.emitEvent({ type: 'hook_complete', payload: { sessionId, hook } });
  }

  private handleTaskStartedMessage(
    sessionId: number,
    message: SDKTaskStartedMessage,
  ): void {
    const state = this.ensureRuntimeState(sessionId);
    // The SDK's own is_backgrounded flag only ever arrives later, on a
    // task_updated patch — never on task_started. Consuming the flag we
    // captured from the originating Agent tool_use closes that gap so the
    // background-agent bar picks the task up immediately instead of only
    // after a subsequent task_updated happens to report it.
    const requestedBackground = message.tool_use_id
      ? state.pendingBackgroundAgentToolUses.delete(message.tool_use_id)
      : false;
    const task = this.upsertTask(
      sessionId,
      {
        taskId: message.task_id,
        runId: message.run_id,
        parentTaskId: message.parent_task_id,
        subagentType: message.subagent_type,
        ambient: message.ambient,
        status: 'running',
        description: message.description,
        taskType: message.task_type,
        workflowName: message.workflow_name,
        toolUseId: message.tool_use_id,
        prompt: message.prompt,
        skipTranscript: message.skip_transcript,
        isBackgrounded:
          message.is_backgrounded ?? (requestedBackground ? true : undefined),
        updatedAt: new Date().toISOString(),
      },
      true,
    );
    this.syncTaskBackgroundWork(sessionId, task);
    this.emitEvent({ type: 'task_started', payload: { sessionId, task } });
    if (task.isBackgrounded && !state.subagents.some(agent => agent.agentId === task.taskId)) {
      const notice = claudeSystemDisplay({ ...message, is_backgrounded: true });
      if (notice && message.uuid) this.publishTranscriptNotice(sessionId, {
        ...notice, id: message.uuid, timestamp: this.resolveMessageTimestamp(message),
      });
    }
  }

  /**
   * Mirrors a task into the background-work registry. Only tasks the SDK marks
   * `is_backgrounded` qualify: a foreground task blocks the turn that launched
   * it, so the session is already "running" for it.
   */
  private syncTaskBackgroundWork(
    sessionId: number,
    task: ClaudeTaskState,
    resolvedModel?: string,
  ): void {
    const state = this.ensureRuntimeState(sessionId);
    const assignment = task.toolUseId
      ? state.agentAssignments.get(task.toolUseId)
      : undefined;
    const agentTask =
      task.taskType === 'local_agent' ||
      Boolean(task.subagentType) ||
      Boolean(assignment) ||
      state.subagents.some((agent) => agent.agentId === task.taskId);
    if (agentTask) {
      const existing = state.subagents.find(
        (agent) => agent.agentId === task.taskId,
      );
      const subagent = taskSubagent(task, existing, assignment);
      if (
        subagent.status === 'started' &&
        [...state.permissionRequests.values()].some(
          (pending) => pending.request.agentId === subagent.agentId,
        )
      )
        subagent.executionStatus = 'waiting';
      if (resolvedModel) subagent.model = resolvedModel;
      this.publishSubagent(sessionId, subagent);
      state.backgroundWork = state.backgroundWork.filter(
        (item) => item.id !== `subagent:${task.taskId}`,
      );
    }
    if (state.backgroundSetAuthoritative) return;
    if (
      !task.isBackgrounded ||
      !isLiveClaudeTask(task) ||
      task.ambient ||
      task.skipTranscript
    ) {
      this.clearBackgroundWork(sessionId, `task:${task.taskId}`);
      return;
    }
    this.upsertBackgroundWork(sessionId, {
      id: `task:${task.taskId}`,
      kind: agentTask ? 'subagent' : 'task',
      label:
        task.description ||
        task.subject ||
        task.workflowName ||
        task.taskType ||
        'Background task',
      detail: task.summary ?? task.lastToolName,
      startedAt: task.startedAt,
    });
  }

  private handleBackgroundTasksChanged(
    sessionId: number,
    message: SDKBackgroundTasksChangedMessage,
  ): void {
    const state = this.ensureRuntimeState(sessionId);
    state.backgroundSetAuthoritative = true;
    const previous = new Map(
      state.backgroundWork.map((item) => [item.id, item]),
    );
    const now = new Date().toISOString();
    const existingTasks = new Map(
      state.tasks.map((task) => [task.taskId, task]),
    );
    for (const native of message.tasks) {
      const existing = existingTasks.get(native.task_id);
      const task = this.upsertTask(sessionId, {
        taskId: native.task_id,
        runId: native.run_id,
        parentTaskId: native.parent_task_id,
        taskType: native.task_type,
        subagentType: native.subagent_type,
        description: native.description,
        ambient: native.ambient,
        isBackgrounded: true,
        // Membership describes liveness, not execution status. Only a new run
        // starts running here; task edges own pauses and terminal outcomes.
        status:
          !existing || (native.run_id && native.run_id !== existing.runId)
            ? 'running'
            : undefined,
        updatedAt: now,
      });
      this.syncTaskBackgroundWork(sessionId, task);
    }
    const liveIds = new Set(message.tasks.map((task) => task.task_id));
    for (const task of state.tasks.filter(
      (task) =>
        task.isBackgrounded &&
        isLiveClaudeTask(task) &&
        !liveIds.has(task.taskId),
    )) {
      const ended = this.upsertTask(sessionId, {
        taskId: task.taskId,
        runId: task.runId,
        status: 'unavailable',
        updatedAt: now,
      });
      this.syncTaskBackgroundWork(sessionId, ended);
      this.emitEvent({
        type: 'task_updated',
        payload: { sessionId, task: ended },
      });
    }
    state.backgroundWork = message.tasks
      .filter((task) => !task.ambient)
      .map((task) => ({
        id: `task:${task.task_id}`,
        kind: task.task_type === 'local_agent' ? 'subagent' : 'task',
        label: task.description,
        startedAt: previous.get(`task:${task.task_id}`)?.startedAt ?? now,
        updatedAt: now,
      }));
    if (previous.size > state.backgroundWork.length)
      state.lastBackgroundWorkFinishedAtMs = Date.now();
    this.emitBackgroundWork(sessionId, state);
  }

  private handleTaskUpdatedMessage(
    sessionId: number,
    message: SDKTaskUpdatedMessage,
  ): void {
    const task = this.upsertTask(sessionId, {
      taskId: message.task_id,
      status: message.patch.status,
      runId: message.run_id,
      description: message.patch.description,
      endTime: message.patch.end_time,
      totalPausedMs: message.patch.total_paused_ms,
      error: message.patch.error,
      isBackgrounded: message.patch.is_backgrounded,
      updatedAt: new Date().toISOString(),
    });
    this.syncTaskBackgroundWork(sessionId, task);
    this.emitEvent({ type: 'task_updated', payload: { sessionId, task } });
  }

  private handleTaskProgressMessage(
    sessionId: number,
    message: SDKTaskProgressMessage,
  ): void {
    const task = this.upsertTask(sessionId, {
      taskId: message.task_id,
      runId: message.run_id,
      status: 'running',
      description: message.description,
      toolUseId: message.tool_use_id,
      usage: this.toTaskUsage(message.usage),
      lastToolName: message.last_tool_name,
      summary: message.summary,
      updatedAt: new Date().toISOString(),
    });
    this.syncTaskBackgroundWork(sessionId, task);
    this.emitEvent({ type: 'task_progress', payload: { sessionId, task } });
  }

  private handleTaskNotificationMessage(
    sessionId: number,
    message: SDKTaskNotificationMessage,
  ): void {
    const state = this.ensureRuntimeState(sessionId);
    const previous = state.tasks.find(item => item.taskId === message.task_id);
    const task = this.upsertTask(sessionId, {
      taskId: message.task_id,
      runId: message.run_id,
      status: message.status,
      toolUseId: message.tool_use_id,
      outputFile: message.output_file,
      summary: message.summary,
      usage: message.usage ? this.toTaskUsage(message.usage) : undefined,
      skipTranscript: message.skip_transcript,
      ambient: message.ambient,
      updatedAt: new Date().toISOString(),
    });
    this.syncTaskBackgroundWork(sessionId, task);
    this.emitEvent({ type: 'task_notification', payload: { sessionId, task } });
    const agent = state.subagents.find(agent => agent.agentId === task.taskId ||
      (!!task.toolUseId && agent.parentToolUseId === task.toolUseId));
    if (!message.uuid || task.skipTranscript || task.ambient ||
        (message.run_id && task.runId !== message.run_id) ||
        (!agent && !task.isBackgrounded && task.taskType && task.taskType !== 'local_agent') ||
        (previous?.status === task.status && previous.summary === task.summary)) return;
    const notice = claudeTaskNotice(message, agent?.taskTitle ?? task.description, agent?.agentId);
    if (notice) this.publishTranscriptNotice(sessionId, {
      ...notice, id: message.uuid, timestamp: this.resolveMessageTimestamp(message),
      transcriptMessageId: message.uuid,
      ...(agent?.parentAgentId ? { agentId: agent.parentAgentId } : {}),
    });
  }

  private handleToolProgressMessage(
    sessionId: number,
    message: SDKToolProgressMessage,
  ): void {
    const state = this.ensureRuntimeState(sessionId);
    const progress: ClaudeToolProgress = {
      toolUseId: message.tool_use_id,
      toolName: message.tool_name,
      parentToolUseId: message.parent_tool_use_id,
      elapsedTimeSeconds: message.elapsed_time_seconds,
      taskId: message.task_id,
      timestamp: new Date().toISOString(),
    };
    state.latestToolProgress = progress;
    this.emitEvent({
      type: 'tool_progress',
      payload: { sessionId, progress },
    });
  }

  private handleToolUseSummaryMessage(
    sessionId: number,
    message: SDKToolUseSummaryMessage,
  ): void {
    const state = this.ensureRuntimeState(sessionId);
    const summary: ClaudeToolUseSummary = {
      summary: message.summary,
      precedingToolUseIds: [...message.preceding_tool_use_ids],
      timestamp: new Date().toISOString(),
    };
    state.latestToolSummary = summary;
    this.emitEvent({
      type: 'tool_summary',
      payload: { sessionId, summary },
    });
  }

  private handleAuthStatusMessage(
    sessionId: number,
    message: SDKAuthStatusMessage,
  ): void {
    const state = this.ensureRuntimeState(sessionId);
    const status: ClaudeAuthStatus = {
      isAuthenticating: message.isAuthenticating,
      output: [...message.output],
      error: message.error,
    };
    state.authStatus = status;
    this.emitEvent({
      type: 'auth_status',
      payload: { sessionId, status },
    });
  }

  private refreshClaudePlanUsage(sessionId: number): Promise<void> {
    const runtime = this.sessionRuntimes.get(sessionId);
    const state = this.runtimeStates.get(sessionId);
    if (
      !runtime ||
      !state ||
      !allowsClaudePlanUsage(state.sessionMetadata?.apiKeySource) ||
      this.modelsRefreshDestroyed ||
      this.invalidatedSessions.has(sessionId)
    )
      return Promise.resolve();
    const previous = this.planUsageReads.get(runtime);
    if (previous?.pending) return previous.pending;
    if (previous && Date.now() < previous.nextReadAt)
      return Promise.resolve();

    const usageAtStart = state.planUsage;
    const read: PlanUsageRead = {
      nextReadAt: 0, failures: previous?.failures ?? 0, pending: null,
    };
    this.planUsageReads.set(runtime, read);
    read.pending = (async () => {
      try {
        const usage = await runtime.getUsage();
        read.failures = usage === undefined ? read.failures + 1 : 0;
        if (
          usage === undefined ||
          this.modelsRefreshDestroyed ||
          this.invalidatedSessions.has(sessionId) ||
          this.sessionRuntimes.get(sessionId) !== runtime ||
          this.runtimeStates.get(sessionId) !== state ||
          state.planUsage !== usageAtStart
        )
          return;
        // The native availability flag proves subscription auth even before
        // the first system:init. Explicit API-key metadata still wins.
        const planUsage = allowsClaudePlanUsage(
          state.sessionMetadata?.apiKeySource,
        )
          ? claudeSubscriptionUsage(usage)
          : null;
        if (planUsage === undefined) return;
        if (!planUsage && !state.planUsage) return;
        state.planUsage = planUsage;
        this.emitEvent({
          type: 'plan_usage',
          payload: { sessionId, planUsage },
        });
      } catch {
        // Optional telemetry may be unsupported on this CLI.
        read.failures++;
      } finally {
        read.failures = Math.min(read.failures, 5);
        read.nextReadAt = Date.now() + Math.min(
          CLAUDE_PLAN_USAGE_MAX_BACKOFF_MS,
          CLAUDE_PLAN_USAGE_TTL_MS * 2 ** Math.max(0, read.failures - 1),
        );
        read.pending = null;
      }
    })();
    return read.pending;
  }

  private handleRateLimitEvent(
    sessionId: number,
    message: SDKRateLimitEvent,
  ): void {
    const state = this.ensureRuntimeState(sessionId);
    const rateLimit: ClaudeRateLimit = {
      status: message.rate_limit_info.status,
      resetsAt: message.rate_limit_info.resetsAt,
      rateLimitType: message.rate_limit_info.rateLimitType,
      utilization: message.rate_limit_info.utilization,
      overageStatus: message.rate_limit_info.overageStatus,
      overageResetsAt: message.rate_limit_info.overageResetsAt,
      overageDisabledReason: message.rate_limit_info.overageDisabledReason,
      isUsingOverage: message.rate_limit_info.isUsingOverage,
      surpassedThreshold: message.rate_limit_info.surpassedThreshold,
    };
    state.rateLimit = rateLimit;
    // rate_limit_event is explicitly subscription-only in the Claude Agent
    // SDK. The metadata guard also protects against a stale/malformed event
    // while API-key authentication is active.
    if (allowsClaudePlanUsage(state.sessionMetadata?.apiKeySource)) {
      state.planUsage = this.toClaudePlanUsage(rateLimit, state.planUsage);
      this.emitEvent({
        type: 'plan_usage',
        payload: { sessionId, planUsage: state.planUsage },
      });
    }
    this.emitEvent({
      type: 'rate_limit',
      payload: { sessionId, rateLimit },
    });
  }

  private toClaudePlanUsage(
    rateLimit: ClaudeRateLimit,
    previous: AgentPlanUsage | null,
  ): AgentPlanUsage | null {
    const utilization =
      typeof rateLimit.utilization === 'number' &&
      Number.isFinite(rateLimit.utilization)
        ? rateLimit.utilization
        : rateLimit.status === 'rejected'
          ? 1
          : null;
    if (utilization === null) return previous;
    const id = rateLimit.rateLimitType ?? 'plan';
    const remainingPercentage = Math.max(
      0,
      Math.min(100, Math.round((1 - utilization) * 100)),
    );
    const labels: Record<string, string> = {
      five_hour: '5-hour limit',
      seven_day: 'Weekly limit',
      seven_day_opus: 'Weekly Opus limit',
      seven_day_sonnet: 'Weekly Sonnet limit',
      overage: 'Extra usage',
      plan: 'Plan usage',
    };
    const windows = [
      ...(previous?.provider === 'claude'
        ? previous.windows.filter((window) => window.id !== id)
        : []),
      {
        id,
        label: labels[id] ?? 'Plan usage',
        remainingPercentage,
        resetsAt: rateLimit.resetsAt ?? null,
      },
    ].sort((left, right) => {
      const order = [
        'five_hour',
        'seven_day',
        'seven_day_sonnet',
        'seven_day_opus',
        'overage',
      ];
      const leftIndex = order.indexOf(left.id);
      const rightIndex = order.indexOf(right.id);
      return (
        (leftIndex < 0 ? order.length : leftIndex) -
        (rightIndex < 0 ? order.length : rightIndex)
      );
    });
    const lowestRemaining = Math.min(
      ...windows.map((window) => window.remainingPercentage),
    );

    return {
      provider: 'claude',
      planName: previous?.planName ?? null,
      status:
        rateLimit.status === 'rejected' || lowestRemaining <= 0
          ? 'exhausted'
          : rateLimit.status === 'allowed_warning' || lowestRemaining <= 20
            ? 'warning'
            : 'available',
      windows,
      credits: null,
      updatedAt: new Date().toISOString(),
    };
  }

  private handleFilesPersistedEvent(
    sessionId: number,
    message: SDKFilesPersistedEvent,
  ): void {
    const state = this.ensureRuntimeState(sessionId);
    const files: ClaudeFilesPersisted = {
      files: message.files.map((file) => ({
        filename: file.filename,
        fileId: file.file_id,
      })),
      failed: message.failed.map((file) => ({
        filename: file.filename,
        error: file.error,
      })),
      processedAt: message.processed_at,
      timestamp: new Date().toISOString(),
    };
    state.latestFilesPersisted = files;
    this.emitEvent({
      type: 'files_persisted',
      payload: { sessionId, files },
    });
  }

  private handleMemoryRecallMessage(
    sessionId: number,
    message: SDKMemoryRecallMessage,
  ): void {
    const state = this.ensureRuntimeState(sessionId);
    const recall: ClaudeMemoryRecall = {
      mode: message.mode,
      memories: message.memories.map((memory) => ({
        path: memory.path,
        scope: memory.scope,
        content: memory.content,
      })),
      timestamp: new Date().toISOString(),
    };
    state.latestMemoryRecall = recall;
    this.emitEvent({
      type: 'memory_recall',
      payload: { sessionId, recall },
    });
  }

  private handleElicitationCompleteMessage(
    sessionId: number,
    message: SDKElicitationCompleteMessage,
  ): void {
    const state = this.ensureRuntimeState(sessionId);
    const completion: ClaudeElicitationCompletion = {
      serverName: message.mcp_server_name,
      elicitationId: message.elicitation_id,
      timestamp: new Date().toISOString(),
    };
    state.latestElicitationCompletion = completion;
    this.emitEvent({
      type: 'elicitation_complete',
      payload: { sessionId, completion },
    });
  }

  private handlePromptSuggestionMessage(
    sessionId: number,
    message: SDKPromptSuggestionMessage,
  ): void {
    const state = this.ensureRuntimeState(sessionId);
    const suggestion: ClaudePromptSuggestion = {
      suggestion: message.suggestion,
      timestamp: new Date().toISOString(),
    };
    state.latestPromptSuggestion = suggestion;
    this.emitEvent({
      type: 'prompt_suggestion',
      payload: { sessionId, suggestion },
    });
  }

  private handleCompactBoundaryMessage(
    sessionId: number,
    message: SDKCompactBoundaryMessage,
  ): void {
    const state = this.ensureRuntimeState(sessionId);
    const boundary: ClaudeCompactBoundary = {
      trigger: message.compact_metadata.trigger,
      preTokens: message.compact_metadata.pre_tokens,
      postTokens: message.compact_metadata.post_tokens,
      durationMs: message.compact_metadata.duration_ms,
      preservedSegment: message.compact_metadata.preserved_segment
        ? {
            headUuid: message.compact_metadata.preserved_segment.head_uuid,
            anchorUuid: message.compact_metadata.preserved_segment.anchor_uuid,
            tailUuid: message.compact_metadata.preserved_segment.tail_uuid,
          }
        : undefined,
      timestamp: new Date().toISOString(),
    };
    state.latestCompactBoundary = boundary;
    this.emitEvent({
      type: 'compact_boundary',
      payload: { sessionId, boundary },
    });
  }

  private handleMirrorErrorMessage(
    sessionId: number,
    message: SDKMirrorErrorMessage,
  ): void {
    const state = this.ensureRuntimeState(sessionId);
    const error: ClaudeMirrorError = {
      error: message.error,
      key: {
        projectKey: message.key.projectKey,
        sessionId: message.key.sessionId,
        subpath: message.key.subpath,
      },
      timestamp: new Date().toISOString(),
    };
    state.latestMirrorError = error;
    this.emitEvent({
      type: 'mirror_error',
      payload: { sessionId, error },
    });
  }

  private handleHookEvent(
    sessionId: number,
    payload: Record<string, unknown>,
    timestamp: string,
  ): void {
    if (this.invalidatedSessions.has(sessionId)) {
      return;
    }

    const state = this.ensureRuntimeState(sessionId);
    const hookEventName =
      typeof payload['hook_event_name'] === 'string'
        ? payload['hook_event_name']
        : null;
    if (!hookEventName) {
      return;
    }

    const hookEvent: ClaudeHookEvent = {
      eventName: hookEventName,
      claudeSessionId:
        typeof payload['session_id'] === 'string'
          ? payload['session_id']
          : undefined,
      cwd: typeof payload['cwd'] === 'string' ? payload['cwd'] : undefined,
      permissionMode:
        typeof payload['permission_mode'] === 'string'
          ? payload['permission_mode']
          : undefined,
      agentId:
        typeof payload['agent_id'] === 'string'
          ? payload['agent_id']
          : undefined,
      agentType:
        typeof payload['agent_type'] === 'string'
          ? payload['agent_type']
          : undefined,
      timestamp,
      raw: payload,
    };

    state.recentHookEvents = this.appendRecent(
      state.recentHookEvents,
      hookEvent,
      MAX_RECENT_HOOK_EVENTS,
    );
    this.emitEvent({
      type: 'hook_event',
      payload: { sessionId, hookEvent },
    });

    if (
      hookEvent.claudeSessionId &&
      state.claudeSessionId !== hookEvent.claudeSessionId
    ) {
      if (state.claudeSessionId) state.notices.clear();
      state.claudeSessionId = hookEvent.claudeSessionId;
    }

    if (hookEventName === 'SubagentStart' || hookEventName === 'SubagentStop') {
      const agentId =
        typeof payload['agent_id'] === 'string' ? payload['agent_id'] : null;
      const agentType =
        typeof payload['agent_type'] === 'string'
          ? payload['agent_type']
          : null;
      if (agentId && agentType) {
        const subagent: ClaudeSubagentState = {
          agentId,
          agentType,
          status: hookEventName === 'SubagentStart' ? 'started' : 'stopped',
          transcriptPath:
            typeof payload['agent_transcript_path'] === 'string'
              ? payload['agent_transcript_path']
              : undefined,
          stopHookActive:
            typeof payload['stop_hook_active'] === 'boolean'
              ? payload['stop_hook_active']
              : undefined,
          lastAssistantMessage:
            typeof payload['last_assistant_message'] === 'string'
              ? payload['last_assistant_message']
              : undefined,
          timestamp,
        };
        const existing = state.subagents.find(
          (item) => item.agentId === agentId,
        );
        // A stop hook can block stopping. Task events, when known, own the outcome.
        this.publishSubagent(sessionId, {
          ...subagent,
          status:
            existing?.taskId || existing?.status === 'stopped'
              ? existing.status
              : subagent.status,
          executionStatus:
            existing?.taskId || existing?.status === 'stopped'
              ? existing.executionStatus
              : hookEventName === 'SubagentStart'
                ? 'running'
                : 'unavailable',
          startedAt:
            hookEventName === 'SubagentStart'
              ? (existing?.startedAt ?? timestamp)
              : existing?.startedAt,
          worktreePath:
            typeof payload.cwd === 'string' ? payload.cwd : undefined,
        });
      }
    }

    if (hookEventName === 'TaskCreated' || hookEventName === 'TaskCompleted') {
      const taskId =
        typeof payload['task_id'] === 'string' ? payload['task_id'] : null;
      const subject =
        typeof payload['task_subject'] === 'string'
          ? payload['task_subject']
          : null;
      if (taskId && subject) {
        const lifecycle: ClaudeTaskLifecycle = {
          taskId,
          event: hookEventName === 'TaskCreated' ? 'created' : 'completed',
          subject,
          description:
            typeof payload['task_description'] === 'string'
              ? payload['task_description']
              : undefined,
          teammateName:
            typeof payload['teammate_name'] === 'string'
              ? payload['teammate_name']
              : undefined,
          teamName:
            typeof payload['team_name'] === 'string'
              ? payload['team_name']
              : undefined,
          timestamp,
        };
        state.taskLifecycle = this.appendRecent(
          state.taskLifecycle,
          lifecycle,
          MAX_RECENT_TASK_LIFECYCLE,
        );
        this.upsertTask(sessionId, {
          taskId: `board:${taskId}`,
          taskType: 'task_board',
          status: hookEventName === 'TaskCreated' ? 'pending' : 'completed',
          subject,
          description: lifecycle.description,
          teammateName: lifecycle.teammateName,
          teamName: lifecycle.teamName,
          updatedAt: timestamp,
        });
        this.emitEvent({
          type: 'task_lifecycle',
          payload: { sessionId, taskLifecycle: lifecycle },
        });
      }
    }
  }

  private captureClaudeSessionId(sessionId: number, message: SDKMessage): void {
    if (this.invalidatedSessions.has(sessionId)) {
      return;
    }

    const claudeSessionId = 'session_id' in message ? message.session_id : null;
    if (!claudeSessionId) {
      return;
    }

    const state = this.ensureRuntimeState(sessionId);

    // Guard: the runtime reported a session ID that differs from the one we
    // asked it to resume.  This means Claude Code silently started a fresh
    // session instead of resuming the existing one (e.g. because a PTY
    // already held the session open when the SDK process started, or because
    // the session file is not accessible on this machine).
    //
    // • No active run (prewarm): close the mismatched runtime immediately so
    //   it cannot be picked up by a subsequent user turn.
    // • Active run: the turn already executed against the new session ID, so
    //   the transcript is stored there.  We must update the stored ID so that
    //   getHistory can find it — leaving the DB pointing at the old ID would
    //   cause the history load to return empty results after the run.
    if (state.claudeSessionId && state.claudeSessionId !== claudeSessionId) {
      if (!this.activeRuns.has(sessionId)) {
        this.logger.warn(
          `Claude started session ${claudeSessionId} instead of resuming ${state.claudeSessionId} for session ${sessionId} — discarding mismatched runtime`,
        );
        const runtime = this.sessionRuntimes.get(sessionId);
        if (runtime) {
          void runtime.close().catch(() => {});
        }
        return;
      }
      this.logger.warn(
        `Claude started session ${claudeSessionId} instead of resuming ${state.claudeSessionId} for session ${sessionId} — updating stored session id to match active run`,
      );
      // Fall through: let the normal capture path below update state and DB.
    }

    if (!this.activeRuns.has(sessionId)) {
      return;
    }
    if (state.claudeSessionId === claudeSessionId) {
      return;
    }

    if (state.claudeSessionId) state.notices.clear();
    state.claudeSessionId = claudeSessionId;
    this.emitEvent({
      type: 'session_created',
      payload: { sessionId, claudeSessionId },
    });
    void Promise.resolve(
      this.sessionsService.updateClaudeSessionId(sessionId, claudeSessionId),
    ).catch((error) => {
      this.logger.warn(
        `Failed to persist Claude session id for session ${sessionId}: ${String(error)}`,
      );
    });
  }

  /** `completed` is true only when the turn produced a successful, unaborted result. */
  private finishRun(sessionId: number, completed: boolean): void {
    if (this.invalidatedSessions.has(sessionId)) {
      this.activeRuns.delete(sessionId);
      return;
    }

    const run = this.activeRuns.get(sessionId);
    const state = this.ensureRuntimeState(sessionId);
    state.runPhase = state.lastError ? 'error' : 'idle';
    state.sessionState = 'idle';
    state.canInterrupt = false;
    this.queuedDispatches.clear(state);
    state.pendingPermissionRequest = null;
    state.pendingUserInputRequest = null;
    state.liveItems = [];
    // Deliberately does NOT prune lingering subagent items here. A result only
    // means the top-level loop finished this turn, which a `run_in_background`
    // agent outlives by design — and its task-kind counterpart is not reliably
    // marked backgrounded yet, because `is_backgrounded` only ever arrives on a
    // later task_updated, never on task_started. Dropping both trackers at that
    // moment would let the idle timer retire the process out from under a live
    // agent, which is exactly what leaves "no completion record" behind.
    // Invalidate any empty history snapshot recorded during a hydrate that fired
    // before this turn started. The blank-TUI-session guard in submitPrompt uses
    // lastHistoryItemCount===0 + lastHistorySource===null as its signal; leaving
    // those values in place after a completed turn causes it to falsely treat the
    // session as a standby TUI that never received a message, clearing claudeSessionId
    // and losing all conversation context for the next message.
    if (state.lastHistoryItemCount === 0 && state.lastHistorySource === null) {
      state.lastHistoryItemCount = null;
    }
    state.permissionRequestOrder = state.permissionRequestOrder.filter((id) =>
      state.permissionRequests.has(id),
    );
    if (run) run.permissionRequestOrder = state.permissionRequestOrder;
    this.restorePendingChildPermission(state);
    this.restorePendingUserInput(state);
    if (run) {
      this.logStartupTiming(
        sessionId,
        run.runId,
        run.startedAtMs,
        'run_complete',
        {
          hadError: Boolean(state.lastError),
        },
      );
    }
    // A user-submitted run is unregistered by submitPrompt's finally block,
    // which also drains the prompt queue. An autonomous background run has no
    // such owner, so it retires itself here — otherwise the session would stay
    // pinned as "running" and anything queued behind it would never be sent.
    if (run?.isBackground) {
      this.activeRuns.delete(sessionId);
      run.resolveCompletion();
      setImmediate(() => this.drainPendingPrompts(sessionId));
    }
    this.emitRunState(sessionId);
    this.emitEvent({ type: 'complete', payload: { sessionId } });
    if (state.surface === 'session') {
      // Session chats publish authoritative runtime activity, which replaces the
      // hook status entry that the terminal completion mark depends on. Only
      // the runtime knows this turn's outcome, so it records success itself.
      void this.claudeHooksService.updateStatus(sessionId, 'idle', { markCompletion: false });
      if (completed && run && !run.interruptRequested && !state.lastError)
        void this.sessionsService.markCompletionUnreviewed(sessionId, 'completed').catch((error: unknown) =>
          this.logger.warn(`Failed to record Claude completion for session ${sessionId}: ${String(error)}`));
    } else {
      void this.claudeHooksService.updateStatus(sessionId, 'idle');
    }
    void this.refreshRuntimeMetadata(sessionId, {
      force: true,
      reason: 'finish_run',
      runId: run?.runId,
      startedAtMs: run?.startedAtMs,
    })
      .catch(() => undefined)
      .finally(() => {
        this.emitRunState(sessionId);
      });
  }

  private finalizeInterruptedRun(sessionId: number): void {
    if (this.invalidatedSessions.has(sessionId)) {
      return;
    }

    const run = this.activeRuns.get(sessionId);
    const state = this.ensureRuntimeState(sessionId);
    if (state.liveItems.length && !state.liveItems.some(item => item.notice?.kind === 'interruption')) {
      this.publishTranscriptNotice(sessionId, {
        ...transcriptNotice('interruption', 'Stopped by user'),
        id: 'claude-interruption:' + (run?.runId ?? randomUUID()),
        timestamp: new Date().toISOString(),
      });
    }
    this.queuedDispatches.clear(state);
    state.runPhase = 'idle';
    state.sessionState = 'idle';
    state.canInterrupt = false;
    state.pendingPermissionRequest = null;
    state.pendingUserInputRequest = null;
    state.liveItems = [];
    state.lastError = null;
    state.queuePaused = state.pendingPrompts.length > 0 && !this.sentAfterStop.has(state);
    // Stopping the session stops its background work too — the interrupt goes
    // to the whole agent loop, not just the visible turn.
    this.clearAllBackgroundWork(sessionId, 'run_interrupted');
    state.permissionRequestOrder = state.permissionRequestOrder.filter((id) =>
      state.permissionRequests.has(id),
    );
    if (run) run.permissionRequestOrder = state.permissionRequestOrder;
    this.restorePendingChildPermission(state);
    this.emitRunState(sessionId);
    this.emitEvent({ type: 'complete', payload: { sessionId } });
    void this.claudeHooksService.updateStatus(sessionId, 'idle', {
      markCompletion: false,
    });
    void this.refreshRuntimeMetadata(sessionId, {
      reason: 'interrupt_finalize',
    })
      .catch(() => undefined)
      .finally(() => {
        this.emitRunState(sessionId);
      });
  }

  private isIgnorableInterruptedRunError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    const normalized = message.toLowerCase();

    return (
      normalized.includes('request was aborted') ||
      normalized.includes('aborted') ||
      normalized.includes('fetchrequestcanceledexception') ||
      (normalized.includes('/v1/messages/count_tokens') &&
        normalized.includes('unknown compliance rule'))
    );
  }

  private resetStaleClaudeSessionId(
    sessionId: number,
    state: RuntimeState,
  ): void {
    state.notices.clear();
    state.claudeSessionId = null;
    void this.sessionsService
      .updateClaudeSessionId(sessionId, '-1')
      .catch((err) => {
        this.logger.warn(
          `Failed to reset stale claudeSessionId for session ${sessionId}: ${String(err)}`,
        );
      });
  }

  // Returns true when an error message indicates that the stored Claude session
  // ID no longer refers to a valid conversation (e.g. the file was deleted, the
  // session was pruned by Claude Code, or a resume was attempted against a
  // session that never existed).  Detecting this lets us reset the stored ID so
  // the next run starts a fresh session instead of failing repeatedly.
  private isStaleSessionIdError(errorMessage: string): boolean {
    const normalized = errorMessage.toLowerCase();
    return (
      normalized.includes('does not exist') ||
      normalized.includes('session not found') ||
      normalized.includes('no such session') ||
      normalized.includes('could not be found') ||
      normalized.includes('no conversation found')
    );
  }

  private ensureRuntimeState(
    sessionId: number,
    claudeSessionId?: string | null,
    modelSelection?: schema.ClaudeModelSelection | null,
    agentSelection?: schema.SessionAgentSelection | null,
  ): RuntimeState {
    const existing = this.runtimeStates.get(sessionId);
    if (existing) {
      if (claudeSessionId && claudeSessionId !== '-1') {
        if (existing.claudeSessionId && existing.claudeSessionId !== claudeSessionId) existing.notices.clear();
        existing.claudeSessionId = claudeSessionId;
      }
      if (existing.modelSelection === undefined && modelSelection !== undefined) {
        existing.modelSelection = modelSelection;
        if (modelSelection || agentSelection)
          Object.assign(
            existing,
            this.startupModelSettings(existing.availableModels, modelSelection, agentSelection),
          );
      }
      return existing;
    }

    const availableModels = this.modelsCache?.length
      ? [...this.modelsCache]
      : [...FALLBACK_MODELS];
    const state: RuntimeState = {
      claudeSessionId:
        claudeSessionId && claudeSessionId !== '-1' ? claudeSessionId : null,
      surface: 'session',
      agentAutonomyMode: null,
      runPhase: 'idle',
      sessionState: 'idle',
      canInterrupt: false,
      backgroundWork: [],
      lastBackgroundWorkFinishedAtMs: null,
      pendingBackgroundAgentToolUses: new Set(),
      backgroundSetAuthoritative: false,
      agentAssignments: new Map(),
      permissionRequests: new Map(),
      permissionRequestOrder: [],
      userInputRequests: new Map(),
      worktreePath: null,
      pendingPermissionRequest: null,
      pendingUserInputRequest: null,
      pendingPrompts: [],
      queuePaused: false,
      liveItems: [],
      notices: new TranscriptNoticeTail(claudeNoticeAlias,
        (live, saved) => !!live.claudeTaskNotice?.result && !saved.claudeTaskNotice?.result),
      lastError: null,
      ...this.startupModelSettings(availableModels, modelSelection, agentSelection),
      modelSelection,
      selectedPermissionMode: 'auto',
      planMode: false,
      availableModels,
      contextUsage: null,
      sessionMetadata: null,
      runtimeStatus: null,
      authStatus: null,
      rateLimit: null,
      planUsage: null,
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
      metadataRefreshRuntime: null,
      metadataRefreshPromise: null,
      modelsRefreshPromise: null,
      metadataRefreshPendingReason: null,
      metadataRefreshStartedAtMs: null,
      metadataRefreshCompletedAtMs: null,
      lastHistoryItemCount: null,
      lastHistoryLoadedAtMs: null,
      lastHistorySource: null,
      transcriptFallbackUsed: false,
      llmRunCount: 0,
      warmState: 'cold',
      lastWarmedAt: null,
      lastPromptTiming: null,
    };
    this.runtimeStates.set(sessionId, state);
    return state;
  }

  private ensureSessionState(
    sessionId: number,
    session: AgentRuntimeSession,
  ): RuntimeState {
    return this.ensureRuntimeState(
      sessionId,
      session.claudeSessionId,
      session.claudeModelSelection ?? null,
      session.agentSelection,
    );
  }

  private startupModelSettings(
    availableModels: readonly ClaudeModelOption[],
    selection: schema.ClaudeModelSelection | null | undefined,
    agentSelection?: schema.SessionAgentSelection | null,
  ) {
    const defaults = this.settingsService.getAgentProviderDefaults('claude');
    const startup = resolveAgentStartupSelection(
      { ...defaults, ...selection },
      availableModels,
      null,
      agentSelection?.provider === 'claude'
        ? { reasoningEffort: agentSelection.reasoningEffort }
        : undefined,
    );
    return {
      ...startup,
      fastMode:
        defaults.fastMode === true &&
        availableModels.find((model) => model.id === startup.selectedModel)
          ?.supportsFastMode === true,
    };
  }

  private emitRunState(sessionId: number): void {
    if (this.invalidatedSessions.has(sessionId)) {
      return;
    }

    const state = this.ensureRuntimeState(sessionId);
    this.claudeHooksService.updateRuntimeActivity(
      sessionId,
      this.toSidebarActivity(state),
      { authoritative: state.surface === 'session', provider: 'claude' },
    );
    this.emitEvent({
      type: 'run_state',
      payload: {
        sessionId,
        runPhase: state.runPhase,
        sessionState: state.sessionState,
        canInterrupt: state.canInterrupt,
        backgroundWork: [...state.backgroundWork],
        nativeSteering: Boolean(this.sessionRuntimes.get(sessionId)?.canSteer),
        backgroundRunActive: Boolean(
          this.activeRuns.get(sessionId)?.isBackground,
        ),
        lastError: state.lastError,
        selectedModel: state.selectedModel,
        reasoningEffort: state.reasoningEffort,
        fastMode: state.fastMode,
        permissionMode: state.selectedPermissionMode ?? null,
        planMode: state.planMode,
        availableModels: state.availableModels,
        contextUsage: state.contextUsage,
        planUsage: state.planUsage,
        pendingPermissionRequest: state.pendingPermissionRequest,
        pendingUserInputRequest: state.pendingUserInputRequest,
        pendingPrompts: state.pendingPrompts,
        dispatchingPrompts: this.queuedDispatches.current(state),
        queuePaused: state.queuePaused,
      },
    });
  }

  private toSidebarActivity(state: RuntimeState): ClaudeSessionActivity {
    // Reported alongside the main-turn status rather than folded into it: a
    // pending question still needs the user even while agents run behind it,
    // and background work alone must not read as an unattended busy session.
    const backgroundActive = state.backgroundWork.length > 0;

    if (state.pendingPermissionRequest) {
      return {
        activityStatus: 'waiting',
        actionKind: 'permission',
        actionLabel: 'Permission needed',
        backgroundActive,
      };
    }

    if (state.pendingUserInputRequest) {
      return {
        activityStatus: 'waiting',
        actionKind: 'user_input',
        actionLabel: 'Input needed',
        backgroundActive,
      };
    }

    return {
      activityStatus:
        state.runPhase === 'running' || state.runPhase === 'waiting'
          ? state.runPhase
          : 'idle',
      actionKind: null,
      actionLabel: null,
      backgroundActive,
    };
  }

  private emitEvent(event: ClaudeRuntimeEvent): void {
    this.emit('event', event);
  }

  private logStartupTiming(
    sessionId: number,
    runId: string,
    startedAtMs: number,
    stage: string,
    details?: Record<string, unknown>,
  ): void {
    const elapsedMs = Date.now() - startedAtMs;
    const suffix = details ? ` details=${JSON.stringify(details)}` : '';
    this.logger.debug(
      `Claude startup session=${sessionId} run=${runId} stage=${stage} elapsedMs=${elapsedMs}${suffix}`,
    );
  }

  private logPreVisibleMessage(
    sessionId: number,
    run: ActiveRunState,
    message: SDKMessage,
  ): void {
    if (message.type === 'system') {
      run.systemSubtypesBeforeVisible.push(message.subtype);
      run.observedPreVisibleMarkers.add(`system:${message.subtype}`);
      this.logStartupTiming(
        sessionId,
        run.runId,
        run.startedAtMs,
        `pre_visible_system:${message.subtype}`,
      );
      return;
    }

    const marker = this.getPreVisibleMarker(message);
    if (!marker || run.observedPreVisibleMarkers.has(marker)) {
      return;
    }

    run.observedPreVisibleMarkers.add(marker);
    this.logStartupTiming(
      sessionId,
      run.runId,
      run.startedAtMs,
      `pre_visible_${marker.replace(/[:]/g, '_')}`,
    );
  }

  private getPreVisibleMarker(message: SDKMessage): string | null {
    if (message.type === 'assistant') return 'assistant';
    if (message.type === 'tool_progress') return 'tool_progress';
    if (message.type === 'tool_use_summary') return 'tool_use_summary';
    if (message.type === 'auth_status') return 'auth_status';
    if (message.type === 'prompt_suggestion') return 'prompt_suggestion';
    if (message.type === 'rate_limit_event') return 'rate_limit_event';
    return null;
  }

  private summarizePreVisibleActivity(
    run: ActiveRunState,
  ): 'system_only' | 'tooling' | 'auth_or_mcp' | 'opaque' {
    const markers = [...run.observedPreVisibleMarkers];
    if (markers.length === 0) {
      return 'opaque';
    }
    if (
      markers.some(
        (marker) =>
          marker === 'tool_progress' ||
          marker === 'tool_use_summary' ||
          marker.startsWith('system:hook_') ||
          marker.startsWith('system:task_') ||
          marker === 'system:files_persisted' ||
          marker === 'system:memory_recall',
      )
    ) {
      return 'tooling';
    }
    if (
      markers.some(
        (marker) =>
          marker === 'auth_status' ||
          marker === 'system:auth_status' ||
          marker === 'system:plugin_install' ||
          marker === 'system:elicitation_complete',
      )
    ) {
      return 'auth_or_mcp';
    }
    if (
      markers.every(
        (marker) =>
          marker === 'assistant' ||
          marker === 'prompt_suggestion' ||
          marker === 'rate_limit_event' ||
          marker === 'system:init' ||
          marker === 'system:status' ||
          marker === 'system:session_state_changed' ||
          marker === 'system:notification' ||
          marker === 'system:api_retry' ||
          marker === 'system:compact_boundary' ||
          marker === 'system:mirror_error',
      )
    ) {
      return 'system_only';
    }
    return 'opaque';
  }

  private computeHookElapsedMs(
    hook: ClaudeHookExecution,
    updatedAt: string,
  ): number | null {
    if (!hook.startedAt) {
      return null;
    }
    const started = Date.parse(hook.startedAt);
    const updated = Date.parse(updatedAt);
    if (Number.isNaN(started) || Number.isNaN(updated)) {
      return null;
    }
    return Math.max(0, updated - started);
  }

  private byteLength(value: string | undefined): number {
    return value ? Buffer.byteLength(value, 'utf8') : 0;
  }

  private formatHookMessageDetails(message: Record<string, unknown>): string {
    const extras: Record<string, unknown> = {};
    const interestingKeys = [
      'hook_matcher',
      'matcher',
      'hook_source',
      'source',
      'command',
      'commands',
      'timeout',
      'timeout_ms',
      'cwd',
      'mcp_server_name',
    ];

    for (const key of interestingKeys) {
      const value = message[key];
      if (value == null) {
        continue;
      }
      extras[key] =
        typeof value === 'string' && value.length > 240
          ? `${value.slice(0, 240)}...`
          : value;
    }

    const rawKeys = Object.keys(message).filter(
      (key) =>
        ![
          'hook_id',
          'hook_name',
          'hook_event',
          'outcome',
          'output',
          'stdout',
          'stderr',
          'exit_code',
          'session_id',
          'uuid',
          'type',
          'parent_tool_use_id',
        ].includes(key),
    );

    if (rawKeys.length > 0) {
      extras['rawKeys'] = rawKeys;
    }

    return Object.keys(extras).length > 0
      ? ` details=${JSON.stringify(extras)}`
      : '';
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
    const target = claudeControlTarget(item);
    if (target) {
      const state = this.ensureRuntimeState(sessionId);
      const candidates = state.subagents.filter(agent => agent.agentId === target ||
        (agent.parentToolUseId && state.agentAssignments.get(agent.parentToolUseId)?.name === target));
      if (candidates.length === 1) item = linkClaudeControl(item, candidates[0].agentId);
    }
    const run = this.activeRuns.get(sessionId);
    if (run && !item.agentId && !run.sawFirstVisibleItem) {
      run.sawFirstVisibleItem = true;
      run.firstVisibleAtMs = Date.now();
      const preVisibleSummary = this.summarizePreVisibleActivity(run);
      const details: Record<string, unknown> = {
        queryCreatedToFirstSdkMs:
          run.firstSdkMessageAtMs == null
            ? null
            : run.firstSdkMessageAtMs - run.queryCreatedAtMs,
        firstSdkToFirstVisibleMs:
          run.firstSdkMessageAtMs == null
            ? null
            : run.firstVisibleAtMs - run.firstSdkMessageAtMs,
        submitToFirstVisibleMs: run.firstVisibleAtMs - run.startedAtMs,
        preVisibleSummary,
        systemSubtypes: run.systemSubtypesBeforeVisible,
      };
      this.logStartupTiming(
        sessionId,
        run.runId,
        run.startedAtMs,
        `first_visible_${eventType}`,
        details,
      );
      if (preVisibleSummary === 'opaque') {
        this.logStartupTiming(
          sessionId,
          run.runId,
          run.startedAtMs,
          'opaque_startup_gap',
          details,
        );
      }
    }

    const state = this.ensureRuntimeState(sessionId);
    if (run?.firstVisibleAtMs != null && run.sawFirstVisibleItem) {
      state.lastPromptTiming = {
        runId: run.runId,
        startedAt: new Date(run.startedAtMs).toISOString(),
        queryCreatedToFirstSdkMs:
          run.firstSdkMessageAtMs == null
            ? null
            : run.firstSdkMessageAtMs - run.queryCreatedAtMs,
        firstSdkToFirstVisibleMs:
          run.firstSdkMessageAtMs == null
            ? null
            : run.firstVisibleAtMs - run.firstSdkMessageAtMs,
        submitToFirstVisibleMs: run.firstVisibleAtMs - run.startedAtMs,
        preVisibleSummary: this.summarizePreVisibleActivity(run),
        systemSubtypes: [...run.systemSubtypesBeforeVisible],
      };
    }
    if (!item.agentId) {
      const position = state.liveItems.findIndex(existing => existing.id === item.id);
      state.liveItems = position < 0 ? [...state.liveItems, item] : state.liveItems.with(position, item);
    }

    if (eventType === 'thinking_start') {
      this.emitEvent({ type: 'thinking_start', payload: { sessionId, item } });
      return;
    }

    if (eventType === 'tool_use') {
      this.emitEvent({ type: 'tool_use', payload: { sessionId, item } });
      return;
    }

    if (eventType === 'tool_result') {
      this.emitEvent({ type: 'tool_result', payload: { sessionId, item } });
      return;
    }

    this.emitEvent({ type: 'message_start', payload: { sessionId, item } });
  }

  private publishTranscriptNotice(sessionId: number, item: ClaudeTranscriptItem): void {
    const state = this.ensureRuntimeState(sessionId);
    const previous = !item.agentId && item.claudeTaskNotice ? state.notices.equivalent(item) : undefined;
    if (previous) {
      if (!item.claudeTaskNotice?.result || previous.claudeTaskNotice?.result) return;
      item = { ...item, id: previous.id, timestamp: previous.timestamp };
    }
    if (!item.agentId) state.notices.remember(item);
    if (this.activeRuns.has(sessionId) || item.agentId)
      this.pushItem(sessionId, item);
    else this.emitEvent({ type: 'message_start', payload: { sessionId, item, historyChanged: true } });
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

    if (eventType === 'thinking_delta') {
      this.emitEvent({
        type: 'thinking_delta',
        payload: { sessionId, itemId, delta },
      });
      return;
    }

    this.emitEvent({
      type: 'message_delta',
      payload: { sessionId, itemId, delta },
    });
  }

  private findLiveItem(
    sessionId: number,
    itemId: string,
  ): ClaudeTranscriptItem | undefined {
    return this.ensureRuntimeState(sessionId).liveItems.find(
      (item) => item.id === itemId,
    );
  }

  private resolvePartialContentBlockKey(
    run: ActiveRunState | undefined,
    kind: 'assistant' | 'thinking',
    streamMessageId: string,
    partIndex: number,
    ordinal: number,
  ): string | null {
    const items =
      kind === 'assistant'
        ? run?.partialAssistantItems
        : run?.partialThinkingItems;
    if (!items) {
      return null;
    }

    const exactKey = `${streamMessageId}:${partIndex}`;
    if (items.has(exactKey)) {
      return exactKey;
    }

    const matchingKeys = [...items.keys()]
      .filter((key) => key.startsWith(`${streamMessageId}:`))
      .sort((left, right) => {
        const leftIndex = Number.parseInt(
          left.slice(left.lastIndexOf(':') + 1),
          10,
        );
        const rightIndex = Number.parseInt(
          right.slice(right.lastIndexOf(':') + 1),
          10,
        );
        return leftIndex - rightIndex;
      });

    return matchingKeys[ordinal] ?? null;
  }

  private async buildQueryOptions(
    sessionId: number,
    worktreePath: string,
    claudeSessionId: string | null,
    selectedModel: string | null,
    reasoningEffort: ClaudeReasoningEffort | null,
    fastMode: boolean,
    selectedPermissionMode: ClaudePermissionMode | null,
    planMode: boolean,
    canUseTool: CanUseTool,
    onElicitation: OnElicitation,
    surface: string = 'session',
    agentAutonomyMode: string | null = null,
    taskId?: number | null,
  ): Promise<Options> {
    const isAgentSession = surface === 'agent';
    // For the meta-agent, autonomy drives the permission mode unless the human has
    // explicitly toggled plan mode (the plan→review round trip flips state.planMode).
    const autonomyPolicy = isAgentSession
      ? permissionModeForAutonomy(agentAutonomyMode)
      : null;
    const effectivePlanMode = autonomyPolicy
      ? planMode || autonomyPolicy.planMode
      : planMode;
    const effectivePermissionMode = autonomyPolicy
      ? autonomyPolicy.permissionMode
      : this.normalizeStoredPermissionMode(selectedPermissionMode);
    // Always use the independently installed Claude Code CLI. Passing the
    // command name even when PATH resolution fails prevents the Agent SDK from
    // silently falling back to its bundled optional executable.
    const environment = await buildAugmentedEnvAsync(process.env, worktreePath);
    const pathToClaudeCodeExecutable = await this.resolveClaudeBinary();
    const mcpAgentToken = await this.mcpAgentTokens.ensureToken(sessionId);
    const artefactDirectory = !isAgentSession && taskId
      ? await resolveNativeArtefactDirectory(this.db, sessionId, taskId, worktreePath).catch(error => {
          this.logger.warn(`Managed artefact directory unavailable for Claude session ${sessionId}: ${String(error)}`);
          return undefined;
        })
      : undefined;
    const observeFileTool: HookCallback = async (input) => {
      if (input.hook_event_name === 'PreToolUse' || input.hook_event_name === 'PostToolUse' ||
          input.hook_event_name === 'PostToolUseFailure')
        await this.turnChanges?.claudeTool(sessionId, input).catch(() => undefined);
      return {};
    };
    const hooks: Options['hooks'] = {
      PreToolUse: [
        ...(isAgentSession ? [{ hooks: [
          ...(normalizeAutonomyMode(agentAutonomyMode) === 'review' && effectivePermissionMode === 'auto'
            ? [askOnDestructiveElevenexTool] : []), constrainOperatorChild,
        ] }] : []),
        ...(this.turnChanges ? [{ matcher: 'Bash|PowerShell|Edit|Write|MultiEdit|NotebookEdit', hooks: [observeFileTool] }] : []),
      ],
      ...(this.turnChanges ? {
        PostToolUse: [{ matcher: 'Bash|PowerShell|Edit|Write|MultiEdit|NotebookEdit', hooks: [observeFileTool] }],
        PostToolUseFailure: [{ matcher: 'Bash|PowerShell|Edit|Write|MultiEdit|NotebookEdit', hooks: [observeFileTool] }],
      } : {}),
    };
    const options: Options & {
      fastMode?: boolean;
      fastModePerSessionOptIn?: boolean;
    } = {
      cwd: worktreePath,
      ...(artefactDirectory ? { additionalDirectories: [artefactDirectory] } : {}),
      model: selectedModel ?? undefined,
      effort: (reasoningEffort as EffortLevel | null) ?? undefined,
      fastMode,
      fastModePerSessionOptIn: true,
      permissionMode: (effectivePlanMode ? 'plan' : effectivePermissionMode) as
        | PermissionMode
        | undefined,
      resume:
        claudeSessionId && claudeSessionId !== '-1'
          ? claudeSessionId
          : undefined,
      includeHookEvents: true,
      ...(isAgentSession || this.turnChanges ? { hooks } : {}),
      includePartialMessages: true,
      extraArgs: { 'replay-user-messages': null },
      promptSuggestions: true,
      agentProgressSummaries: true,
      canUseTool,
      onElicitation,
      ...(pathToClaudeCodeExecutable ? { pathToClaudeCodeExecutable } : {}),
      settingSources: ['project', 'user', 'local'],
      // Agent (meta-agent) sessions get a fully custom system prompt that
      // REPLACES the `claude_code` preset — its coding-agent framing (file
      // edits, builds, commits) is wrong for an orchestrator. The static brain
      // and the per-session context are split at SYSTEM_PROMPT_DYNAMIC_BOUNDARY
      // so the brain stays cacheable across sessions. Normal coding sessions
      // keep the coding preset and append only the session-tool guidance.
      systemPrompt: isAgentSession
        ? [
            buildMetaAgentPrompt(agentAutonomyMode),
            SYSTEM_PROMPT_DYNAMIC_BOUNDARY,
            this.buildAgentSessionContext(),
          ]
        : {
            type: 'preset' as const,
            preset: 'claude_code' as const,
            append: artefactDirectory
              ? `${SESSION_TOOL_INSTRUCTIONS}\n\n${nativeArtefactDirectoryInstructions(artefactDirectory)}`
              : SESSION_TOOL_INSTRUCTIONS,
          },
      mcpServers: {
        elevenex: {
          type: 'http',
          url: elevenexMcpUrl(),
          headers: { Authorization: `Bearer ${mcpAgentToken}` },
        },
      },
      tools: {
        type: 'preset' as const,
        preset: 'claude_code' as const,
      },
      ...(isAgentSession
        ? {
            agents: {
              'elevenex-operator': {
                description:
                  'Independent Elevenex lookups and coordination through MCP tools.',
                prompt:
                  'You are a delegated Elevenex operator. Follow the assigned task and use the Elevenex MCP tools for workspace and session operations. Application code, builds, tests, and git work belong in separate Elevenex coding sessions. Do not read or change application code directly or use shell commands. Respect the parent mission and autonomy policy; return concise findings to the parent. Do not duplicate another worker’s assignment.',
              },
            },
          }
        : {}),
      ...(isAgentSession
        ? {
            autoMemoryEnabled: false,
            disallowedTools: [
              'Edit',
              'MultiEdit',
              'Write',
              'NotebookEdit',
              'AskUserQuestion',
              'EnterPlanMode',
              'ExitPlanMode',
              'EnterWorktree',
              'ExitWorktree',
            ],
          }
        : {}),
      env: {
        ...buildManagedPlannotatorEnv(
          sessionId,
          this.wrapperScriptPath,
          environment,
        ),
        ELEVENEX_AGENT_TOKEN: mcpAgentToken,
        // Ask the CLI to report its own turn state (`session_state_changed`:
        // running / requires_action / idle). It is the only signal that covers
        // turns the CLI starts by itself, such as reporting a finished
        // background task, so idle shutdown and run tracking depend on it.
        CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1',
      },
    };
    return options;
  }

  /**
   * Build the dynamic (per-session, non-cacheable) tail of the meta-agent system
   * prompt: today's date — which the dropped `claude_code` preset used to inject.
   * Session context (which code session the user has open) is appended to
   * individual messages at send time, not here, so this stays minimal and
   * cacheable across turns.
   */
  private buildAgentSessionContext(): string {
    const today = new Date().toISOString().slice(0, 10);
    return `# Current context\n\nToday's date: ${today}.`;
  }

  private async generateAndSaveSessionTitle(
    sessionId: number,
    worktreePath: string,
    prompt: string,
  ): Promise<void> {
    this.logger.log(
      `Claude session title generation started session=${sessionId} worktreePath=${JSON.stringify(worktreePath)} promptLength=${prompt.length}`,
    );
    const title = await this.titleService.generate(
      worktreePath,
      prompt,
      'claude',
    );
    if (!title) {
      this.logger.warn(
        `Claude session title generation produced no title session=${sessionId}`,
      );
      return;
    }

    const updated = await this.sessionsService.renameFromGeneratedTitle(
      sessionId,
      title,
    );
    this.logger.log(
      `Claude session title generation saved session=${sessionId} title=${JSON.stringify(title)} persistedName=${JSON.stringify(updated?.name ?? null)}`,
    );
  }

  private async buildMcpAuthQueryOptions(
    sessionId: number,
    worktreePath: string,
    serverName: string,
    abortController: AbortController,
  ): Promise<Options> {
    const environment = await buildAugmentedEnvAsync(process.env, worktreePath);
    const pathToClaudeCodeExecutable = await this.resolveClaudeBinary();

    return {
      abortController,
      cwd: worktreePath,
      permissionMode: 'auto',
      persistSession: false,
      ...(pathToClaudeCodeExecutable ? { pathToClaudeCodeExecutable } : {}),
      settingSources: ['project', 'user', 'local'],
      systemPrompt: {
        type: 'preset' as const,
        preset: 'claude_code' as const,
      },
      tools: {
        type: 'preset' as const,
        preset: 'claude_code' as const,
      },
      onElicitation: async (request) => {
        if (
          request.serverName === serverName &&
          request.mode === 'url' &&
          typeof request.url === 'string' &&
          request.url.trim()
        ) {
          return { action: 'accept' };
        }

        return { action: 'decline' };
      },
      env: buildManagedPlannotatorEnv(
        sessionId,
        this.wrapperScriptPath,
        environment,
      ),
    };
  }

  private createIdlePrompt(signal: AbortSignal): AsyncIterable<SDKUserMessage> {
    return {
      async *[Symbol.asyncIterator]() {
        if (signal.aborted) {
          return;
        }

        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
      },
    };
  }

  private resolveClaudeCliOverride(): {
    path: string;
    version: string | null;
    configured: boolean;
  } | null {
    const configuredPath = process.env.ELEVENEX_CLAUDE_BIN?.trim();
    if (configuredPath) {
      return {
        path: configuredPath,
        version: null,
        configured: true,
      };
    }

    return null;
  }

  private async resolveClaudeBinary(): Promise<string> {
    const configured = process.env.ELEVENEX_CLAUDE_BIN?.trim();
    const path = (await findBinaryAsync(configured || 'claude')) ?? configured;
    if (
      path !== this.claudeCliOverride?.path ||
      Boolean(configured) !== this.claudeCliOverride?.configured
    )
      this.claudeCliOverride = path
        ? { path, configured: Boolean(configured), version: null }
        : null;
    return path ?? 'claude';
  }

  private async refreshClaudeCliOverrideVersion(): Promise<void> {
    await buildAugmentedEnvAsync();
    if (this.modelsRefreshDestroyed) return;
    await this.resolveClaudeBinary();
    if (this.modelsRefreshDestroyed) return;
    const selected = this.claudeCliOverride;
    if (!selected) {
      this.logClaudeRuntimeConfiguration();
      return;
    }
    const version = await this.readClaudeCliVersion(selected.path);
    if (this.modelsRefreshDestroyed || this.claudeCliOverride !== selected)
      return;
    this.claudeCliOverride = {
      ...selected,
      version,
    };
    this.logClaudeRuntimeConfiguration();
  }

  private async readClaudeAuthenticated(
    binaryPath: string,
  ): Promise<boolean | null> {
    const parseStatus = (value: unknown): boolean | null => {
      if (typeof value !== 'string' || !value.trim()) return null;
      try {
        const parsed = JSON.parse(value) as { loggedIn?: unknown };
        return typeof parsed.loggedIn === 'boolean' ? parsed.loggedIn : null;
      } catch {
        return null;
      }
    };

    try {
      const { stdout } = await execFileAsync(
        binaryPath,
        ['auth', 'status', '--json'],
        {
          env: await buildAugmentedEnvAsync(),
          timeout: 5000,
        },
      );
      return parseStatus(stdout);
    } catch (error) {
      // Signed-out Claude versions may return a non-zero status while still
      // writing the useful JSON payload to stdout.
      return parseStatus((error as { stdout?: unknown })?.stdout);
    }
  }

  private async readClaudeCliVersion(
    binaryPath: string,
    logFailure = true,
  ): Promise<string | null> {
    try {
      const { stdout } = await execFileAsync(binaryPath, ['--version'], {
        env: await buildAugmentedEnvAsync(),
        timeout: 5000,
      });
      const output = stdout.trim();
      return output || null;
    } catch (error) {
      if (logFailure) {
        this.logger.warn(
          `Could not read Claude CLI version for "${binaryPath}": ${String(error)}`,
        );
      }
      return null;
    }
  }

  private logClaudeRuntimeConfiguration(): void {
    const sdkVersion = CLAUDE_SDK_PACKAGE.version;
    const sdkClaudeCodeVersion =
      CLAUDE_SDK_PACKAGE.claudeCodeVersion ?? 'unknown';

    if (!this.claudeCliOverride) {
      this.logger.warn(
        `Claude CLI not found on PATH (sdk=${sdkVersion}, expectedClaudeCode=${sdkClaudeCodeVersion}). Install Claude Code before using the Claude provider.`,
      );
      return;
    }

    const cliVersion = this.claudeCliOverride.version ?? 'unknown';
    const source = this.claudeCliOverride.configured
      ? 'ELEVENEX_CLAUDE_BIN'
      : 'automatic discovery';
    this.logger.log(
      `Claude runtime configured from ${source}: ${this.claudeCliOverride.path} (sdk=${sdkVersion}, sdkClaudeCode=${sdkClaudeCodeVersion}, cliVersion=${cliVersion}).`,
    );

    if (
      CLAUDE_SDK_PACKAGE.claudeCodeVersion &&
      cliVersion !== 'unknown' &&
      !cliVersion.includes(CLAUDE_SDK_PACKAGE.claudeCodeVersion)
    ) {
      this.logger.warn(
        `Claude CLI version mismatch: sdk expects ${CLAUDE_SDK_PACKAGE.claudeCodeVersion}, installed CLI reports ${cliVersion}. Streaming and SDK behavior may degrade.`,
      );
    }
  }

  private logSdkMessageDiagnostics(
    sessionId: number,
    message: SDKMessage,
  ): void {
    if (message.type === 'assistant') {
      const content = Array.isArray(message.message.content)
        ? message.message.content
        : [];
      this.logger.debug(
        `Claude assistant message session=${sessionId} blocks=${content.length}`,
      );
      return;
    }

    if (message.type === 'result') {
      this.logger.debug(
        `Claude result message session=${sessionId} subtype=${message.subtype} stopReason=${String(message.stop_reason ?? 'unknown')}`,
      );
    }
  }

  private toRuntimeStatePayload(
    sessionId: number,
    state: RuntimeState,
  ): ClaudeRuntimeStatePayload {
    if (state.runPhase === 'error' && state.lastError) this.queuedDispatches.clear(state);
    return {
      sessionId,
      claudeSessionId: state.claudeSessionId,
      runPhase: state.runPhase,
      canInterrupt: state.canInterrupt,
      sessionState: state.sessionState,
      backgroundWork: [...state.backgroundWork],
      backgroundRunActive: Boolean(
        this.activeRuns.get(sessionId)?.isBackground,
      ),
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
      permissionMode: state.selectedPermissionMode ?? null,
      planMode: state.planMode,
      availableModels: state.availableModels,
      contextUsage: state.contextUsage,
      sessionMetadata: state.sessionMetadata,
      runtimeStatus: state.runtimeStatus,
      authStatus: state.authStatus,
      rateLimit: state.rateLimit,
      planUsage: state.planUsage,
      notifications: state.notifications,
      hooks: state.hooks,
      recentHookEvents: state.recentHookEvents,
      tasks: state.tasks.map((task) => ({
        ...task,
        canStop:
          Boolean(this.sessionRuntimes.get(sessionId)?.canStopTask) &&
          isLiveClaudeTask(task) &&
          task.taskType !== 'task_board',
      })),
      taskLifecycle: state.taskLifecycle,
      subagents: state.subagents.map((agent) =>
        this.withSubagentControls(sessionId, agent),
      ),
      nativeSteering: Boolean(this.sessionRuntimes.get(sessionId)?.canSteer),
      latestToolProgress: state.latestToolProgress,
      latestToolSummary: state.latestToolSummary,
      latestApiRetry: state.latestApiRetry,
      latestPluginInstall: state.latestPluginInstall,
      latestMemoryRecall: state.latestMemoryRecall,
      latestFilesPersisted: state.latestFilesPersisted,
      latestElicitationCompletion: state.latestElicitationCompletion,
      latestPromptSuggestion: state.latestPromptSuggestion,
      latestCompactBoundary: state.latestCompactBoundary,
      latestMirrorError: state.latestMirrorError,
      warmState: state.warmState,
      lastWarmedAt: state.lastWarmedAt,
      lastPromptTiming: state.lastPromptTiming,
    };
  }

  private async refreshRuntimeMetadata(
    sessionId: number,
    options: {
      force?: boolean;
      reason?: string;
      runId?: string;
      startedAtMs?: number;
    } = {},
  ): Promise<void> {
    if (this.invalidatedSessions.has(sessionId)) {
      return;
    }

    const runtime =
      this.activeRuns.get(sessionId)?.query ??
      this.sessionRuntimes.get(sessionId);
    if (!runtime) {
      return;
    }

    void this.refreshClaudePlanUsage(sessionId);

    const state = this.ensureRuntimeState(sessionId);
    if (state.metadataRefreshRuntime !== runtime) {
      state.metadataRefreshRuntime = runtime;
      state.metadataRefreshPromise = null;
      state.modelsRefreshPromise = null;
      state.metadataRefreshPendingReason = null;
      state.metadataRefreshCompletedAtMs = null;
    }
    if (state.metadataRefreshPromise) {
      // Preserve a coalesced model change so discovery cannot replace the
      // user's selection with a resolved model name in the queued refresh.
      if (
        options.force &&
        state.metadataRefreshPendingReason !== 'model_change'
      )
        state.metadataRefreshPendingReason =
          options.reason ?? 'context_boundary';
      if (options.reason !== 'sdk_activity')
        this.logger.debug(
          `Claude runtime metadata refresh coalesced session=${sessionId} reason=${options.reason ?? 'unspecified'}`,
        );
      return state.metadataRefreshPromise;
    }

    const now = Date.now();
    if (
      !options.force &&
      state.metadataRefreshCompletedAtMs != null &&
      now - state.metadataRefreshCompletedAtMs < 1500
    ) {
      if (options.reason !== 'sdk_activity')
        this.logger.debug(
          `Claude runtime metadata refresh skipped session=${sessionId} reason=${options.reason ?? 'unspecified'} ageMs=${now - state.metadataRefreshCompletedAtMs}`,
        );
      return;
    }

    const selectedModelAtStart = state.selectedModel;
    const startedAtMs = now;
    state.metadataRefreshStartedAtMs = startedAtMs;
    if (options.runId && options.startedAtMs != null) {
      this.logStartupTiming(
        sessionId,
        options.runId,
        options.startedAtMs,
        'metadata_refresh_started',
        { reason: options.reason ?? 'unspecified' },
      );
    }

    const isCurrent = (): boolean =>
      !this.invalidatedSessions.has(sessionId) &&
      this.runtimeStates.get(sessionId) === state &&
      state.metadataRefreshRuntime === runtime &&
      (this.activeRuns.get(sessionId)?.query ??
        this.sessionRuntimes.get(sessionId)) === runtime;
    // Model discovery is independent: a slow/failed catalog must not delay
    // context publication or keep subsequent live context reads coalesced.
    const modelsPromise =
      state.modelsRefreshPromise ??
      runtime
        .supportedModels(false)
        .then((models) => {
          if (!isCurrent()) return;
          const mappedModels = models.map((model) => this.toModelOption(model));
          if (mappedModels.length) state.availableModels = mappedModels;
          if (!state.modelSelection?.model)
            state.selectedModel = this.catalogModelId(state, state.selectedModel);
          // Warm sessions may still run the previous CLI or have project-only
          // settings. They can seed a cold cache, but cannot replace a probe.
          if (mappedModels.length && !this.modelsCacheFromGlobalProbe) {
            this.modelsCache = mappedModels;
            this.modelsCacheAt = Date.now();
          }
          this.emitRunState(sessionId);
        })
        .catch(() => {
          if (isCurrent() && !state.availableModels.length) {
            state.availableModels = [...FALLBACK_MODELS];
            this.emitRunState(sessionId);
          }
        })
        .finally(() => {
          if (state.modelsRefreshPromise === modelsPromise)
            state.modelsRefreshPromise = null;
        });
    state.modelsRefreshPromise = modelsPromise;

    const refreshPromise = (async () => {
      try {
        const contextUsage = await runtime.getContextUsage(false);
        if (!isCurrent() || state.selectedModel !== selectedModelAtStart)
          return;
        state.contextUsage = this.toContextUsage(contextUsage);
        state.selectedModel ??= this.catalogModelId(state, contextUsage.model);
        if (state.sessionMetadata && contextUsage.model) {
          state.sessionMetadata = {
            ...state.sessionMetadata,
            model: contextUsage.model,
          };
        }
        state.metadataRefreshCompletedAtMs = Date.now();
        this.emitRunState(sessionId);
        this.logger.debug(
          `Claude runtime metadata refresh session=${sessionId} elapsedMs=${Date.now() - startedAtMs} reason=${options.reason ?? 'unspecified'}`,
        );
      } catch (error) {
        if (!isCurrent()) return;
        state.metadataRefreshCompletedAtMs = Date.now();
        this.logger.debug(
          `Failed to refresh Claude runtime metadata for session ${sessionId} elapsedMs=${Date.now() - startedAtMs} reason=${options.reason ?? 'unspecified'}: ${String(error)}`,
        );
        if (!state.availableModels.length) {
          state.availableModels = [...FALLBACK_MODELS];
        }
        throw error;
      } finally {
        if (state.metadataRefreshRuntime === runtime)
          state.metadataRefreshPromise = null;
        if (state.metadataRefreshPendingReason && isCurrent()) {
          const reason = state.metadataRefreshPendingReason;
          state.metadataRefreshPendingReason = null;
          void this.refreshRuntimeMetadata(sessionId, {
            force: true,
            reason,
          }).catch(() => undefined);
        }
      }
    })();

    state.metadataRefreshPromise = refreshPromise;
    await Promise.all([refreshPromise, modelsPromise]);
  }

  private catalogModelId(
    state: RuntimeState,
    id: string | null | undefined,
  ): string | null {
    if (!id) return null;
    // Match exact selections first: the default and custom aliases may resolve
    // to the same wire model while representing different user choices.
    return (
      state.availableModels.find((model) => model.id === id)?.id ??
      state.availableModels.find((model) => model.resolvedModel === id)?.id ??
      id
    );
  }

  private toModelOption(model: ModelInfo): ClaudeModelOption {
    return {
      id: model.value,
      ...(model.resolvedModel ? { resolvedModel: model.resolvedModel } : {}),
      displayName: model.displayName,
      description: model.description,
      supportsEffort: model.supportsEffort,
      reasoningEfforts:
        model.supportsEffort === false
          ? []
          : orderReasoningEfforts(model.supportedEffortLevels ?? []),
      supportsFastMode: model.supportsFastMode,
      supportsAutoMode: model.supportsAutoMode,
    };
  }

  /**
   * Refreshes the process-wide model list cache by starting a short-lived,
   * throwaway Claude Code process (independent of any session's worktree)
   * and asking it which models it supports. Concurrent calls are coalesced
   * into a single in-flight refresh; failures keep serving the last
   * known-good list rather than reverting to the static fallback.
   */
  private refreshGlobalModels(
    reason: string,
    force = false,
  ): Promise<ClaudeModelOption[]> {
    if (this.modelsRefreshDestroyed) {
      return Promise.resolve(this.modelsCache ?? [...FALLBACK_MODELS]);
    }
    if (this.forcedModelsRefreshPromise) return this.forcedModelsRefreshPromise;
    if (!force) return this.loadGlobalModels(reason);
    // An automatic probe may still be using the previous installation.
    // Follow it with one fresh probe, shared by all explicit reloads.
    this.forcedModelsRefreshPromise = (async () => {
      await this.modelsRefreshPromise;
      if (this.modelsRefreshDestroyed)
        return this.modelsCache ?? [...FALLBACK_MODELS];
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
    if (
      !force &&
      Date.now() - this.modelsCacheAt < CLAUDE_MODELS_CACHE_TTL_MS
    ) {
      return this.modelsCache ?? [...FALLBACK_MODELS];
    }

    const refreshPromise = (async () => {
      let runtime: ClaudeSessionRuntime | null = null;
      try {
        this.claudeCliOverride = this.resolveClaudeCliOverride();
        const options = await this.buildEphemeralModelQueryOptions();
        runtime = new ClaudeSessionRuntime({
          sessionId: -1,
          options,
          onMessage: () => undefined,
          onFatal: () => undefined,
          onClosed: () => undefined,
          prewarmIdleShutdownMs: 30_000,
          postTurnIdleShutdownMs: 30_000,
        });
        const models = await runtime.supportedModels();
        const mapped = models.map((model) => this.toModelOption(model));
        if (mapped.length) {
          this.modelsCacheFromGlobalProbe = true;
          const changed =
            JSON.stringify(this.modelsCache) !== JSON.stringify(mapped);
          this.modelsCache = mapped;
          if (changed) {
            for (const [sessionId, state] of this.runtimeStates) {
              const live = this.sessionRuntimes.has(sessionId);
              const models = new Map(mapped.map((model) => [model.id, model]));
              for (const model of state.availableModels) {
                // Only a live CLI can have project-specific overrides. A cold
                // session's cached alias (e.g. opus) must follow the new CLI.
                if (live || !models.has(model.id)) {
                  models.set(model.id, { ...models.get(model.id), ...model });
                }
              }
              state.availableModels = [...models.values()];
              this.emitRunState(sessionId);
            }
          }
        }
        this.modelsRefreshError = mapped.length
          ? null
          : 'Claude did not report any models. Check that its CLI is installed and signed in.';
        this.modelsCacheAt = Date.now();
        this.logger.debug(
          `Refreshed Claude models cache reason=${reason} count=${mapped.length}`,
        );
        return this.modelsCache ?? [...FALLBACK_MODELS];
      } catch (error) {
        this.modelsRefreshError = this.claudeCliOverride
          ? 'Could not refresh Claude models. Check that its CLI is installed and signed in.'
          : 'Could not refresh Claude models. Claude Code was not found. Restart the backend after changing PATH or set ELEVENEX_CLAUDE_BIN.';
        // Keep serving the last known-good list rather than clearing it out
        // on a transient failure (e.g. Claude CLI briefly unavailable).
        this.modelsCacheAt = Date.now();
        this.logger.debug(
          `Failed to refresh Claude models cache reason=${reason}: ${String(error)}`,
        );
        return this.modelsCache ?? [...FALLBACK_MODELS];
      } finally {
        await runtime?.close().catch(() => undefined);
      }
    })();

    this.modelsRefreshPromise = refreshPromise.finally(() => {
      this.modelsRefreshPromise = null;
    });
    return this.modelsRefreshPromise;
  }

  private refreshGlobalModelsIfStale(): void {
    if (Date.now() - this.modelsCacheAt < CLAUDE_MODELS_CACHE_TTL_MS) return;
    this.refreshGlobalModels('stale_on_read').catch(() => undefined);
  }

  /**
   * Minimal, session-independent Options for probing the model catalog: a
   * scratch cwd with no project settings loaded and tool use denied (the
   * probe never issues a turn, so no tool call should ever occur).
   */
  private async buildEphemeralModelQueryOptions(): Promise<Options> {
    const cwd = tmpdir();
    const environment = await buildAugmentedEnvAsync(process.env, cwd);
    const pathToClaudeCodeExecutable = await this.resolveClaudeBinary();
    const denyTool: CanUseTool = () =>
      Promise.resolve({
        behavior: 'deny',
        message: 'Model catalog probe does not execute tools.',
      });
    const declineElicitation = (): Promise<ElicitationResult> =>
      Promise.resolve({ action: 'decline' });
    return {
      cwd,
      permissionMode: 'default' as PermissionMode,
      settingSources: [],
      canUseTool: denyTool,
      onElicitation: declineElicitation,
      ...(pathToClaudeCodeExecutable ? { pathToClaudeCodeExecutable } : {}),
      env: environment,
    };
  }

  private toContextUsage(
    usage: SDKControlGetContextUsageResponse,
  ): ClaudeContextUsage | null {
    const percentage = contextPercentage(usage.totalTokens, usage.maxTokens);
    if (percentage === null) return null;
    return {
      model: usage.model,
      totalTokens: usage.totalTokens,
      maxTokens: usage.maxTokens,
      percentage,
      inputTokens:
        (usage.apiUsage?.input_tokens ?? 0) +
        (usage.apiUsage?.cache_creation_input_tokens ?? 0) +
        (usage.apiUsage?.cache_read_input_tokens ?? 0),
      tokenBreakdownAvailable: usage.apiUsage != null,
      outputTokens: usage.apiUsage?.output_tokens ?? 0,
      cacheCreationInputTokens:
        usage.apiUsage?.cache_creation_input_tokens ?? 0,
      cacheReadInputTokens: usage.apiUsage?.cache_read_input_tokens ?? 0,
      autoCompactThreshold: usage.autoCompactThreshold,
      isAutoCompactEnabled: usage.isAutoCompactEnabled,
      memoryFiles: usage.memoryFiles.map((file) => ({
        path: file.path,
        type: file.type,
        tokens: file.tokens,
      })),
      mcpTools: usage.mcpTools.map((tool) => ({
        name: tool.name,
        serverName: tool.serverName,
        tokens: tool.tokens,
        isLoaded: tool.isLoaded,
      })),
    };
  }

  private toTaskUsage(usage: {
    total_tokens: number;
    tool_uses: number;
    duration_ms: number;
  }): ClaudeTaskUsage {
    return {
      totalTokens: usage.total_tokens,
      toolUses: usage.tool_uses,
      durationMs: usage.duration_ms,
    };
  }

  private upsertHookExecution(
    sessionId: number,
    patch: Partial<ClaudeHookExecution> &
      Pick<
        ClaudeHookExecution,
        'hookId' | 'hookName' | 'hookEvent' | 'status' | 'updatedAt'
      >,
  ): ClaudeHookExecution {
    const state = this.ensureRuntimeState(sessionId);
    const existing = state.hooks.find((hook) => hook.hookId === patch.hookId);
    const hook: ClaudeHookExecution = {
      hookId: patch.hookId,
      hookName: patch.hookName,
      hookEvent: patch.hookEvent,
      status: patch.status,
      output: patch.output ?? existing?.output,
      stdout: patch.stdout ?? existing?.stdout,
      stderr: patch.stderr ?? existing?.stderr,
      exitCode: patch.exitCode ?? existing?.exitCode,
      startedAt: patch.startedAt ?? existing?.startedAt,
      updatedAt: patch.updatedAt,
    };

    state.hooks = [
      hook,
      ...state.hooks.filter((item) => item.hookId !== patch.hookId),
    ].slice(0, MAX_RECENT_HOOKS);
    return hook;
  }

  private upsertTask(
    sessionId: number,
    patch: Partial<ClaudeTaskState> &
      Pick<ClaudeTaskState, 'taskId' | 'updatedAt'>,
    started = false,
  ): ClaudeTaskState {
    const state = this.ensureRuntimeState(sessionId);
    const existing = state.tasks.find((task) => task.taskId === patch.taskId);
    const task = mergeClaudeTask(existing, patch, started);
    task.canStop =
      Boolean(this.sessionRuntimes.get(sessionId)?.canStopTask) &&
      isLiveClaudeTask(task) &&
      task.taskType !== 'task_board';
    state.tasks = retainClaudeTasks(
      [task, ...state.tasks.filter((item) => item.taskId !== patch.taskId)],
      (item) => isLiveClaudeTask(item),
    );
    return task;
  }

  private appendRecent<T>(items: T[], item: T, maxItems: number): T[] {
    return [item, ...items].slice(0, maxItems);
  }

  private normalizeHistory(
    messages: HistoryMessage[],
    interactionsByToolUseId: Map<string, ClaudeToolInteractionSummary>,
    childHistory = false,
  ): ClaudeTranscriptItem[] {
    const normalized: ClaudeTranscriptItem[] = [];
    const legacyBlocks = new Map<string, string>();

    for (const message of messages) {
      if (message.type === 'system') {
        const notice = claudeSystemDisplay(message.system ?? message.message);
        if (notice) normalized.push({
          ...notice, id: message.uuid, timestamp: this.resolveMessageTimestamp(message),
          transcriptMessageId: message.uuid,
        });
        continue;
      }
      const rawPayload = message.message as Record<string, any> | null;
      if (!rawPayload) {
        continue;
      }
      if (
        message.type === 'user' &&
        (this.isModelChangeOutput(rawPayload.content) ||
          (message.isSynthetic === true && isImageSourceNote(rawPayload.content)))
      )
        continue;
      const payload =
        typeof rawPayload.content === 'string'
          ? {
              ...rawPayload,
              content: [{ type: 'text', text: rawPayload.content }],
            }
          : rawPayload;
      if (!Array.isArray(payload.content)) {
        continue;
      }
      const timestamp = this.resolveMessageTimestamp(message);
      const parentToolUseId =
        'parent_tool_use_id' in message
          ? (message.parent_tool_use_id ?? undefined)
          : undefined;

      if (message.type === 'user') {
        const imageBlocks = payload.content.map(asRecord).filter((part) => part?.type === 'image');
        const images = imageBlocks.flatMap((part) => {
          const source = asRecord(part?.source);
          const image = savedPromptImage(source?.media_type, source?.data);
          return image ? [image] : [];
        });
        const unsupported = images.length !== imageBlocks.length ||
          payload.content.some((part: unknown) => asRecord(part)?.type === 'document');
        let firstText = true;
        for (const [index, part] of payload.content.entries()) {
          if (
            part.type === 'text' &&
            typeof part.text === 'string' &&
            this.stripInjectedWorktreeContext(part.text).trim()
          ) {
            const normalizedText = this.stripInjectedWorktreeContext(part.text);
            const display = claudeUserDisplay(normalizedText, message);
            if (!display) continue;
            normalized.push({
              id: `${message.uuid}:user:${index}`,
              ...display,
              ...(display.kind === 'user' && firstText && images.length ? { images } : {}),
              ...(display.kind === 'user' && unsupported ? { editUnsupported: true as const } : {}),
              parentToolUseId,
              sourceMessageId: message.uuid,
              transcriptMessageId: message.uuid,
              timestamp,
              authoredAt: timestamp,
            });
            if (display.kind === 'user') firstText = false;
          } else if (part.type === 'tool_result') {
            const normalizedResult = normalizeToolResultContent(part.content);
            normalized.push({
              id: `${message.uuid}:tool_result:${part.tool_use_id ?? index}`,
              kind: 'tool_result',
              providerToolResult: message.tool_use_result,
              toolUseId: part.tool_use_id,
              parentToolUseId,
              sourceMessageId: message.uuid,
              transcriptMessageId: message.uuid,
              content: normalizedResult.content,
              ...(normalizedResult.images.length
                ? { images: normalizedResult.images }
                : {}),
              isError: Boolean(part.is_error),
              timestamp,
              authoredAt: timestamp,
            });
          }
        }
      } else if (message.type === 'assistant') {
        // Use the Anthropic message id as the prefix so history items share an
        // id namespace with streamed items (which key off message_start.message.id).
        // Without this, frontend dedup compares `msg_xxx:assistant` (history) against
        // `msg_xxx` (stream) prefixes derived from different identifiers and fails,
        // re-rendering the streamed message after history sync.
        const apiMessageId =
          typeof payload.id === 'string' && payload.id
            ? payload.id
            : message.uuid;
        // Claude saves each streamed block separately. Its array index may
        // reset to zero; the recorded API index matches the live block ID.
        const apiBlockIndex = payload.content.length === 1 ? message.apiBlockIndex : undefined;
        const streamBlockId = apiBlockIndex === undefined ? undefined : `${apiMessageId}:${apiBlockIndex}`;
        const blockId = (kind: 'assistant' | 'thinking', index: number) => {
          if (streamBlockId) return streamBlockId;
          const id = `${childHistory ? message.uuid : apiMessageId}:${kind}:${index}`;
          const first = legacyBlocks.get(id);
          if (first !== undefined && first !== message.uuid) return `${id}:${message.uuid}`;
          legacyBlocks.set(id, message.uuid);
          return id;
        };
        for (const [index, part] of payload.content.entries()) {
          if (
            part.type === 'text' &&
            typeof part.text === 'string' &&
            part.text.trim()
          ) {
            normalized.push({
              id: blockId('assistant', index),
              kind: 'assistant',
              content: part.text,
              parentToolUseId,
              sourceMessageId: apiMessageId,
              transcriptMessageId: message.uuid,
              timestamp,
              receivedAt: timestamp,
            });
          } else if (
            part.type === 'thinking' &&
            typeof part.thinking === 'string'
          ) {
            normalized.push({
              id: blockId('thinking', index),
              kind: 'thinking',
              content: part.thinking,
              parentToolUseId,
              sourceMessageId: apiMessageId,
              transcriptMessageId: message.uuid,
              timestamp,
              receivedAt: timestamp,
            });
          } else if (part.type === 'tool_use') {
            const canonicalTool = canonicalizeAgentTool(part.name, part.input);
            normalized.push({
              id: `${apiMessageId}:tool_use:${part.id ?? index}`,
              kind: 'tool_use',
              toolUseId: part.id,
              parentToolUseId,
              toolName: part.name,
              providerToolName: part.name,
              toolKind: canonicalTool.toolKind,
              toolDisplayName: canonicalTool.toolDisplayName,
              toolInput: canonicalTool.toolInput,
              providerToolInput: part.input,
              interaction:
                typeof part.id === 'string'
                  ? interactionsByToolUseId.get(part.id)
                  : undefined,
              sourceMessageId: apiMessageId,
              transcriptMessageId: message.uuid,
              timestamp,
              receivedAt: timestamp,
            });
          }
        }
      }
    }

    return linkClaudeTaskNotices(normalized);
  }

  private normalizeTranscriptRecords(
    records: ClaudeTranscriptRecord[],
    interactionsByToolUseId: Map<
      string,
      ClaudeToolInteractionSummary
    > = new Map(),
  ): ClaudeTranscriptItem[] {
    const messages = this.historyMessages(this.selectActiveTranscriptRecords(records));
    return this.normalizeHistory(messages, interactionsByToolUseId);
  }

  private historyMessages(records: readonly ClaudeTranscriptRecord[]): HistoryMessage[] {
    return records.flatMap(record => {
      const { type, uuid } = record;
      if (typeof uuid !== 'string' ||
          (type !== 'user' && type !== 'assistant' && type !== 'system')) return [];
      return [{
        type,
        uuid,
        timestamp:
          typeof record.timestamp === 'string'
            ? record.timestamp
            : new Date().toISOString(),
        message: record.message,
        ...(type === 'system' ? { system: record } : {}),
        isSynthetic: record.isMeta === true || record.isSynthetic === true,
        isCompactSummary: record.isCompactSummary === true,
        origin: record.origin,
        tool_use_result: record.toolUseResult ?? record.tool_use_result,
        apiBlockIndex: typeof record.apiBlockIndex === 'number' &&
          Number.isSafeInteger(record.apiBlockIndex) && record.apiBlockIndex >= 0
          ? record.apiBlockIndex : undefined,
      }];
    });
  }

  /**
   * Rebuilds the conversation a transcript recorded.
   *
   * Claude Code appends every event to the JSONL in the order it happened, but
   * `parentUuid` is written by several independent producers — the model
   * stream, the tool executor, hook runners, the retry layer — that each track
   * their own head. A 429 retry storm, an out-of-order tool result or a
   * background task notification therefore forks the tree even though nothing
   * was rewound, and the fork routinely bypasses whole answered turns. Walking
   * one parent chain drops everything that ended up off that chain, so we
   * replay append order instead: it is what the session actually produced, and
   * it matches wall-clock order to within a couple of seconds.
   *
   * The one branch worth pruning is an edited prompt. Re-submitting anchors the
   * new prompt beside the original and abandons it, and those abandoned prompts
   * are never answered — that is what separates them from a real turn whose
   * head pointer went stale afterwards.
   */
  private selectActiveTranscriptRecords(
    records: ClaudeTranscriptRecord[],
  ): ClaudeTranscriptRecord[] {
    const uniqueRecords = this.dedupeTranscriptRecords(records);
    const supersededUuids = this.collectSupersededPromptUuids(uniqueRecords);

    return uniqueRecords.filter(
      (record) =>
        this.isRenderableTranscriptRecord(record) &&
        record.isSidechain !== true &&
        !supersededUuids.has(record.uuid as string),
    );
  }

  /**
   * Keeps the first copy of every uuid. Transcripts occasionally get a segment
   * replayed into them, and a duplicate of an early record would otherwise
   * reappear in the middle of a later turn.
   */
  private dedupeTranscriptRecords(
    records: ClaudeTranscriptRecord[],
  ): ClaudeTranscriptRecord[] {
    const seenUuids = new Set<string>();
    const uniqueRecords: ClaudeTranscriptRecord[] = [];

    for (const record of records) {
      if (typeof record.uuid === 'string') {
        if (seenUuids.has(record.uuid)) continue;
        seenUuids.add(record.uuid);
      }
      uniqueRecords.push(record);
    }

    return uniqueRecords;
  }

  /**
   * Collects the uuids of prompts that a re-submission replaced, plus
   * everything hanging off them. A prompt only counts as replaced when a later
   * prompt shares its anchor and no assistant ever answered it.
   */
  private collectSupersededPromptUuids(
    records: ClaudeTranscriptRecord[],
  ): Set<string> {
    // Keyed on `string | null` so the root anchor needs no sentinel value: a
    // prompt edited before the session had any history meets its replacement
    // under the null key.
    const childrenByParent = new Map<string | null, ClaudeTranscriptRecord[]>();
    for (const record of records) {
      // A record without the field carries no anchor at all, so it can neither
      // replace another prompt nor be replaced.
      if (!this.hasTranscriptParentUuid(record)) continue;
      const parentUuid = this.getTranscriptParentUuid(record);
      const siblings = childrenByParent.get(parentUuid);
      if (siblings) siblings.push(record);
      else childrenByParent.set(parentUuid, [record]);
    }

    const supersededUuids = new Set<string>();

    for (const siblings of childrenByParent.values()) {
      const prompts = siblings.filter((record) =>
        this.isTranscriptUserPrompt(record),
      );
      if (prompts.length < 2) continue;

      // The last prompt at an anchor is the live one, so it is never dropped.
      for (const prompt of prompts.slice(0, -1)) {
        if (this.transcriptSubtreeHasReply(prompt, childrenByParent)) continue;
        this.collectTranscriptSubtreeUuids(
          prompt,
          childrenByParent,
          supersededUuids,
        );
      }
    }

    return supersededUuids;
  }

  /**
   * A prompt the user submitted, as opposed to a tool result or an injected
   * meta record, both of which also arrive as `user` entries.
   */
  private isTranscriptUserPrompt(record: ClaudeTranscriptRecord): boolean {
    if (record.type !== 'user' || !record.message) return false;
    if (record.isSidechain === true || record.isMeta === true) return false;

    const content = (record.message as { content?: unknown }).content;
    if (this.isModelChangeOutput(content)) return false;
    const context = { origin: record.origin, isSynthetic: record.isSynthetic === true, isCompactSummary: record.isCompactSummary === true };
    if (typeof content === 'string') return claudeUserDisplay(content, context)?.kind === 'user';
    if (!Array.isArray(content)) return true;

    return !content.some(
      (part) => (part as { type?: unknown } | null)?.type === 'tool_result',
    ) && !content.every(value => {
      const part = asRecord(value);
      return part?.type === 'text' && typeof part.text === 'string' &&
        claudeUserDisplay(part.text, context)?.kind !== 'user';
    });
  }

  private transcriptSubtreeHasReply(
    root: ClaudeTranscriptRecord,
    childrenByParent: Map<string | null, ClaudeTranscriptRecord[]>,
  ): boolean {
    const pending: ClaudeTranscriptRecord[] = [root];
    const visitedUuids = new Set<string>();

    while (pending.length) {
      const record = pending.pop() as ClaudeTranscriptRecord;
      const uuid = typeof record.uuid === 'string' ? record.uuid : null;
      if (uuid) {
        if (visitedUuids.has(uuid)) continue;
        visitedUuids.add(uuid);
      }
      if (record !== root && record.type === 'assistant' && record.message) {
        return true;
      }
      if (uuid) pending.push(...(childrenByParent.get(uuid) ?? []));
    }

    return false;
  }

  private collectTranscriptSubtreeUuids(
    root: ClaudeTranscriptRecord,
    childrenByParent: Map<string | null, ClaudeTranscriptRecord[]>,
    collected: Set<string>,
  ): void {
    const pending: ClaudeTranscriptRecord[] = [root];

    while (pending.length) {
      const record = pending.pop() as ClaudeTranscriptRecord;
      if (typeof record.uuid !== 'string' || collected.has(record.uuid)) {
        continue;
      }
      collected.add(record.uuid);
      pending.push(...(childrenByParent.get(record.uuid) ?? []));
    }
  }

  private isRenderableTranscriptRecord(
    record: ClaudeTranscriptRecord,
  ): boolean {
    return typeof record.uuid === 'string' && (
      ((record.type === 'user' || record.type === 'assistant') && !!record.message) ||
      record.type === 'system'
    );
  }

  private hasTranscriptParentUuid(record: ClaudeTranscriptRecord): boolean {
    return Object.prototype.hasOwnProperty.call(record, 'parentUuid');
  }

  private getTranscriptParentUuid(
    record: ClaudeTranscriptRecord,
  ): string | null {
    return typeof record.parentUuid === 'string' && record.parentUuid
      ? record.parentUuid
      : null;
  }

  private recordHistorySnapshot(
    state: RuntimeState,
    items: ClaudeTranscriptItem[],
    source: 'sdk' | 'transcript' | null,
  ): void {
    state.lastHistoryItemCount = items.length;
    state.lastHistoryLoadedAtMs = Date.now();
    state.lastHistorySource = source;
    state.transcriptFallbackUsed = source === 'transcript';
  }

  private async loadHistoryFromTranscript(
    sessionId: number,
    worktreePath: string,
    claudeSessionId: string,
    interactionsByToolUseId: Map<string, ClaudeToolInteractionSummary>,
  ): Promise<ClaudeTranscriptItem[]> {
    const transcriptPath = await this.findTranscriptPath(
      worktreePath,
      claudeSessionId,
    );

    if (!transcriptPath) {
      this.recordHistorySnapshot(
        this.ensureRuntimeState(sessionId, claudeSessionId),
        [],
        null,
      );
      return [];
    }

    try {
      const normalized = await this.transcriptHistoryCache.read(
        transcriptPath,
        async () =>
          this.normalizeTranscriptRecords(
            await this.loadTranscriptRecords(transcriptPath),
          ),
      );
      // Decisions live in SQLite and can change without a transcript append.
      // Attach them after cache retrieval so permission feedback stays fresh.
      for (const item of normalized) {
        if (item.kind === 'tool_use' && item.toolUseId) {
          item.interaction = interactionsByToolUseId.get(item.toolUseId);
        }
      }
      this.recordHistorySnapshot(
        this.ensureRuntimeState(sessionId, claudeSessionId),
        normalized,
        'transcript',
      );
      return normalized;
    } catch (error) {
      this.logger.warn(
        `Failed to load Claude transcript fallback for session ${sessionId}: ${String(error)}`,
      );
      this.recordHistorySnapshot(
        this.ensureRuntimeState(sessionId, claudeSessionId),
        [],
        null,
      );
      return [];
    }
  }

  private async recordInteractionSummary(
    sessionId: number,
    request: ClaudePermissionRequest,
    decision: PermissionDecision,
  ): Promise<ClaudeToolInteractionSummary> {
    const summary = this.buildInteractionSummary(request, decision);
    await this.db
      .insert(schema.claudeToolInteractions)
      .values({
        sessionId,
        toolUseId: request.toolUseId,
        toolName: request.toolName,
        interactionKind: summary.kind,
        decision: summary.decision,
        remember: summary.remember,
        responseContent: this.stringifyJson(summary.content),
        requestSnapshot: this.stringifyJson(summary.requestSnapshot) ?? '{}',
        createdAt: summary.createdAt,
        resolvedAt: summary.resolvedAt,
      })
      .onConflictDoUpdate({
        target: [
          schema.claudeToolInteractions.sessionId,
          schema.claudeToolInteractions.toolUseId,
        ],
        set: {
          toolName: request.toolName,
          interactionKind: summary.kind,
          decision: summary.decision,
          remember: summary.remember,
          responseContent: this.stringifyJson(summary.content),
          requestSnapshot: this.stringifyJson(summary.requestSnapshot) ?? '{}',
          createdAt: summary.createdAt,
          resolvedAt: summary.resolvedAt,
        },
      });

    this.attachInteractionToLiveToolUse(sessionId, request.toolUseId, summary);
    return summary;
  }

  private buildInteractionSummary(
    request: ClaudePermissionRequest,
    decision: PermissionDecision,
  ): ClaudeToolInteractionSummary {
    const requestSnapshot = {
      title: request.title ?? null,
      displayName: request.displayName ?? null,
      description: request.description ?? null,
      decisionReason: request.decisionReason ?? null,
      blockedPath: request.blockedPath ?? null,
      input: request.input ?? null,
      batch: request.batch ?? null,
    };
    const createdAt = request.createdAt;
    const resolvedAt = new Date().toISOString();
    const kind = this.getInteractionKind(request.toolName);
    if (decision.behavior === 'deny' && decision.userInitiated === false) {
      return {
        kind,
        decision: 'cancelled',
        decisionLabel: 'Interrupted',
        decisionTone: 'neutral',
        remember: false,
        content: null,
        requestSnapshot,
        createdAt,
        resolvedAt,
      };
    }
    const content =
      decision.behavior === 'allow'
        ? (decision.content ?? null)
        : decision.message?.trim()
          ? { message: decision.message.trim() }
          : null;

    if (kind === 'ask_user_question') {
      const answers = this.extractInteractionAnswers(content);
      return {
        kind,
        decision: decision.behavior === 'allow' ? 'answered' : 'declined',
        decisionLabel: decision.behavior === 'allow' ? 'Answered' : 'Declined',
        decisionTone: decision.behavior === 'allow' ? 'ok' : 'warn',
        remember: false,
        answers,
        content,
        requestSnapshot,
        createdAt,
        resolvedAt,
      };
    }

    if (kind === 'plan_mode') {
      return {
        kind,
        decision: decision.behavior === 'allow' ? 'approved' : 'denied',
        decisionLabel:
          decision.behavior === 'allow' ? 'Start planning' : 'Not now',
        decisionTone: decision.behavior === 'allow' ? 'ok' : 'warn',
        remember: false,
        content,
        requestSnapshot,
        createdAt,
        resolvedAt,
      };
    }

    if (kind === 'exit_plan_mode') {
      return {
        kind,
        decision: decision.behavior === 'allow' ? 'approved' : 'denied',
        decisionLabel:
          decision.behavior === 'allow' ? 'Approve plan' : 'Keep planning',
        decisionTone: decision.behavior === 'allow' ? 'ok' : 'warn',
        remember: false,
        content,
        requestSnapshot,
        createdAt,
        resolvedAt,
      };
    }

    return {
      kind: 'permission',
      decision:
        decision.behavior === 'allow'
          ? decision.remember
            ? 'approved_always'
            : 'approved'
          : 'denied',
      decisionLabel:
        decision.behavior === 'allow'
          ? decision.remember
            ? 'Always allow'
            : 'Allow once'
          : 'Deny',
      decisionTone: decision.behavior === 'allow' ? 'ok' : 'warn',
      remember: decision.behavior === 'allow' ? decision.remember : false,
      content,
      requestSnapshot,
      createdAt,
      resolvedAt,
    };
  }

  private getInteractionKind(
    toolName: string | undefined,
  ): ClaudeToolInteractionKind {
    const normalized = this.normalizeToolName(toolName ?? '');
    if (normalized === 'askuserquestion') return 'ask_user_question';
    if (normalized === 'enterplanmode') return 'plan_mode';
    if (normalized === 'exitplanmode') return 'exit_plan_mode';
    return 'permission';
  }

  private extractInteractionAnswers(
    content: Record<string, unknown> | null,
  ): ClaudeToolInteractionAnswer[] {
    if (
      !content ||
      typeof content['answers'] !== 'object' ||
      !content['answers']
    ) {
      return [];
    }
    return Object.entries(content['answers'] as Record<string, unknown>).map(
      ([question, answer]) => ({
        question,
        answer: String(answer ?? ''),
      }),
    );
  }

  private attachInteractionToLiveToolUse(
    sessionId: number,
    toolUseId: string,
    interaction: ClaudeToolInteractionSummary,
  ): void {
    const state = this.ensureRuntimeState(sessionId);
    state.liveItems = state.liveItems.map((item) =>
      item.kind === 'tool_use' && item.toolUseId === toolUseId
        ? { ...item, interaction }
        : item,
    );
  }

  private async getInteractionSummaryMap(
    sessionId: number,
  ): Promise<Map<string, ClaudeToolInteractionSummary>> {
    const rows = await this.db
      .select()
      .from(schema.claudeToolInteractions)
      .where(eq(schema.claudeToolInteractions.sessionId, sessionId));

    return new Map(
      rows.map((row) => [row.toolUseId, this.toInteractionSummary(row)]),
    );
  }

  private toInteractionSummary(
    row: ToolInteractionRow,
  ): ClaudeToolInteractionSummary {
    const content = this.parseJsonRecord(row.responseContent);
    const requestSnapshot = this.parseJsonRecord(row.requestSnapshot);
    return {
      kind: row.interactionKind as ClaudeToolInteractionKind,
      decision: row.decision,
      decisionLabel: this.toDecisionLabel(
        row.interactionKind as ClaudeToolInteractionKind,
        row.decision,
      ),
      decisionTone: this.toDecisionTone(row.decision),
      remember: row.remember,
      answers:
        row.interactionKind === 'ask_user_question'
          ? this.extractInteractionAnswers(content)
          : undefined,
      content,
      requestSnapshot,
      createdAt: row.createdAt,
      resolvedAt: row.resolvedAt,
    };
  }

  private toDecisionLabel(
    kind: ClaudeToolInteractionKind,
    decision: string,
  ): string {
    if (decision === 'cancelled') return 'Interrupted';
    if (kind === 'ask_user_question') {
      return decision === 'answered' ? 'Answered' : 'Declined';
    }
    if (kind === 'plan_mode') {
      return decision === 'approved' ? 'Start planning' : 'Not now';
    }
    if (kind === 'exit_plan_mode') {
      return decision === 'approved' ? 'Approve plan' : 'Keep planning';
    }
    if (decision === 'approved_always') return 'Always allow';
    if (decision === 'approved') return 'Allow once';
    return 'Deny';
  }

  private toDecisionTone(
    decision: string,
  ): ClaudeToolInteractionSummary['decisionTone'] {
    if (decision === 'cancelled') return 'neutral';
    return decision === 'denied' || decision === 'declined' ? 'warn' : 'ok';
  }

  private parseJsonRecord(
    value: string | null,
  ): Record<string, unknown> | null {
    if (!value) return null;
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object'
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }

  private stringifyJson(
    value: Record<string, unknown> | null | undefined,
  ): string | null {
    if (!value) return null;
    return JSON.stringify(value);
  }

  private normalizeToolName(name: string): string {
    return name.toLowerCase().replace(/[_-]/g, '');
  }

  private isModelChangeOutput(content: unknown, wrapped = true): boolean {
    const text =
      typeof content === 'string'
        ? content
        : Array.isArray(content) &&
            content.length > 0 &&
            content.every((part: unknown) => {
              const block = asRecord(part);
              return block?.type === 'text' && typeof block.text === 'string';
            })
          ? content.map((part: { text: string }) => part.text).join('\n')
          : '';
    return (
      /^\s*<local-command-stdout>\s*Set model to\b[\s\S]*<\/local-command-stdout>\s*$/.test(
        text,
      ) ||
      (!wrapped && /^\s*Set model to\b/.test(text))
    );
  }

  private stripInjectedWorktreeContext(text: string): string {
    const trimmed = text.trimStart();
    if (!trimmed.startsWith(WORKTREE_CONTEXT_OPEN)) {
      return text;
    }

    const closingIndex = trimmed.indexOf(WORKTREE_CONTEXT_CLOSE);
    if (closingIndex === -1) {
      return text;
    }

    const afterClose = trimmed.slice(
      closingIndex + WORKTREE_CONTEXT_CLOSE.length,
    );
    return afterClose.replace(/^\s+/, '');
  }

  private findPreviousTranscriptMessageId(
    records: ClaudeTranscriptRecord[],
    beforeIndex: number,
  ): string | null {
    for (let index = beforeIndex - 1; index >= 0; index -= 1) {
      const record = records[index];
      if (
        (record.type === 'user' || record.type === 'assistant') &&
        typeof record.uuid === 'string' &&
        record.uuid
      ) {
        return record.uuid;
      }
    }
    return null;
  }

  private findAssistantTranscriptIndexForToolUse(
    records: ClaudeTranscriptRecord[],
    toolUseId: string,
  ): number {
    return records.findIndex((record) => {
      if (record.type !== 'assistant') return false;
      const message = asRecord(record.message);
      const content = message?.['content'];
      if (!Array.isArray(content)) return false;
      return content.some((part) => {
        const partRecord = asRecord(part);
        return (
          partRecord?.['type'] === 'tool_use' &&
          typeof partRecord['id'] === 'string' &&
          partRecord['id'] === toolUseId
        );
      });
    });
  }

  private extractUserTextFromTranscriptRecord(
    record: ClaudeTranscriptRecord,
  ): string {
    const message = asRecord(record.message);
    const content = message?.['content'];
    const rawText =
      typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content
              .map((part) => {
                const partRecord = asRecord(part);
                return partRecord?.['type'] === 'text' &&
                  typeof partRecord['text'] === 'string'
                  ? partRecord['text']
                  : '';
              })
              .filter(Boolean)
              .join('\n')
          : '';
    return this.stripInjectedWorktreeContext(rawText);
  }

  private extractAssistantTextFromTranscriptRecord(
    record: ClaudeTranscriptRecord,
  ): string {
    const message = asRecord(record.message);
    const content = message?.['content'];
    if (!Array.isArray(content)) {
      return typeof content === 'string' ? content : '';
    }
    return content
      .map((part) => {
        const partRecord = asRecord(part);
        if (
          partRecord?.['type'] === 'text' &&
          typeof partRecord['text'] === 'string'
        ) {
          return partRecord['text'];
        }
        if (
          partRecord?.['type'] === 'thinking' &&
          typeof partRecord['thinking'] === 'string'
        ) {
          return partRecord['thinking'];
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }

  private resolveMessageTimestamp(message: unknown): string {
    const timestamp =
      message && typeof message === 'object'
        ? (message as { timestamp?: unknown }).timestamp
        : undefined;
    return typeof timestamp === 'string' && timestamp
      ? timestamp
      : new Date().toISOString();
  }

  private async collectCommandItems(
    worktreePath: string,
  ): Promise<ClaudeAutocompleteItem[]> {
    const [projectDirs, userDirs] = await Promise.all([
      this.collectClaudeProjectDirectories(worktreePath, 'commands'),
      this.collectClaudeConfigDirectories('commands'),
    ]);
    const [projectItems, userItems] = await Promise.all([
      Promise.all(
        projectDirs.map((dir) => this.scanCommandDirectory(dir, 'project')),
      ),
      Promise.all(
        userDirs.map((dir) => this.scanCommandDirectory(dir, 'user')),
      ),
    ]);
    return [...projectItems.flat(), ...userItems.flat()];
  }

  private async collectClaudeSkillItems(
    worktreePath: string,
  ): Promise<ClaudeAutocompleteItem[]> {
    const [projectDirs, userDirs] = await Promise.all([
      this.collectClaudeProjectDirectories(worktreePath, 'skills'),
      this.collectClaudeConfigDirectories('skills'),
    ]);
    const [projectItems, userItems] = await Promise.all([
      Promise.all(
        projectDirs.map((dir) => this.scanClaudeSkillDirectory(dir, 'project')),
      ),
      Promise.all(
        userDirs.map((dir) => this.scanClaudeSkillDirectory(dir, 'user')),
      ),
    ]);
    return [...projectItems.flat(), ...userItems.flat()];
  }

  private async collectExternalSkillItems(
    worktreePath: string,
  ): Promise<ClaudeAutocompleteItem[]> {
    const projectCodexDir = join(worktreePath, '.codex', 'skills');
    const projectAgentsDir = join(worktreePath, '.agents', 'skills');
    const userCodexDir = join(homedir(), '.codex', 'skills');
    const userAgentsDir = join(homedir(), '.agents', 'skills');
    const [projectCodex, projectAgents, userCodex, userAgents] =
      await Promise.all([
        this.scanExternalSkillDirectory(projectCodexDir, 'project'),
        this.scanExternalSkillDirectory(projectAgentsDir, 'project'),
        this.scanExternalSkillDirectory(userCodexDir, 'user'),
        this.scanExternalSkillDirectory(userAgentsDir, 'user'),
      ]);
    return [...projectCodex, ...projectAgents, ...userCodex, ...userAgents];
  }

  private async collectClaudeConfigDirectories(
    subdir: 'commands' | 'skills',
  ): Promise<string[]> {
    const roots = this.getClaudeConfigRoots();
    const results = await Promise.all(
      roots.map(async (root) => {
        const candidate = join(root, subdir);
        return (await this.pathExists(candidate)) ? candidate : null;
      }),
    );
    return results.filter((value): value is string => !!value);
  }

  private async collectClaudeProjectDirectories(
    worktreePath: string,
    subdir: 'commands' | 'skills',
  ): Promise<string[]> {
    const home = resolve(homedir()).normalize('NFC');
    const gitRoot = await this.findGitBoundary(worktreePath);
    const directories: string[] = [];
    let current = resolve(worktreePath).normalize('NFC');

    while (true) {
      if (this.samePath(current, home)) {
        break;
      }

      const candidate = join(current, '.claude', subdir);
      if (await this.pathExists(candidate)) {
        directories.push(candidate);
      }

      if (gitRoot && this.samePath(current, gitRoot)) {
        break;
      }

      const parent = dirname(current);
      if (parent === current) {
        break;
      }
      current = parent;
    }

    if (gitRoot) {
      const canonicalRoot = await this.findCanonicalGitRoot(gitRoot);
      if (canonicalRoot && !this.samePath(canonicalRoot, gitRoot)) {
        const worktreeCandidate = join(gitRoot, '.claude', subdir);
        const canonicalCandidate = join(canonicalRoot, '.claude', subdir);
        if (
          !(await this.pathExists(worktreeCandidate)) &&
          (await this.pathExists(canonicalCandidate))
        ) {
          directories.push(canonicalCandidate);
        }
      }
    }

    return this.uniquePaths(directories);
  }

  private getClaudeConfigRoots(): string[] {
    const configured = process.env['CLAUDE_CONFIG_DIR']?.trim();
    return this.uniquePaths(
      [
        configured ? resolve(configured).normalize('NFC') : null,
        join(homedir(), '.claude').normalize('NFC'),
        join(homedir(), 'claude').normalize('NFC'),
      ].filter((value): value is string => !!value),
    );
  }

  private async findGitBoundary(worktreePath: string): Promise<string | null> {
    let current = resolve(worktreePath).normalize('NFC');
    while (true) {
      if (await this.pathExists(join(current, '.git'))) {
        return current;
      }
      const parent = dirname(current);
      if (parent === current) {
        return null;
      }
      current = parent;
    }
  }

  private async findCanonicalGitRoot(gitRoot: string): Promise<string | null> {
    const gitPath = join(gitRoot, '.git');
    try {
      const raw = await readFile(gitPath, 'utf8');
      const match = raw.match(/gitdir:\s*(.+)\s*$/im);
      if (!match) {
        return gitRoot;
      }

      const gitDir = resolve(gitRoot, match[1].trim());
      const resolvedGitDir = (
        await realpath(gitDir).catch(() => gitDir)
      ).normalize('NFC');
      const worktreesDir = dirname(resolvedGitDir);
      const dotGitDir = dirname(worktreesDir);
      if (
        basename(worktreesDir) === 'worktrees' &&
        basename(dotGitDir) === '.git'
      ) {
        return dirname(dotGitDir).normalize('NFC');
      }
      return dirname(resolvedGitDir).normalize('NFC');
    } catch {
      return gitRoot;
    }
  }

  private samePath(left: string, right: string): boolean {
    return left.normalize('NFC') === right.normalize('NFC');
  }

  private uniquePaths(paths: string[]): string[] {
    const seen = new Set<string>();
    const result: string[] = [];
    for (const path of paths) {
      const normalized = path.normalize('NFC');
      if (seen.has(normalized)) {
        continue;
      }
      seen.add(normalized);
      result.push(normalized);
    }
    return result;
  }

  private async scanCommandDirectory(
    baseDir: string,
    source: 'project' | 'user',
  ): Promise<ClaudeAutocompleteItem[]> {
    if (!(await this.pathExists(baseDir))) {
      return [];
    }

    const files = await this.walkDirectory(baseDir, (entryName) =>
      entryName.endsWith('.md'),
    );
    const entries = this.normalizeLegacyCommandFiles(baseDir, files);
    const items: Array<ClaudeAutocompleteItem | null> = await Promise.all(
      entries.map(async (entry) => {
        const metadata = await this.readAutocompleteMetadata(
          entry.filePath,
          entry.isSkillFile ? 'Use this Claude skill' : 'Custom Claude command',
        );
        if (!metadata.userInvocable) {
          return null;
        }

        const commandName = entry.isSkillFile
          ? this.buildLegacySkillCommandName(baseDir, entry.filePath)
          : this.buildLegacyRegularCommandName(baseDir, entry.filePath);
        return {
          id: `${source}:command:${commandName}`,
          kind: entry.isSkillFile ? ('skill' as const) : ('command' as const),
          trigger: '/' as const,
          label: commandName,
          insertText: `${commandName} `,
          description: metadata.description,
          detail: this.getClaudeDetailLabel(
            dirname(baseDir),
            'commands',
            source,
          ),
          source,
        };
      }),
    );
    return items.filter(
      (item): item is ClaudeAutocompleteItem => item !== null,
    );
  }

  private async scanClaudeSkillDirectory(
    baseDir: string,
    source: 'project' | 'user',
  ): Promise<ClaudeAutocompleteItem[]> {
    if (!(await this.pathExists(baseDir))) {
      return [];
    }

    const files = await this.walkDirectory(
      baseDir,
      (entryName) => entryName === 'SKILL.md',
    );
    const items = await Promise.all(
      files.map(async (filePath) => {
        const metadata = await this.readAutocompleteMetadata(
          filePath,
          `Use the ${basename(dirname(filePath))} skill`,
        );
        if (!metadata.userInvocable) {
          return [];
        }

        const skillDir = basename(dirname(filePath));
        const detail = this.getClaudeDetailLabel(
          dirname(baseDir),
          'skills',
          source,
        );
        return [
          {
            id: `${source}:skill:slash:${skillDir}`,
            kind: 'skill' as const,
            trigger: '/' as const,
            label: `/${skillDir}`,
            insertText: `/${skillDir} `,
            description: metadata.description,
            detail,
            source,
          },
          {
            id: `${source}:skill:dollar:${skillDir}`,
            kind: 'skill' as const,
            trigger: '$' as const,
            label: `$${skillDir}`,
            insertText: `$${skillDir} `,
            description: metadata.description,
            detail,
            source,
          },
        ];
      }),
    );
    return items.flat();
  }

  private async scanExternalSkillDirectory(
    baseDir: string,
    source: 'project' | 'user',
  ): Promise<ClaudeAutocompleteItem[]> {
    if (!(await this.pathExists(baseDir))) {
      return [];
    }

    const files = await this.walkDirectory(
      baseDir,
      (entryName) => entryName === 'SKILL.md',
    );
    const items = await Promise.all(
      files.map(async (filePath) => {
        const skillDir = basename(dirname(filePath));
        const metadata = await this.readAutocompleteMetadata(
          filePath,
          `Use the ${skillDir} skill`,
        );
        return {
          id: `${source}:external-skill:${skillDir}`,
          kind: 'skill' as const,
          trigger: '$' as const,
          label: `$${skillDir}`,
          insertText: `$${skillDir} `,
          description: metadata.description,
          detail: source === 'project' ? 'Project skill' : 'Installed skill',
          source,
        };
      }),
    );
    return items;
  }

  private normalizeLegacyCommandFiles(
    baseDir: string,
    files: string[],
  ): Array<{ filePath: string; isSkillFile: boolean }> {
    const filesByDir = new Map<string, string[]>();
    for (const file of files) {
      const dir = dirname(file);
      filesByDir.set(dir, [...(filesByDir.get(dir) ?? []), file]);
    }

    const result: Array<{ filePath: string; isSkillFile: boolean }> = [];
    for (const dirFiles of filesByDir.values()) {
      const skillFile = dirFiles.find((file) =>
        /^skill\.md$/i.test(basename(file)),
      );
      if (skillFile) {
        result.push({ filePath: skillFile, isSkillFile: true });
        continue;
      }
      for (const filePath of dirFiles) {
        result.push({ filePath, isSkillFile: false });
      }
    }
    return result;
  }

  private buildLegacySkillCommandName(
    baseDir: string,
    filePath: string,
  ): string {
    const skillDirectory = dirname(filePath);
    const namespace = this.buildLegacyNamespace(
      dirname(skillDirectory),
      baseDir,
    );
    const commandBaseName = basename(skillDirectory);
    return `/${namespace ? `${namespace}/` : ''}${commandBaseName}`;
  }

  private buildLegacyRegularCommandName(
    baseDir: string,
    filePath: string,
  ): string {
    const namespace = this.buildLegacyNamespace(dirname(filePath), baseDir);
    const commandBaseName = basename(filePath).replace(/\.md$/i, '');
    return `/${namespace ? `${namespace}/` : ''}${commandBaseName}`;
  }

  private buildLegacyNamespace(targetDir: string, baseDir: string): string {
    if (this.samePath(targetDir, baseDir)) {
      return '';
    }
    return relative(baseDir, targetDir).replace(/\\/g, '/');
  }

  private getClaudeDetailLabel(
    configRoot: string,
    subdir: 'commands' | 'skills',
    source: 'project' | 'user',
  ): string {
    if (source === 'project') {
      return `.claude/${subdir}`;
    }
    const dotClaude = join(homedir(), '.claude');
    const bareClaude = join(homedir(), 'claude');
    if (this.samePath(configRoot, dotClaude)) {
      return `~/.claude/${subdir}`;
    }
    if (this.samePath(configRoot, bareClaude)) {
      return `~/claude/${subdir}`;
    }
    return `${configRoot}/${subdir}`;
  }

  private async readAutocompleteMetadata(
    filePath: string,
    fallback: string,
  ): Promise<{ description: string; userInvocable: boolean }> {
    try {
      const raw = await readFile(filePath, 'utf8');
      const { content, frontmatter } = this.parseFrontmatter(raw);
      const description =
        frontmatter['description'] ||
        this.extractDescription(content) ||
        fallback;
      const userInvocableRaw = frontmatter['user-invocable'];
      const userInvocable =
        userInvocableRaw == null
          ? true
          : !['false', '0', 'no', 'off'].includes(
              String(userInvocableRaw).trim().toLowerCase(),
            );
      return { description, userInvocable };
    } catch {
      return { description: fallback, userInvocable: true };
    }
  }

  private parseFrontmatter(raw: string): {
    content: string;
    frontmatter: Record<string, string>;
  } {
    const match = raw.match(/^---\s*\r?\n([\s\S]*?)\r?\n---\s*\r?\n?/);
    if (!match) {
      return { content: raw, frontmatter: {} };
    }

    const frontmatter: Record<string, string> = {};
    for (const line of match[1].split(/\r?\n/)) {
      const parts = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.+)$/);
      if (!parts) continue;
      frontmatter[parts[1].toLowerCase()] = parts[2]
        .trim()
        .replace(/^['"]|['"]$/g, '');
    }

    return {
      content: raw.slice(match[0].length),
      frontmatter,
    };
  }

  private extractDescription(content: string): string | null {
    const lines = content
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    return (
      lines.find((line) => !line.startsWith('#') && !line.startsWith('---')) ??
      null
    );
  }

  private async walkDirectory(
    baseDir: string,
    predicate: (entryName: string) => boolean,
  ): Promise<string[]> {
    const entries = await readdir(baseDir, { withFileTypes: true });
    const files: string[] = [];

    for (const entry of entries) {
      const fullPath = join(baseDir, entry.name);
      if (entry.isDirectory()) {
        files.push(...(await this.walkDirectory(fullPath, predicate)));
        continue;
      }

      if (entry.isFile() && predicate(entry.name)) {
        files.push(fullPath);
      }
    }

    return files;
  }

  private async readDescription(
    filePath: string,
    fallback: string,
  ): Promise<string> {
    try {
      const raw = await readFile(filePath, 'utf8');
      const lines = raw
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      const firstMeaningfulLine = lines.find(
        (line) => !line.startsWith('---') && !line.startsWith('# '),
      );
      return firstMeaningfulLine ?? fallback;
    } catch {
      return fallback;
    }
  }

  private async pathExists(targetPath: string): Promise<boolean> {
    try {
      await access(targetPath, fsConstants.R_OK);
      return true;
    } catch {
      return false;
    }
  }

  private async rebindTranscript(
    sessionId: number,
    session: AgentRuntimeSession,
  ): Promise<void> {
    if (
      !session.claudeSessionId ||
      session.claudeSessionId === '-1' ||
      !session.transcriptWorktreePath ||
      session.transcriptWorktreePath === session.worktreePath
    )
      return;
    const source = await this.findTranscriptPath(
      session.transcriptWorktreePath,
      session.claudeSessionId,
    );
    if (!source)
      throw new ConflictException(
        'The saved conversation could not be found. Start a new session in this task.',
      );
    const destination = this.getTranscriptPath(
      session.worktreePath,
      session.claudeSessionId,
    );
    await mkdir(dirname(destination), { recursive: true });
    // The persisted provenance is authoritative. A previous assignment may have
    // left an older copy here; replace it atomically before changing provenance.
    // Runtime startup awaits this method, so a failed DB write cannot extend the
    // destination and a retry can safely copy the same authoritative source.
    const temporary = `${destination}.${randomUUID()}.tmp`;
    try {
      await copyFile(source, temporary, fsConstants.COPYFILE_EXCL);
      await rename(temporary, destination);
    } finally {
      await rm(temporary, { force: true });
    }
    const sourceChildren = join(dirname(source), session.claudeSessionId);
    const destinationChildren = join(
      dirname(destination),
      session.claudeSessionId,
    );
    try {
      await cp(sourceChildren, destinationChildren, {
        recursive: true,
        force: true,
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await this.db
      .update(schema.sessions)
      .set({ transcriptWorktreePath: session.worktreePath })
      .where(eq(schema.sessions.id, sessionId));
    session.transcriptWorktreePath = session.worktreePath;
  }

  private getTranscriptPath(
    worktreePath: string,
    claudeSessionId: string,
  ): string {
    return join(
      homedir(),
      '.claude',
      'projects',
      sanitizeClaudeProjectPath(worktreePath),
      `${claudeSessionId}.jsonl`,
    );
  }

  private async findTranscriptPath(
    worktreePath: string,
    claudeSessionId: string,
  ): Promise<string | null> {
    const key = JSON.stringify([worktreePath, claudeSessionId]);
    const computedPath = this.getTranscriptPath(worktreePath, claudeSessionId);
    if (await this.pathExists(computedPath)) {
      return computedPath;
    }

    const resolvedPath = await this.resolveWorktreePath(worktreePath);
    if (resolvedPath !== worktreePath) {
      const resolvedComputedPath = this.getTranscriptPath(
        resolvedPath,
        claudeSessionId,
      );
      if (await this.pathExists(resolvedComputedPath)) {
        return resolvedComputedPath;
      }
    }

    // Prefer the current runtime directory even if an older fallback copy is
    // still present after a transcript migration.
    const cachedPath = this.transcriptPaths.get(key);
    if (cachedPath && (await this.pathExists(cachedPath))) return cachedPath;
    this.transcriptPaths.delete(key);

    const projectsDir = join(homedir(), '.claude', 'projects');
    try {
      const entries = await readdir(projectsDir);
      for (const entry of entries) {
        const candidatePath = join(
          projectsDir,
          entry,
          `${claudeSessionId}.jsonl`,
        );
        if (await this.pathExists(candidatePath)) {
          if (this.transcriptPaths.size >= 256) {
            this.transcriptPaths.delete(
              this.transcriptPaths.keys().next().value!,
            );
          }
          this.transcriptPaths.set(key, candidatePath);
          return candidatePath;
        }
      }
    } catch {
      // projects directory doesn't exist or can't be read
    }

    return null;
  }

  private async resolveWorktreePath(worktreePath: string): Promise<string> {
    try {
      const resolved = resolve(worktreePath);
      const real = await realpath(resolved);
      return real.normalize('NFC');
    } catch {
      return worktreePath.normalize('NFC');
    }
  }

  private async loadTranscriptRecords(
    transcriptPath: string,
  ): Promise<ClaudeTranscriptRecord[]> {
    const raw = await readFile(transcriptPath, 'utf8');
    const records: ClaudeTranscriptRecord[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        records.push(JSON.parse(trimmed) as ClaudeTranscriptRecord);
      } catch {
        // Truncated line from an interrupted write — skip and recover what we can.
      }
    }
    return records;
  }

  private resetEphemeralRuntimeState(state: RuntimeState): void {
    state.notices.clear();
    state.runPhase = 'idle';
    state.sessionState = 'idle';
    state.canInterrupt = false;
    state.pendingPermissionRequest = null;
    state.pendingUserInputRequest = null;
    state.liveItems = [];
    state.lastError = null;
  }

  private async requestRunTeardown(
    sessionId: number,
    run: ActiveRunState,
    options: { invalidateSession?: boolean } = {},
  ): Promise<void> {
    if (run.tornDown) {
      return;
    }

    run.tornDown = true;
    run.interruptRequested = true;
    // A user-submitted run has submitPrompt awaiting its turn and resolving
    // completion in a finally block. An autonomous background run has no such
    // awaiter, and handleSdkMessage stops processing its messages the moment
    // interruptRequested flips — so nothing would ever resolve it and
    // interrupt() would hang. Settle it here.
    if (run.isBackground) {
      run.resolveCompletion();
    }
    this.logStartupTiming(
      sessionId,
      run.runId,
      run.startedAtMs,
      'interrupt_requested',
      {
        invalidateSession: Boolean(options.invalidateSession),
      },
    );
    if (options.invalidateSession) {
      this.invalidatedSessions.add(sessionId);
    }

    const state = this.ensureRuntimeState(sessionId);
    state.pendingPermissionRequest = null;
    state.pendingUserInputRequest = null;
    state.canInterrupt = false;
    state.runPhase = 'idle';
    state.sessionState = 'idle';

    if (!options.invalidateSession) {
      this.emitRunState(sessionId);
    }

    for (const [
      queuedPermissionRequestId,
      permission,
    ] of run.permissionRequests.entries()) {
      if (!options.invalidateSession && permission.request.agentId) continue;
      permission?.resolve({
        behavior: 'deny',
        message: 'Run interrupted by user',
        userInitiated: false,
      });
      run.permissionRequests.delete(queuedPermissionRequestId);
    }
    run.permissionRequestOrder = state.permissionRequestOrder =
      run.permissionRequestOrder.filter((id) => run.permissionRequests.has(id));
    this.restorePendingChildPermission(state);

    for (const requestId of run.userInputRequests.keys())
      this.settleUserInput(sessionId, state, requestId, { action: 'cancel' });

    try {
      await run.query.interrupt();
      // The CLI may already have accepted a later user message. Its receipt
      // names sends that survive interrupt; do not discard that next response.
      if (!options.invalidateSession && run.query.pendingInputCount > 0) {
        run.interruptRequested = false;
        run.tornDown = false;
      }
    } catch (error) {
      if (!this.isIgnorableInterruptedRunError(error)) {
        this.logger.debug(
          `Interrupt request failed for session ${sessionId}: ${String(error)}`,
        );
      }
    }

    if (options.invalidateSession) {
      try {
        await run.query.close();
      } catch (error) {
        this.logger.debug(
          `Closing interrupted query failed for session ${sessionId}: ${String(error)}`,
        );
      }
      if (this.sessionRuntimes.get(sessionId) === run.query) {
        this.sessionRuntimes.delete(sessionId);
      }
      this.sessionRuntimeCreateInFlight.delete(sessionId);
    }
  }
}

const MAX_PROJECT_KEY_LENGTH = 200;

function sanitizeClaudeProjectPath(worktreePath: string): string {
  const encoded = worktreePath.normalize('NFC').replace(/[^a-zA-Z0-9]/g, '-');
  if (encoded.length <= MAX_PROJECT_KEY_LENGTH) {
    return encoded;
  }
  const hash = Math.abs(hashString(encoded)).toString(36);
  return `${encoded.slice(0, MAX_PROJECT_KEY_LENGTH)}-${hash}`;
}

function normalizeToolResultContent(content: unknown): Pick<
  ClaudeTranscriptItem,
  'content' | 'images'
> & {
  images: NonNullable<ClaudeTranscriptItem['images']>;
} {
  if (content === null || content === undefined)
    return { content: '', images: [] };
  if (typeof content === 'string') return { content, images: [] };
  const images: NonNullable<ClaudeTranscriptItem['images']> = [];
  if (Array.isArray(content)) {
    const parts = content.map((block) => {
      if (typeof block === 'string') return block;
      if (block && typeof block === 'object') {
        const b = block as Record<string, unknown>;
        if (b['type'] === 'text' && typeof b['text'] === 'string') {
          return b['text'];
        }
        if (b['type'] === 'image') {
          const source = asRecord(b['source']);
          const mediaType = source?.['media_type'];
          const data = source?.['data'];
          if (
            source?.['type'] === 'base64' &&
            isSupportedTranscriptImageType(mediaType) &&
            typeof data === 'string' &&
            data.length > 0
          ) {
            images.push({ mediaType, data });
          }
          return '';
        }
      }
      try {
        return JSON.stringify(block);
      } catch {
        return String(block);
      }
    });
    return {
      content: parts.filter((p) => p.length > 0).join('\n\n'),
      images,
    };
  }
  try {
    return { content: JSON.stringify(content), images };
  } catch {
    return { content: String(content), images };
  }
}

function isSupportedTranscriptImageType(
  value: unknown,
): value is NonNullable<ClaudeTranscriptItem['images']>[number]['mediaType'] {
  return (
    value === 'image/png' ||
    value === 'image/jpeg' ||
    value === 'image/gif' ||
    value === 'image/webp'
  );
}

// Claude writes image paths and resize details in a separate user-role
// companion message (isMeta on disk, isSynthetic on the SDK stream).
function isImageSourceNote(content: unknown): boolean {
  const matches = (text: unknown) =>
    typeof text === 'string' && /^\[Image: source: [^\r\n]+\]$/.test(text.trim());
  if (typeof content === 'string') return matches(content);
  return (
    Array.isArray(content) &&
    content.length > 0 &&
    content.every((part) => {
      const block = asRecord(part);
      return block?.type === 'text' && matches(block.text);
    })
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : null;
}

function hashString(str: string): number {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = ((hash << 5) - hash + char) | 0;
  }
  return hash;
}

function flushIo(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  let timeout: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<T>((_resolve, reject) => {
    timeout = setTimeout(() => reject(new Error(message)), timeoutMs);
  });

  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timeout) {
      clearTimeout(timeout);
    }
  });
}

export function loadClaudeSdkPackageMetadata(
  options: {
    runtimeRoot?: string;
    packageAnchors?: string[];
  } = {},
): ClaudeSdkPackageMetadata {
  const runtimeRoot = options.runtimeRoot ?? getBackendRuntimeRoot();
  const candidates = new Set<string>([
    join(
      runtimeRoot,
      'apps',
      'backend',
      'node_modules',
      '@anthropic-ai',
      'claude-agent-sdk',
      'package.json',
    ),
    join(
      runtimeRoot,
      'node_modules',
      '@anthropic-ai',
      'claude-agent-sdk',
      'package.json',
    ),
  ]);

  if (options.packageAnchors === undefined) {
    try {
      const sdkEntry = createRequire(__filename).resolve(
        '@anthropic-ai/claude-agent-sdk',
      );
      candidates.add(join(dirname(sdkEntry), 'package.json'));
    } catch {
      // Packaged runtimes may only stage package metadata at a runtime-root
      // candidate below rather than expose it through normal resolution.
    }
  }

  const packageAnchors = options.packageAnchors ?? [
    join(runtimeRoot, 'package.json'),
    join(runtimeRoot, 'apps', 'backend', 'package.json'),
    join(__dirname, '..', '..', '..', 'package.json'),
    join(__dirname, '..', '..', '..', '..', '..', 'package.json'),
  ];

  for (const packageAnchor of packageAnchors) {
    try {
      const scopedRequire = createRequire(packageAnchor);
      candidates.add(
        scopedRequire.resolve('@anthropic-ai/claude-agent-sdk/package.json'),
      );
    } catch {
      // Ignore missing package resolution for this anchor and continue searching.
    }
  }

  for (const candidate of candidates) {
    try {
      return JSON.parse(
        readFileSync(candidate, 'utf-8'),
      ) as ClaudeSdkPackageMetadata;
    } catch {
      // Try next package location.
    }
  }

  return { version: 'unknown' };
}
