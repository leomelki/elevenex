import type { McpScope, McpTransport, McpConnectionStatus, McpConfigStatus, McpServerEntry, McpDiagnosticMessage, McpDiagnosticGroup, McpSnapshot, McpAuthStartResult } from '../mcp/mcp.types.js';
export type ClaudeRunPhase = 'idle' | 'running' | 'waiting' | 'error';
export type ClaudeSessionExecutionState =
  | 'idle'
  | 'running'
  | 'requires_action'
  | null;
export type ClaudeRuntimeWarmState = 'cold' | 'prewarming' | 'warm' | 'closing';
export type ClaudePermissionMode =
  | 'default'
  | 'acceptEdits'
  | 'bypassPermissions'
  | 'plan'
  | 'dontAsk'
  | 'auto'
  | string;
export type ClaudeFastModeState = 'off' | 'cooldown' | 'on';
export type ClaudeReasoningEffort =
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max'
  | string;

export type ClaudeTranscriptItemKind =
  | 'user'
  | 'assistant'
  | 'thinking'
  | 'tool_use'
  | 'tool_result'
  | 'system'
  | 'error';

export type AgentToolKind =
  | 'read'
  | 'image_view'
  | 'write'
  | 'edit'
  | 'notebook_edit'
  | 'bash'
  | 'grep'
  | 'glob'
  | 'web_fetch'
  | 'web_search'
  | 'file_changes'
  | 'task_agent'
  | 'agent_collaboration'
  | 'todo_write'
  | 'ask_user_question'
  | 'enter_plan_mode'
  | 'exit_plan_mode'
  | 'worktree'
  | 'lsp'
  | 'skill'
  | 'mcp'
  | 'unknown';

export type ClaudeToolInteractionKind =
  | 'permission'
  | 'ask_user_question'
  | 'plan_mode'
  | 'exit_plan_mode';

export type ClaudeToolInteractionTone = 'ok' | 'warn' | 'neutral';

export interface ClaudeToolInteractionAnswer {
  question: string;
  answer: string;
}

export interface ClaudeToolInteractionSummary {
  kind: ClaudeToolInteractionKind;
  decision: string;
  decisionLabel: string;
  decisionTone: ClaudeToolInteractionTone;
  remember: boolean;
  answers?: ClaudeToolInteractionAnswer[];
  content?: Record<string, unknown> | null;
  requestSnapshot?: Record<string, unknown> | null;
  createdAt: string;
  resolvedAt: string;
}

export interface ClaudeTranscriptItem {
  turnChanges?: import('../agent-runtime/turn-change-stats.js').TurnChangeDetails;
  agentId?: string;
  id: string;
  kind: ClaudeTranscriptItemKind;
  assistantPhase?: import('@elevenex/shared').AssistantMessagePhase;
  notice?: import('@elevenex/shared').SessionChatNotice;
  contentType?: 'message' | 'plan';
  content?: string;
  /** Routing and readable payload of an incoming agent message, not assistant output. */
  agentMessage?: {
    sender: string;
    senderId?: string;
    recipient?: string;
    messageType: 'message' | 'result';
    resultStatus?: 'error' | 'stopped' | 'unavailable';
    body?: string;
    bodyUnavailable: boolean;
  };
  /** Claude task notifications can precede their tool receipt or arrive after a turn. */
  claudeTaskNotice?: {
    taskId: string;
    status: 'running' | 'completed' | 'stopped' | 'error';
    toolUseId?: string;
    summary?: string;
    result?: string;
  };
  images?: ClaudeTranscriptImage[];
  toolUseId?: string;
  parentToolUseId?: string;
  toolName?: string;
  providerToolName?: string;
  toolKind?: AgentToolKind;
  toolDisplayName?: string;
  toolInput?: unknown;
  providerToolInput?: unknown;
  providerToolResult?: unknown;
  /** Native child identity reported by the tool before its terminal receipt. */
  nativeTask?: {
    readonly agentId: string;
    readonly provider: string;
    readonly model?: string;
    readonly status?: 'running' | 'completed' | 'error' | 'stopped';
    readonly detail?: string;
  };
  interaction?: ClaudeToolInteractionSummary;
  isError?: boolean;
  isSynthetic?: boolean;
  sourceMessageId?: string;
  /** The provider can display this prompt but cannot rewind safely at its boundary. */
  editUnsupported?: true;
  transcriptMessageId?: string;
  timestamp: string;
  authoredAt?: string;
  receivedAt?: string;
}

