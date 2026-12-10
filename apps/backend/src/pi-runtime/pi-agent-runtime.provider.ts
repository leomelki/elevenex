import { Injectable, OnModuleInit } from '@nestjs/common';
import { EventEmitter } from 'events';
import type {
  AgentAuthStatus,
  AgentForkConversationRequest,
  AgentImageInput,
  AgentPromptOptions,
  AgentLoginMode,
  AgentLoginStartResult,
  AgentRuntimeEvent,
  AgentRuntimeProvider,
  AgentRuntimeProviderInfo,
} from '../agent-runtime/agent-runtime.types.js';
import { PiAuthService } from './pi-auth.service.js';
import { PiRuntimeService } from './pi-runtime.service.js';

@Injectable()
export class PiAgentRuntimeProvider
  extends EventEmitter
  implements AgentRuntimeProvider, OnModuleInit
{
  readonly info: AgentRuntimeProviderInfo = {
    id: 'pi',
    displayName: 'Pi',
    capabilities: {
      mcp: true,
      subagents: false,
      permissions: false,
      userInput: true,
      multimodalPrompts: true,
      terminalFallback: false,
      rewindConversation: true,
    },
  };

  constructor(
    private readonly runtimeService: PiRuntimeService,
    private readonly authService: PiAuthService,
  ) {
    super();
  }

  onModuleInit(): void {
    this.runtimeService.on('event', (event: AgentRuntimeEvent) => {
      this.emit('event', event);
    });
    this.authService.on('status', (status: AgentAuthStatus) => {
      this.emit('auth_status', status);
    });
  }

  getMcpSnapshot(sessionId: number) { return this.runtimeService.getMcpSnapshot(sessionId); }

  reloadMcpConfiguration(sessionId: number) { return this.runtimeService.reloadMcpConfiguration(sessionId); }

  getHistory(sessionId: number, options?: { changeDetails?: 'summary' }) {
    return this.runtimeService.getHistory(sessionId, options);
  }

  getRuntimeState(sessionId: number) {
    return this.runtimeService.getRuntimeState(sessionId);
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

  getModelCatalog(refresh = false) {
    return this.runtimeService.getModelCatalog(refresh);
  }

  getAuthStatus() {
    return this.authService.getStatus();
  }

  startLogin(options: {
    mode: AgentLoginMode;
    apiKey?: string;
    oauthProvider?: string;
    apiKeyProvider?: string;
  }): Promise<AgentLoginStartResult> {
    return this.authService.startLogin(options);
  }

  cancelLogin(): Promise<AgentAuthStatus> {
    return this.authService.cancelLogin();
  }

  continueLogin(options: { code: string }): Promise<AgentAuthStatus> {
    return this.authService.continueLogin(options);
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

  onClientAttached(sessionId: number) {
    this.runtimeService.onClientAttached(sessionId);
  }

  onClientDetached(sessionId: number) {
    this.runtimeService.onClientDetached(sessionId);
  }
}
