import type { AgentImageInput } from '../agent-runtime/agent-runtime.types.js';
import type { AgentPlanUsage } from '../agent-runtime/agent-runtime.types.js';
import type {
  ClaudeAuthStatus,
  ClaudeContextUsage,
  ClaudeMcpConfigStatus,
  ClaudeMcpConnectionStatus,
  ClaudeMcpDiagnosticMessage,
  ClaudeMcpScope,
  ClaudeMcpServerEntry,
  ClaudeMcpSnapshot,
  ClaudeMcpTransport,
  ClaudeModelOption,
  ClaudePermissionMode,
  ClaudePermissionRequest,
  ClaudeRuntimeEvent,
  ClaudeRuntimeSessionMetadata,
  ClaudeRuntimeStatePayload,
  ClaudeSessionSnapshotPayload,
  ClaudeTranscriptItem,
  ClaudeUserInputRequest,
} from '../claude-runtime/claude-runtime.types.js';

export type CodexRunPhase = 'idle' | 'running' | 'waiting' | 'error';
export type CodexPermissionMode =
  | 'default'
  | 'auto'
  | 'plan'
  | 'acceptEdits'
  | 'bypassPermissions'
  | string;

export interface CodexRuntimeSessionMetadata extends Omit<
  ClaudeRuntimeSessionMetadata,
  'claudeCodeVersion' | 'outputStyle' | 'apiKeySource' | 'agents' | 'plugins'
> {
  codexVersion: string;
  authMethod: string;
  agents: [];
  plugins: [];
}

export interface CodexRuntimeStatePayload extends Omit<
  ClaudeRuntimeStatePayload,
  'sessionMetadata' | 'permissionMode' | 'authStatus'
> {
  sessionMetadata: CodexRuntimeSessionMetadata | null;
  permissionMode: CodexPermissionMode | null;
  authStatus: CodexAuthStatus | ClaudeAuthStatus | null;
}

export interface CodexSessionSnapshotPayload extends CodexRuntimeStatePayload {
  history: ClaudeTranscriptItem[];
}

export interface CodexAuthStatus extends ClaudeAuthStatus {
  [key: string]: unknown;
  installed: boolean;
  version: string | null;
  authenticated: boolean;
  authMethod: 'oauth' | 'api_key' | 'none' | 'unknown';
  email?: string;
  authPath: string;
  loginMode: 'oauth' | 'api_key' | null;
  loginUrl: string | null;
  loginUserCode: string | null;
  loginError: string | null;
}

export type CodexLoginMode = 'oauth' | 'api_key';

export interface CodexLoginStartResult {
  mode: CodexLoginMode;
  authUrl: string | null;
  userCode: string | null;
  message: string;
}

export interface CodexActiveRunState {
  unrestrictedExecution?: boolean;
  orchestratorHost?: boolean;
  threadId: string | null;
  /** The active app-server turnId; needed for `turn/interrupt` and `turn/steer`. */
  turnId: string | null;
  /** Resolves once the app-server has returned enough ids to address the turn. */
  turnReadyPromise: Promise<void>;
  resolveTurnReady: () => void;
  abortController: AbortController;
  interruptRequested: boolean;
  completionPromise: Promise<void>;
  resolveCompletion: () => void;
  startedAtMs: number;
  permissionRequests: Map<
    string,
    {
      request: ClaudePermissionRequest;
      resolve: (response: unknown) => void;
    }
  >;
  userInputRequests: Map<
    string,
    {
      request: ClaudeUserInputRequest;
      resolve: (response: unknown) => void;
    }
  >;
}

export interface CodexRuntimeState {
  notices: import('../agent-runtime/transcript-notice.js').TranscriptNoticeTail;
  persistedSelectionLoaded?: boolean;
  latestApiRetry?: import('../claude-runtime/claude-runtime.types.js').ClaudeApiRetry | null;
  activityNotifications?: import('../claude-runtime/claude-runtime.types.js').ClaudeNotification[];
  codexSessionId: string | null;
  // Cached so follow-up prompts don't re-read the session row from SQLite on
  // the critical path. Populated on the first prompt of the session.
  cachedWorktreePath: string | null;
  runPhase: CodexRunPhase;
  sessionState: 'idle' | 'running' | 'requires_action' | null;
  canInterrupt: boolean;
  pendingPrompts: {
    id: string;
    prompt: string;
    agentMessage?: true;
    queuedAt: string;
    images?: AgentImageInput[];
  }[];
  queuePaused: boolean;
  liveItems: ClaudeTranscriptItem[];
  pendingPermissionRequest: ClaudePermissionRequest | null;
  pendingUserInputRequest: ClaudeUserInputRequest | null;
  /** Native async questions outlive the turn that emitted them. */
  asyncUserInputRequests: Map<string, ClaudeUserInputRequest>;
  /** Submitted question answers remain tool receipts, not ordinary user turns. */
  asyncAnswerPrompts: Set<string>;
  lastError: string | null;
  selectedModel: string | null;
  /** Distinguish a user pin from an automatically discovered default. */
  modelExplicitlySelected?: boolean;
  reasoningEffort: string | null;
  fastMode: boolean;
  /** Apply a preset only after discovery confirms its model supports Fast. */
  pendingFastModeDefault?: boolean;
  selectedPermissionMode: CodexPermissionMode | null;
  planMode: boolean;
  availableModels: ClaudeModelOption[];
  contextUsage: ClaudeContextUsage | null;
  sessionMetadata: CodexRuntimeSessionMetadata | null;
  authStatus: CodexAuthStatus | null;
  planUsage: AgentPlanUsage | null;
}

export interface CodexHistorySessionSummary {
  id: string;
  cwd: string | null;
  model: string | null;
  summary: string | null;
  messageCount: number;
  lastTimestamp: string | null;
  path: string;
}

export type CodexRuntimeEvent = ClaudeRuntimeEvent;

export type CodexMcpScope = Extract<ClaudeMcpScope, 'user' | 'project'>;
export type CodexMcpTransport = Extract<ClaudeMcpTransport, 'stdio' | 'http'>;
export type CodexMcpConfigStatus = ClaudeMcpConfigStatus;
export type CodexMcpConnectionStatus = ClaudeMcpConnectionStatus;
export type CodexMcpDiagnosticMessage = ClaudeMcpDiagnosticMessage;
export type CodexMcpServerEntry = ClaudeMcpServerEntry;
export type CodexMcpSnapshot = ClaudeMcpSnapshot;