export interface ClaudeTranscriptImage {
  mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
  data: string;
}

export interface ClaudePermissionRequest {
  requestId: string;
  toolUseId: string;
  toolName: string;
  providerToolName?: string;
  toolKind?: AgentToolKind;
  toolDisplayName?: string;
  input: unknown;
  providerInput?: unknown;
  agentId?: string;
  title?: string;
  displayName?: string;
  description?: string;
  decisionReason?: string;
  blockedPath?: string;
  suppressAlwaysAllowRule?: boolean;
  suggestions?: ClaudePermissionUpdate[];
  /** Repeated MCP calls emitted together. One decision applies to this one-shot batch. */
  batch?: ClaudePermissionBatchItem[];
  createdAt: string;
}

export interface ClaudePermissionBatchItem {
  toolUseId: string;
  toolName: string;
  toolDisplayName?: string;
  input: unknown;
}

export interface ClaudeUserInputRequest {
  requestId: string;
  agentId?: string;
  /** Defaults to true for providers using blocking elicitations. */
  isBlocking?: boolean;
  serverName: string;
  message: string;
  decision?: 'confirm' | 'unsupported';
  mode?: 'form' | 'url';
  url?: string;
  elicitationId?: string;
  requestedSchema?: Record<string, unknown>;
  questions?: {
    id?: string;
    question: string;
    header?: string;
    options: {
      label: string;
      description?: string;
      preview?: string;
    }[];
    multiSelect?: boolean;
  }[];
  title?: string;
  displayName?: string;
  description?: string;
  createdAt: string;
}

export interface ClaudePermissionRuleValue {
  toolName: string;
  ruleContent?: string;
}

export type ClaudePermissionUpdate =
  | {
      type: 'addRules' | 'replaceRules' | 'removeRules';
      rules: ClaudePermissionRuleValue[];
      behavior: string;
      destination:
        | 'userSettings'
        | 'projectSettings'
        | 'localSettings'
        | 'session'
        | 'cliArg';
    }
  | {
      type: 'setMode';
      mode: ClaudePermissionMode;
      destination:
        | 'userSettings'
        | 'projectSettings'
        | 'localSettings'
        | 'session'
        | 'cliArg';
    }
  | {
      type: 'addDirectories' | 'removeDirectories';
      directories: string[];
      destination:
        | 'userSettings'
        | 'projectSettings'
        | 'localSettings'
        | 'session'
        | 'cliArg';
    };

export type ClaudeAutocompleteItemKind = 'command' | 'skill' | 'agent';

export interface ClaudeAutocompleteItem {
  id: string;
  kind: ClaudeAutocompleteItemKind;
  trigger: '/' | '$' | '@';
  label: string;
  insertText: string;
  description: string;
  detail?: string;
  source: 'builtin' | 'project' | 'user' | 'runtime';
}

export interface ClaudeModelOption {
  id: string;
  /** Canonical wire ID reported by Claude for this catalog alias. */
  resolvedModel?: string;
  displayName: string;
  description: string;
  supportsEffort?: boolean;
  supportsFastMode?: boolean;
  supportsAutoMode?: boolean;
  /**
   * Thinking levels this specific model accepts, when the provider tells us.
   * Absent means "unknown" — fall back to the provider-wide list.
   */
  reasoningEfforts?: string[];
  /** True for the model the provider itself falls back to. */
  isProviderDefault?: boolean;
}

