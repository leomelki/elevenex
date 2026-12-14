import { Injectable, OnModuleInit } from '@nestjs/common';
import { EventEmitter } from 'events';
import { CodexMcpService } from './codex-mcp.service.js';
import { CodexRuntimeService } from './codex-runtime.service.js';
import { CodexAuthService } from './codex-auth.service.js';
import type {
  CodexAuthStatus,
  CodexLoginMode,
  CodexLoginStartResult,
} from './codex-runtime.types.js';
import type {
  AgentPermissionMode,
  AgentHistoryOptions,
  AgentImageInput,
  AgentPromptOptions,
  AgentForkConversationRequest,
  AgentRuntimeEvent,
  AgentRuntimeProvider,
  AgentRuntimeProviderInfo,
} from '../agent-runtime/agent-runtime.types.js';

@Injectable()
export class CodexAgentRuntimeProvider
  extends EventEmitter
  implements AgentRuntimeProvider, OnModuleInit
{
  readonly info: AgentRuntimeProviderInfo = {
    id: 'codex',
    displayName: 'OpenAI Codex',
    permissionModes: [
      'default',
      'auto',
      'acceptEdits',
      'bypassPermissions',
      'plan',
    ],
    capabilities: {
      mcp: true,
      subagents: true,
      permissions: true,
      userInput: true,
      multimodalPrompts: true,
      terminalFallback: false,
      rewindConversation: true,
      nonInterruptingSteering: true,
    },
  };

  constructor(
    private readonly runtimeService: CodexRuntimeService,
    private readonly mcpService: CodexMcpService,
    private readonly authService: CodexAuthService,
  ) {
    super();
  }

  onModuleInit(): void {
    this.runtimeService.on('event', (event: AgentRuntimeEvent) => {
      this.emit('event', event);
    });
    this.authService.on('status', (status: CodexAuthStatus) => {
      this.emit('auth_status', status);
    });
  }

  getHistory(sessionId: number, options?: AgentHistoryOptions) {
    return this.runtimeService.getHistory(sessionId, options);
  }

  pendingTurnRelease(sessionId: number) {
    return this.runtimeService.pendingTurnRelease(sessionId);
  }

  nativeAppLaunchPolicy(sessionId: number) {
    return this.runtimeService.nativeAppLaunchPolicy(sessionId);
  }

  getRuntimeState(sessionId: number) {
    return this.runtimeService.getRuntimeState(sessionId);
  }

  getSnapshot(sessionId: number) {
    return this.runtimeService.getSnapshot(sessionId);
  }

  stopSubagent(sessionId: number, agentId: string) {
    return this.runtimeService.stopSubagent(sessionId, agentId);
  }

  getSubagentHistory(sessionId: number, agentId: string) {
    return this.runtimeService.getSubagentHistory(sessionId, agentId);
  }

  getAutocompleteItems(sessionId: number) {
    void sessionId;
    return this.runtimeService.getAutocompleteItems();
  }

  getComposerCommands(sessionId: number, signal: AbortSignal) {
    return this.runtimeService.getComposerCommands(sessionId, signal);
  }

  onClientAttached(sessionId: number): void {
    void this.runtimeService.prewarmSession(sessionId);
  }

  getModelCatalog(refresh = false) {
    return this.runtimeService.getModelCatalog(refresh);
  }

  getAuthStatus() {
    return this.authService.getStatus();
  }

  startLogin(
    options: { mode: CodexLoginMode; apiKey?: string } = { mode: 'oauth' },
  ): Promise<CodexLoginStartResult> {
    return this.authService.startLogin(options);
  }

  cancelLogin(): Promise<CodexAuthStatus> {
    return this.authService.cancelLogin();
  }

  getMcpSnapshot(sessionId: number) {
    return this.mcpService.getSnapshot(sessionId);
  }

  reloadMcpConfiguration(sessionId: number): Promise<void> {
    void sessionId;
    return this.mcpService.reloadConfiguration();
  }

  recheckMcpServer(sessionId: number, serverName: string, scope?: string) {
    return this.mcpService.recheckServer(sessionId, serverName, scope === 'user');
  }

  startMcpAuth(sessionId: number, serverName: string, scope?: string) {
    return this.mcpService.startAuth(sessionId, serverName, scope === 'user');
  }

  setAgentAutonomy(
    sessionId: number,
    mode: import('../sessions/sessions.service.js').AgentAutonomyMode,
  ) {
    return this.runtimeService.setAgentAutonomy(sessionId, mode);
  }

  setSelectedModel(sessionId: number, model: string | null) {
    return this.runtimeService.setSelectedModel(sessionId, model);
  }

  setPermissionMode(sessionId: number, mode: AgentPermissionMode | null) {
    return this.runtimeService.setPermissionMode(sessionId, mode);
  }

  setPlanMode(sessionId: number, enabled: boolean) {
    return this.runtimeService.setPlanMode(sessionId, enabled);
  }

  setReasoningEffort(sessionId: number, effort: string | null) {
    return this.runtimeService.setReasoningEffort(sessionId, effort);
  }

  setFastMode(sessionId: number, enabled: boolean) {
    return this.runtimeService.setFastMode(sessionId, enabled);
  }

  forkConversation(request: AgentForkConversationRequest) {
    return this.runtimeService.forkConversation(request);
  }

  rewindConversation(sessionId: number, messageId: string) {
    return this.runtimeService.rewindConversation(sessionId, messageId);
  }

  submitPrompt(
    sessionId: number,
    prompt: string,
    titlePrompt?: string,
    images?: AgentImageInput[],
    options?: AgentPromptOptions,
  ) {
    return this.runtimeService.submitPrompt(
      sessionId,
      prompt,
      titlePrompt,
      images,
      options,
    );
  }

  interrupt(sessionId: number) {
    return this.runtimeService.interrupt(sessionId);
  }

  cancelPendingPrompt(sessionId: number, id: string) {
    return this.runtimeService.cancelPendingPrompt(sessionId, id);
  }

  steerPendingPrompt(sessionId: number, id: string) {
    return this.runtimeService.steerPendingPrompt(sessionId, id);
  }

  resumePendingPrompts(sessionId: number) {
    return this.runtimeService.resumePendingPrompts(sessionId);
  }

  clearPendingPrompts(sessionId: number) {
    return this.runtimeService.clearPendingPrompts(sessionId);
  }

  approvePermission(
    sessionId: number,
    requestId: string,
    remember?: boolean,
    content?: Record<string, unknown>,
  ) {
    return this.runtimeService.approvePermission(
      sessionId,
      requestId,
      remember,
      content,
    );
  }

  denyPermission(sessionId: number, requestId: string, message?: string) {
    return this.runtimeService.denyPermission(sessionId, requestId, message);
  }

  answerUserInput(
    sessionId: number,
    requestId: string,
    action?: 'accept' | 'decline' | 'cancel',
    content?: Record<string, string | number | boolean | string[]>,
  ) {
    return this.runtimeService.answerUserInput(
      sessionId,
      requestId,
      action,
      content,
    );
  }

  cleanupSession(sessionId: number) {
    return this.runtimeService.cleanupSession(sessionId);
  }
  reactivateSession(sessionId: number) {
    this.runtimeService.reactivateSession(sessionId);
  }
}
