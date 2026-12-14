import { Injectable, OnModuleInit } from '@nestjs/common';
import { EventEmitter } from 'events';
import { ClaudeMcpService } from '../claude-runtime/claude-mcp.service.js';
import { ClaudeRuntimeService } from '../claude-runtime/claude-runtime.service.js';
import type {
  AgentImageInput,
  AgentHistoryOptions,
  AgentPromptOptions,
  AgentForkConversationRequest,
  AgentPermissionMode,
  AgentRuntimeEvent,
  AgentRuntimeProvider,
  AgentRuntimeProviderInfo,
} from './agent-runtime.types.js';

@Injectable()
export class ClaudeAgentRuntimeProvider
  extends EventEmitter
  implements AgentRuntimeProvider, OnModuleInit
{
  readonly info: AgentRuntimeProviderInfo = {
    id: 'claude',
    displayName: 'Claude Code',
    permissionModes: [
      'default',
      'auto',
      'acceptEdits',
      'bypassPermissions',
      'dontAsk',
      'plan',
    ],
    capabilities: {
      mcp: true,
      subagents: true,
      permissions: true,
      userInput: true,
      multimodalPrompts: true,
      terminalFallback: true,
      rewindConversation: true,
      nonInterruptingSteering: true,
    },
  };

  constructor(
    private readonly runtimeService: ClaudeRuntimeService,
    private readonly mcpService: ClaudeMcpService,
  ) {
    super();
  }

  onModuleInit(): void {
    this.runtimeService.on('event', (event: AgentRuntimeEvent) => {
      this.emit('event', event);
    });
  }

  onClientAttached(sessionId: number): void {
    void this.runtimeService.prewarmSession(sessionId);
  }

  getHistory(sessionId: number, options?: AgentHistoryOptions) {
    return this.runtimeService.getHistory(sessionId, options);
  }

  nativeAppLaunchPolicy(sessionId: number) {
    return this.runtimeService.nativeAppLaunchPolicy(sessionId);
  }

  getRuntimeState(sessionId: number) {
    return this.runtimeService.getRuntimeState(sessionId);
  }

  getModelCatalog(refresh = false) {
    return this.runtimeService.getModelCatalog(refresh);
  }

  getAuthStatus() {
    return this.runtimeService.getCliStatus();
  }

  getSubagentHistory(
    sessionId: number,
    agentId: string,
    options?: { before?: string; through?: string; paged?: true; page?: string },
  ) {
    return this.runtimeService.getSubagentHistory(sessionId, agentId, options);
  }

  stopBackgroundTask(sessionId: number, taskId: string) {
    return this.runtimeService.stopBackgroundTask(sessionId, taskId);
  }

  stopSubagent(sessionId: number, agentId: string) {
    return this.runtimeService.stopSubagent(sessionId, agentId);
  }

  backgroundSubagent(sessionId: number, agentId: string) {
    return this.runtimeService.backgroundSubagent(sessionId, agentId);
  }

  getSnapshot(sessionId: number) {
    return this.runtimeService.getSnapshot(sessionId);
  }

  getAutocompleteItems(sessionId: number) {
    return this.runtimeService.getAutocompleteItems(sessionId);
  }

  getComposerCommands(sessionId: number, signal: AbortSignal) {
    return this.runtimeService.getComposerCommands(sessionId, signal);
  }

  async reloadMcpConfiguration(sessionId: number): Promise<void> {
    await this.runtimeService.reloadMcpConfiguration(sessionId);
  }

  getMcpSnapshot(sessionId: number, forceRefresh = false) {
    return this.mcpService.getSnapshot(sessionId, forceRefresh);
  }

  recheckMcpServer(sessionId: number, serverName: string) {
    return this.mcpService.recheckServer(sessionId, serverName);
  }

  startMcpAuth(sessionId: number, serverName: string) {
    return this.mcpService.startAuth(sessionId, serverName);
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

  openTerminalFallback(sessionId: number) {
    return this.runtimeService.openTerminalFallback(sessionId);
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

  approvePermission(
    sessionId: number,
    requestId: string,
    remember = false,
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
    action: 'accept' | 'decline' | 'cancel' = 'accept',
    content?: Record<string, string | number | boolean | string[]>,
    options?: { requirePending: true },
  ) {
    return this.runtimeService.answerUserInput(
      sessionId,
      requestId,
      action,
      content,
      options,
    );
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

  cleanupSession(sessionId: number) {
    return this.runtimeService.cleanupSession(sessionId);
  }
  reactivateSession(sessionId: number) {
    this.runtimeService.reactivateSession(sessionId);
  }
}