export interface ClaudeContextUsage {
  model: string | null;
  totalTokens: number;
  maxTokens: number;
  percentage: number;
  /** Latest response input, including cache reads and writes. */
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  /** False when the harness has not reported response-level usage. */
  tokenBreakdownAvailable?: boolean;
  autoCompactThreshold?: number;
  isAutoCompactEnabled?: boolean;
  memoryFiles: {
    path: string;
    type: string;
    tokens: number;
  }[];
  mcpTools: {
    name: string;
    serverName: string;
    tokens: number;
    isLoaded?: boolean;
  }[];
}

export interface ClaudeRuntimeSessionMetadata {
  cwd: string;
  model: string;
  permissionMode: ClaudePermissionMode;
  claudeCodeVersion: string;
  outputStyle: string;
  apiKeySource: string;
  tools: string[];
  slashCommands: string[];
  skills: string[];
  agents: string[];
  fastModeState: ClaudeFastModeState | null;
  mcpServers: {
    name: string;
    status: string;
  }[];
  plugins: {
    name: string;
    path: string;
    source?: string;
  }[];
}

export type ClaudeMcpScope = McpScope;
export type ClaudeMcpTransport = McpTransport;
export type ClaudeMcpConnectionStatus = McpConnectionStatus;
export type ClaudeMcpConfigStatus = McpConfigStatus;
export type ClaudeMcpServerEntry = McpServerEntry;
export type ClaudeMcpDiagnosticMessage = McpDiagnosticMessage;
export type ClaudeMcpDiagnosticGroup = McpDiagnosticGroup;
export type ClaudeMcpSnapshot = McpSnapshot;
export type ClaudeMcpAuthStartResult = McpAuthStartResult;

export interface ClaudeRuntimeStatus {
  status: 'compacting' | 'requesting' | null;
  permissionMode?: ClaudePermissionMode;
  compactResult?: 'success' | 'failed';
  compactError?: string;
}

export interface ClaudeAuthStatus {
  isAuthenticating: boolean;
  output: string[];
  error?: string;
}

export interface ClaudeRateLimit {
  status: 'allowed' | 'allowed_warning' | 'rejected';
  resetsAt?: number;
  rateLimitType?:
    | 'five_hour'
    | 'seven_day'
    | 'seven_day_opus'
    | 'seven_day_sonnet'
    | 'seven_day_overage_included'
    | 'overage';
  utilization?: number;
  overageStatus?: 'allowed' | 'allowed_warning' | 'rejected';
  overageResetsAt?: number;
  overageDisabledReason?: string;
  isUsingOverage?: boolean;
  surpassedThreshold?: number;
}

export interface ClaudeNotification {
  key: string;
  text: string;
  priority: 'low' | 'medium' | 'high' | 'immediate';
  color?: string;
  timeoutMs?: number;
  timestamp: string;
}

export interface ClaudeApiRetry {
  attempt: number;
  maxRetries: number;
  retryDelayMs: number;
  errorStatus: number | null;
  error: string;
  timestamp: string;
}

export interface ClaudePluginInstallProgress {
  status: 'started' | 'installed' | 'failed' | 'completed';
  name?: string;
  error?: string;
  timestamp: string;
}

export interface ClaudeHookEvent {
  eventName: string;
  claudeSessionId?: string;
  cwd?: string;
  permissionMode?: string;
  agentId?: string;
  agentType?: string;
  timestamp: string;
  raw: Record<string, unknown>;
}

export interface ClaudeHookExecution {
  hookId: string;
  hookName: string;
  hookEvent: string;
  status: 'running' | 'success' | 'error' | 'cancelled';
  output?: string;
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  startedAt?: string;
  updatedAt: string;
}

export interface ClaudeTaskUsage {
  totalTokens: number;
  toolUses: number;
  durationMs: number;
}

export interface ClaudeTaskState {
  taskId: string;
  canStop?: boolean;
  runId?: string;
  parentTaskId?: string;
  subagentType?: string;
  ambient?: boolean;
  startedAt?: string;
  status:
    | 'pending'
    | 'running'
    | 'paused'
    | 'completed'
    | 'failed'
    | 'killed'
    | 'stopped'
    | 'unavailable';
  description?: string;
  taskType?: string;
  workflowName?: string;
  toolUseId?: string;
  prompt?: string;
  outputFile?: string;
  summary?: string;
  lastToolName?: string;
  usage?: ClaudeTaskUsage;
  skipTranscript?: boolean;
  error?: string;
  endTime?: number;
  totalPausedMs?: number;
  isBackgrounded?: boolean;
  subject?: string;
  teammateName?: string;
  teamName?: string;
  updatedAt: string;
}

export interface ClaudeTaskLifecycle {
  taskId: string;
  event: 'created' | 'completed';
  subject: string;
  description?: string;
  teammateName?: string;
  teamName?: string;
  timestamp: string;
}

export interface ClaudeSubagentState {
  agentId: string;
  taskId?: string;
  runId?: string;
  isBackgrounded?: boolean;
  lastToolName?: string;
  usage?: ClaudeTaskUsage;
  worktreePath?: string;
  stoppedByUser?: boolean;
  canStop?: boolean;
  canBackground?: boolean;
  canFollowUp?: boolean;
  agentPath?: string;
  /** Stable delegated task title, separate from the agent's nickname and role. */
  taskTitle?: string;
  agentType: string;
  status: 'started' | 'stopped';
  transcriptPath?: string;
  stopHookActive?: boolean;
  lastAssistantMessage?: string;
  timestamp: string;
  displayName?: string;
  parentAgentId?: string;
  parentToolUseId?: string;
  prompt?: string;
  model?: string;
  reasoningEffort?: string;
  startedAt?: string;
  completedAt?: string;
  /** Latest reported occupancy of this agent's own context window. */
  contextUsage?: ClaudeContextUsage | null;
  contextUsageUpdatedAt?: string;
  executionStatus?:
    | 'pending'
    | 'running'
    | 'waiting'
    | 'paused'
    | 'completed'
    | 'interrupted'
    | 'error'
    | 'closed'
    | 'unavailable';
}

/**
 * A single unit of work that is still executing in the background — i.e. it
 * outlives the turn that launched it (a `run_in_background` Agent/Task, or a
 * subagent that has started but not yet reported a stop).
 *
 * This is the single source of truth the runtime uses to decide whether a
 * session is "busy in the background". It is deliberately a flat, swept list
 * rather than something derived from the `subagents` / `tasks` history arrays:
 * those are capped ring buffers kept for display, and a dropped or missed
 * lifecycle hook there used to pin a session as permanently busy.
 */
export interface ClaudeBackgroundWorkItem {
  /** Stable key: `subagent:<agentId>` or `task:<taskId>`. */
  id: string;
  kind: 'subagent' | 'task';
  /** Human label — agent type, or the task description/subject. */
  label: string;
  /** Secondary line: last tool used, latest summary, etc. */
  detail?: string;
  startedAt: string;
  updatedAt: string;
}

export interface ClaudeSubagentHistoryPayload {
  subagent: ClaudeSubagentState;
  history: ClaudeTranscriptItem[];
  transcriptAvailable: boolean;
  transcriptState?: 'starting' | 'available' | 'unavailable' | 'error';
  hasEarlier?: boolean;
  nativeWindow?: true;
  currentNativePage?: string;
  nextNativePage?: string;
  retention?: 'partial';
  transcriptError?: string;
}

export interface ClaudeToolProgress {
  toolUseId: string;
  toolName: string;
  parentToolUseId: string | null;
  elapsedTimeSeconds: number;
  taskId?: string;
  timestamp: string;
}

export interface ClaudeToolUseSummary {
  summary: string;
  precedingToolUseIds: string[];
  timestamp: string;
}

export interface ClaudeMemoryRecall {
  mode: 'select' | 'synthesize';
  memories: {
    path: string;
    scope: 'personal' | 'team' | 'organization';
    content?: string;
  }[];
  timestamp: string;
}

export interface ClaudeFilesPersisted {
  files: {
    filename: string;
    fileId: string;
  }[];
  failed: {
    filename: string;
    error: string;
  }[];
  processedAt: string;
  timestamp: string;
}

export interface ClaudeElicitationCompletion {
  serverName: string;
  elicitationId: string;
  timestamp: string;
}

export interface ClaudePromptSuggestion {
  suggestion: string;
  timestamp: string;
}

export interface ClaudeCompactBoundary {
  trigger: 'manual' | 'auto';
  preTokens: number;
  postTokens?: number;
  durationMs?: number;
  preservedSegment?: {
    headUuid: string;
    anchorUuid: string;
    tailUuid: string;
  };
  timestamp: string;
}

export interface ClaudeMirrorError {
  error: string;
  key: {
    projectKey: string;
    sessionId: string;
    subpath?: string;
  };
  timestamp: string;
}

export type ClaudeImageMediaType =
  | 'image/png'
  | 'image/jpeg'
  | 'image/gif'
  | 'image/webp';

export interface ClaudeImageInput {
  mediaType: ClaudeImageMediaType;
  data: string;
}

export interface ClaudePendingPrompt {
  id: string;
  prompt: string;
  agentMessage?: true;
  queuedAt: string;
  human?: boolean;
  images?: ClaudeImageInput[];
}

export interface ClaudeRuntimePromptTiming {
  runId: string;
  startedAt: string;
  queryCreatedToFirstSdkMs: number | null;
  firstSdkToFirstVisibleMs: number | null;
  submitToFirstVisibleMs: number | null;
  preVisibleSummary: 'system_only' | 'tooling' | 'auth_or_mcp' | 'opaque';
  systemSubtypes: string[];
}

export interface ClaudeRuntimeStatePayload {
  dispatchingPrompts?: readonly import('../agent-runtime/queued-prompt-dispatches.js').QueuedPromptDispatch[];
  sessionId: number;
  claudeSessionId: string | null;
  runPhase: ClaudeRunPhase;
  sessionState: ClaudeSessionExecutionState;
  canInterrupt: boolean;
  /**
   * Work still executing in the background (see ClaudeBackgroundWorkItem).
   * Optional: providers without a background-work concept simply omit it.
   */
  backgroundWork?: ClaudeBackgroundWorkItem[];
  /**
   * True while the current run was started autonomously by background work
   * reporting back, rather than by a user prompt. The turn is otherwise a
   * completely ordinary run: it streams, it can be interrupted, it ends in a
   * result.
   */
  backgroundRunActive?: boolean;
  nativeSteering?: boolean;
  pendingPermissionRequest: ClaudePermissionRequest | null;
  pendingUserInputRequest: ClaudeUserInputRequest | null;
  pendingPrompts: ClaudePendingPrompt[];
  queuePaused: boolean;
  liveItems: ClaudeTranscriptItem[];
  lastError: string | null;
  selectedModel: string | null;
  reasoningEffort: ClaudeReasoningEffort | null;
  fastMode: boolean;
  permissionMode: ClaudePermissionMode | null;
  planMode: boolean;
  availableModels: ClaudeModelOption[];
  contextUsage: ClaudeContextUsage | null;
  sessionMetadata: ClaudeRuntimeSessionMetadata | null;
  runtimeStatus: ClaudeRuntimeStatus | null;
  authStatus: ClaudeAuthStatus | null;
  rateLimit: ClaudeRateLimit | null;
  planUsage?:
    | import('../agent-runtime/agent-runtime.types.js').AgentPlanUsage
    | null;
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
  warmState: ClaudeRuntimeWarmState;
  lastWarmedAt: string | null;
  lastPromptTiming: ClaudeRuntimePromptTiming | null;
}

export interface ClaudeSessionSnapshotPayload extends ClaudeRuntimeStatePayload {
  history: ClaudeTranscriptItem[];
}

export type ClaudeRuntimeEvent =
  | { type: 'turn_usage'; payload: { sessionId:number; eventId:string; costUsd:number; tokens:number } }
  | { type: 'session_snapshot'; payload: ClaudeSessionSnapshotPayload }
  | { type: 'runtime_snapshot'; payload: ClaudeRuntimeStatePayload }
  | {
      type: 'history_snapshot';
      payload: { sessionId: number; history: ClaudeTranscriptItem[] };
    }
  | {
      type: 'runtime_warm_state';
      payload: {
        sessionId: number;
        warmState: ClaudeRuntimeWarmState;
        lastWarmedAt: string | null;
      };
    }
  | {
      type: 'session_created';
      payload: { sessionId: number; claudeSessionId: string };
    }
  | {
      type: 'run_state';
      payload: {
        sessionId: number;
        runPhase: ClaudeRunPhase;
        sessionState: ClaudeSessionExecutionState;
        canInterrupt: boolean;
        backgroundWork?: ClaudeBackgroundWorkItem[];
        backgroundRunActive?: boolean;
        nativeSteering?: boolean;
        lastError: string | null;
        selectedModel: string | null;
        reasoningEffort: ClaudeReasoningEffort | null;
        fastMode: boolean;
        permissionMode: ClaudePermissionMode | null;
        planMode: boolean;
        availableModels: ClaudeModelOption[];
        contextUsage: ClaudeContextUsage | null;
        planUsage?:
          | import('../agent-runtime/agent-runtime.types.js').AgentPlanUsage
          | null;
        pendingPermissionRequest: ClaudePermissionRequest | null;
        pendingUserInputRequest: ClaudeUserInputRequest | null;
        pendingPrompts: ClaudePendingPrompt[];
        dispatchingPrompts?: ClaudeRuntimeStatePayload['dispatchingPrompts'];
        queuePaused: boolean;
      };
    }
  | {
      type: 'session_metadata';
      payload: { sessionId: number; metadata: ClaudeRuntimeSessionMetadata };
    }
  | {
      type: 'runtime_status';
      payload: { sessionId: number; status: ClaudeRuntimeStatus };
    }
  | {
      type: 'auth_status';
      payload: { sessionId: number; status: ClaudeAuthStatus };
    }
  | {
      type: 'rate_limit';
      payload: { sessionId: number; rateLimit: ClaudeRateLimit };
    }
  | {
      type: 'plan_usage';
      payload: {
        sessionId: number;
        planUsage:
          | import('../agent-runtime/agent-runtime.types.js').AgentPlanUsage
          | null;
      };
    }
  | {
      type: 'notification';
      payload: { sessionId: number; notification: ClaudeNotification };
    }
  | { type: 'api_retry'; payload: { sessionId: number; retry: ClaudeApiRetry } }
  | {
      type: 'plugin_install';
      payload: { sessionId: number; progress: ClaudePluginInstallProgress };
    }
  | {
      type: 'hook_event';
      payload: { sessionId: number; hookEvent: ClaudeHookEvent };
    }
  | {
      type: 'hook_started';
      payload: { sessionId: number; hook: ClaudeHookExecution };
    }
  | {
      type: 'hook_progress';
      payload: { sessionId: number; hook: ClaudeHookExecution };
    }
  | {
      type: 'hook_complete';
      payload: { sessionId: number; hook: ClaudeHookExecution };
    }
  | {
      type: 'task_started';
      payload: { sessionId: number; task: ClaudeTaskState };
    }
  | {
      type: 'task_updated';
      payload: { sessionId: number; task: ClaudeTaskState };
    }
  | {
      type: 'task_progress';
      payload: { sessionId: number; task: ClaudeTaskState };
    }
  | {
      type: 'task_notification';
      payload: { sessionId: number; task: ClaudeTaskState };
    }
  | {
      type: 'task_lifecycle';
      payload: { sessionId: number; taskLifecycle: ClaudeTaskLifecycle };
    }
  | {
      type: 'subagent_lifecycle';
      payload: { sessionId: number; subagent: ClaudeSubagentState };
    }
  | {
      type: 'background_work';
      payload: {
        sessionId: number;
        backgroundWork: ClaudeBackgroundWorkItem[];
      };
    }
  | {
      type: 'tool_progress';
      payload: { sessionId: number; progress: ClaudeToolProgress };
    }
  | {
      type: 'tool_summary';
      payload: { sessionId: number; summary: ClaudeToolUseSummary };
    }
  | {
      type: 'memory_recall';
      payload: { sessionId: number; recall: ClaudeMemoryRecall };
    }
  | {
      type: 'files_persisted';
      payload: { sessionId: number; files: ClaudeFilesPersisted };
    }
  | {
      type: 'elicitation_complete';
      payload: { sessionId: number; completion: ClaudeElicitationCompletion };
    }
  | {
      type: 'prompt_suggestion';
      payload: { sessionId: number; suggestion: ClaudePromptSuggestion };
    }
  | {
      type: 'compact_boundary';
      payload: { sessionId: number; boundary: ClaudeCompactBoundary };
    }
  | {
      type: 'mirror_error';
      payload: { sessionId: number; error: ClaudeMirrorError };
    }
  | {
      type: 'message_start';
      payload: { sessionId: number; item: ClaudeTranscriptItem; historyChanged?: true };
    }
  | {
      type: 'message_delta';
      payload: { sessionId: number; itemId: string; delta: string };
    }
  | { type: 'message_complete'; payload: { sessionId: number; itemId: string } }
  | {
      type: 'thinking_start';
      payload: { sessionId: number; item: ClaudeTranscriptItem };
    }
  | {
      type: 'thinking_delta';
      payload: { sessionId: number; itemId: string; delta: string };
    }
  | {
      type: 'thinking_complete';
      payload: { sessionId: number; itemId: string };
    }
  | {
      type: 'tool_use';
      payload: { sessionId: number; item: ClaudeTranscriptItem; historyChanged?: true };
    }
  | {
      type: 'tool_result';
      payload: { sessionId: number; item: ClaudeTranscriptItem };
    }
  | {
      type: 'permission_request';
      payload: { sessionId: number; request: ClaudePermissionRequest };
    }
  | {
      type: 'permission_resolved';
      payload: {
        sessionId: number;
        requestId: string;
        toolUseId: string;
        decision: 'approved' | 'approved_always' | 'denied';
        interaction: ClaudeToolInteractionSummary;
      };
    }
  | {
      type: 'user_input_request';
      payload: { sessionId: number; request: ClaudeUserInputRequest };
    }
  | { type: 'error'; payload: { sessionId: number; message: string } }
  | { type: 'conversation_rewound'; payload: { sessionId: number } }
  | { type: 'complete'; payload: { sessionId: number } };

export type ClaudeRuntimeClientAction =
  | { type: 'hydrate' }
  | {
      type: 'submit_prompt';
      prompt: string;
      titlePrompt?: string;
      queue?: boolean;
      images?: ClaudeImageInput[];
    }
  | { type: 'interrupt' }
  | {
      type: 'approve_permission';
      requestId: string;
      remember?: boolean;
      content?: Record<string, unknown>;
    }
  | { type: 'deny_permission'; requestId: string; message?: string }
  | {
      type: 'answer_user_input';
      requestId: string;
      action?: 'accept' | 'decline' | 'cancel';
      content?: Record<string, unknown>;
    }
  | { type: 'cancel_pending_prompt'; id: string }
  | { type: 'steer_pending_prompt'; id: string }
  | { type: 'resume_pending_prompts' }
  | { type: 'clear_pending_prompts' }
  | { type: 'open_terminal_fallback' };
