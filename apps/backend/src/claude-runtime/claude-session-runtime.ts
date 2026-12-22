import {
  query,
  type ModelInfo,
  type McpServerStatus,
  type Options,
  type PermissionMode,
  type Query,
  type SDKControlGetContextUsageResponse,
  type SDKControlGetUsageResponse,
  type SDKMessage,
  type SDKSessionStateChangedMessage,
  type SDKUserMessage,
  type Settings,
} from '@anthropic-ai/claude-agent-sdk';
import type { ClaudeRuntimeWarmState } from './claude-runtime.types.js';
import { claudeVersionAtLeast } from './claude-subagents.js';

interface ActiveTurn {
  unrestrictedExecution: boolean;
  messageIds: Set<string>;
  resolve: () => void;
  reject: (error: unknown) => void;
  settled: boolean;
  delivery?: { id: string; beforeDispatch: () => void; accepted?: () => void; dispatched: boolean };
}

/** Newer CLIs report ownership of each input; this SDK version omits the type. */
function acceptedCommand(message: SDKMessage): string | undefined {
  const event = message as unknown as { type: string; command_uuid?: unknown; state?: unknown };
  return event.type === 'command_lifecycle' && typeof event.command_uuid === 'string' &&
    (event.state === 'queued' || event.state === 'started' || event.state === 'completed')
    ? event.command_uuid : undefined;
}

export interface ClaudeSessionRuntimeDeps {
  sessionId: number;
  options: Options;
  onMessage(message: SDKMessage): Promise<void> | void;
  onFatal(error: unknown): void;
  onClosed(): void;
  onWarmStateChange?(state: ClaudeRuntimeWarmState): void;
  prewarmIdleShutdownMs: number;
  postTurnIdleShutdownMs: number;
  // Consulted right before an idle timeout would close the underlying process.
  // Backgrounded work (e.g. a `run_in_background` shell, or a subagent/Task
  // still executing) keeps running inside that same process after the turn
  // that launched it has already resolved — closing on schedule would kill it
  // mid-flight with no chance to record completion, which is what produces
  // "no completion record" orphaned-task warnings on the next resume.
  isBackgroundWorkActive?(): boolean;
}

export class ClaudeSessionRuntime {
  private queryInstance: Query | null = null;
  private outputPump: Promise<void> | null = null;
  private startPromise: Promise<void> | null = null;
  private readonly inputQueue: SDKUserMessage[] = [];
  private inputWake: (() => void) | null = null;
  private turnChain: Promise<void> = Promise.resolve();
  private activeTurn: ActiveTurn | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private closedNotified = false;
  private warmStateValue: ClaudeRuntimeWarmState = 'cold';
  private startedAtMsValue: number | null = null;
  private lastUsedAtMsValue: number | null = null;
  private lastWarmedAtMsValue: number | null = null;
  private hasSubmittedTurnValue = false;
  // Turn state as reported by the CLI itself through `session_state_changed`
  // (requested with CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS). Unlike activeTurn,
  // it also covers turns the CLI starts on its own, such as the one that
  // reports a finished background task. Null until the CLI first reports one;
  // older CLIs never do, and then activeTurn alone decides idleness.
  private cliSessionState: SDKSessionStateChangedMessage['state'] | null = null;
  private cliVersion: string | undefined;
  private readonly independentInputs = new Set<string>();

  setCliVersion(version: string | undefined): void {
    this.cliVersion = version;
  }
  get canSteer(): boolean {
    return (
      Boolean(this.queryInstance) &&
      claudeVersionAtLeast(this.cliVersion, 1, 286)
    );
  }
  get canStopTask(): boolean {
    return (
      Boolean(this.queryInstance?.stopTask) &&
      claudeVersionAtLeast(this.cliVersion, 1, 131)
    );
  }
  get canBackgroundTasks(): boolean {
    return (
      Boolean(this.queryInstance?.backgroundTasks) &&
      claudeVersionAtLeast(this.cliVersion, 1, 286)
    );
  }
  get pendingInputCount(): number {
    return (
      (this.activeTurn?.messageIds.size ?? 0) + this.independentInputs.size
    );
  }
  ownsInput(id: string | undefined): boolean {
    return Boolean(
      id &&
      (this.activeTurn?.messageIds.has(id) || this.independentInputs.has(id)),
    );
  }

  /** Native priority input joins the running turn; it does not interrupt it. */
  steer(input: SDKUserMessage): void {
    if (!this.canSteer || this.closed)
      throw new Error('Live input is unavailable for this Claude session.');
    this.clearIdleTimer();
    if (input.uuid)
      (this.activeTurn?.messageIds ?? this.independentInputs).add(input.uuid);
    this.inputQueue.push({ ...input, priority: 'next' });
    this.wakeInput();
  }

  async stopTask(taskId: string): Promise<void> {
    if (!this.canStopTask || this.closed)
      throw new Error('Task stopping is unavailable for this Claude session.');
    await this.queryInstance!.stopTask(taskId);
  }

  async backgroundTasks(toolUseId: string): Promise<boolean> {
    if (!this.canBackgroundTasks || this.closed)
      throw new Error(
        'Task backgrounding is unavailable for this Claude session.',
      );
    return this.queryInstance!.backgroundTasks(toolUseId);
  }

  constructor(private readonly deps: ClaudeSessionRuntimeDeps) {}

  get warmState(): ClaudeRuntimeWarmState {
    return this.warmStateValue;
  }

  get startedAtMs(): number | null {
    return this.startedAtMsValue;
  }

  get lastUsedAtMs(): number | null {
    return (
      this.lastUsedAtMsValue ??
      this.lastWarmedAtMsValue ??
      this.startedAtMsValue
    );
  }

  get lastWarmedAtMs(): number | null {
    return this.lastWarmedAtMsValue;
  }

  get hasSubmittedTurn(): boolean {
    return this.hasSubmittedTurnValue;
  }

  /**
   * True when no turn is in progress: none submitted by us, and none the CLI
   * is running on its own. Idle shutdown and idle-runtime eviction rely on
   * this, so a CLI-started turn must never read as idle.
   */
  get isIdle(): boolean {
    return (
      this.activeTurn === null &&
      this.cliSessionState !== 'running' &&
      this.cliSessionState !== 'requires_action'
    );
  }

  get reasoningEffort(): Options['effort'] {
    return this.deps.options.effort;
  }

  get model(): Options['model'] {
    return this.deps.options.model;
  }

  async ensureStarted(reason: 'prewarm' | 'turn' = 'turn'): Promise<void> {
    if (this.closed) {
      throw new Error('Claude runtime is closed.');
    }

    this.clearIdleTimer();
    if (this.queryInstance) {
      await this.startPromise;
      return;
    }

    this.setWarmState(reason === 'prewarm' ? 'prewarming' : 'cold');
    this.cliSessionState = null;
    const runtimeQuery = query({
      prompt: this.createPromptIterable(),
      options: this.deps.options,
    });
    this.queryInstance = runtimeQuery;
    this.startedAtMsValue = Date.now();
    this.lastUsedAtMsValue = this.startedAtMsValue;
    this.outputPump = this.pumpMessages(runtimeQuery);
    const initialization =
      typeof runtimeQuery.initializationResult === 'function'
        ? runtimeQuery.initializationResult()
        : Promise.resolve();
    this.startPromise = initialization
      .then((result) => {
        if (this.closed || this.queryInstance !== runtimeQuery) {
          return;
        }
        this.lastWarmedAtMsValue = Date.now();
        if (result?.claude_code_version)
          this.cliVersion = result.claude_code_version;
        this.lastUsedAtMsValue = this.lastWarmedAtMsValue;
        this.setWarmState('warm');
        if (!this.hasSubmittedTurnValue) {
          this.scheduleIdleShutdown();
        }
      })
      .catch((error) => {
        this.handleFatal(error, runtimeQuery);
        throw error;
      });

    await this.startPromise;
  }

  submitTurn(input: SDKUserMessage, onAccepted?: () => void, beforeDispatch?: () => void): Promise<void> {
    const turn = this.turnChain
      .catch(() => undefined)
      .then(() => this.runTurn(input, onAccepted, beforeDispatch));
    this.turnChain = turn.catch(() => undefined);
    return turn;
  }

  async interrupt(): Promise<void> {
    const runtimeQuery = this.queryInstance;
    try {
      const receipt = await runtimeQuery?.interrupt?.();
      const remaining = receipt?.still_queued ?? [];
      if (remaining.length && this.activeTurn)
        this.activeTurn.messageIds = new Set(remaining);
      else this.resolveActiveTurn();
      for (const id of this.independentInputs)
        if (!remaining.includes(id)) this.independentInputs.delete(id);
    } finally {
      this.lastUsedAtMsValue = Date.now();
      if (!this.closed) {
        this.scheduleIdleShutdown();
      }
    }
  }

  async mcpServerStatus(): Promise<McpServerStatus[]> {
    const runtimeQuery = this.queryInstance;
    if (!runtimeQuery) return [];
    await this.startPromise;
    if (this.closed || this.queryInstance !== runtimeQuery) return [];
    return runtimeQuery.mcpServerStatus();
  }

  async reconnectMcpServer(serverName: string): Promise<void> {
    const runtimeQuery = this.queryInstance;
    if (!runtimeQuery) throw new Error('Claude runtime is not running.');
    await this.startPromise;
    if (this.closed || this.queryInstance !== runtimeQuery) throw new Error('Claude runtime closed while checking MCP.');
    await runtimeQuery.reconnectMcpServer(serverName);
  }

  async setModel(model?: string): Promise<void> {
    await this.queryInstance?.setModel?.(model);
    this.deps.options.model = model;
  }

  get canLaunchNativeApp(): boolean {
    return !this.closed && !!this.queryInstance && this.activeTurn?.unrestrictedExecution === true;
  }

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    if (this.activeTurn && mode !== 'bypassPermissions') this.activeTurn.unrestrictedExecution = false;
    await this.queryInstance?.setPermissionMode?.(mode);
    this.deps.options.permissionMode = mode;
  }

  async applyFlagSettings(
    settings: Parameters<Query['applyFlagSettings']>[0],
  ): Promise<void> {
    await this.queryInstance?.applyFlagSettings?.(settings);
  }

  async supportedModels(startIfNeeded = true): Promise<ModelInfo[]> {
    if (startIfNeeded) await this.ensureStarted('prewarm');
    else await this.startPromise;
    return this.queryInstance?.supportedModels?.() ?? [];
  }

  async supportedAgents() {
    await this.startPromise;
    return this.queryInstance?.supportedAgents?.() ?? [];
  }

  async supportedCommands() {
    await this.startPromise;
    return this.queryInstance?.supportedCommands?.();
  }

  async getContextUsage(
    startIfNeeded = true,
  ): Promise<SDKControlGetContextUsageResponse> {
    // Live telemetry must not resurrect an exited process during finalization.
    if (startIfNeeded) await this.ensureStarted('prewarm');
    else await this.startPromise;
    if (!this.queryInstance?.getContextUsage) {
      throw new Error('Claude runtime is not available.');
    }
    return this.queryInstance.getContextUsage({ detail: 'summary' });
  }

  async getUsage(): Promise<SDKControlGetUsageResponse | undefined> {
    const runtimeQuery = this.queryInstance;
    await this.startPromise;
    if (this.closed || !runtimeQuery || this.queryInstance !== runtimeQuery)
      return undefined;
    // Optional/experimental in the SDK and absent in older CLIs. Never start
    // a process for telemetry or scan the last week's transcripts for a meter.
    return runtimeQuery.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?.(
      { skipBehaviors: true },
    );
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }

    this.closed = true;
    this.independentInputs.clear();
    this.setWarmState('closing');
    this.clearIdleTimer();
    this.resolveActiveTurn();
    this.wakeInput();

    const runtimeQuery = this.queryInstance;
    runtimeQuery?.close();
    if (!runtimeQuery) {
      this.notifyClosed();
      return;
    }

    await this.outputPump?.catch(() => undefined);
  }

  private async runTurn(
    input: SDKUserMessage,
    onAccepted?: () => void,
    beforeDispatch?: () => void,
  ): Promise<void> {
    if (this.closed) {
      throw new Error('Claude runtime is closed.');
    }

    if (beforeDispatch && !input.uuid) throw new Error('Tracked Claude prompts require a message UUID.');
    this.clearIdleTimer();
    this.hasSubmittedTurnValue = true;
    this.lastUsedAtMsValue = Date.now();

    let turn!: ActiveTurn;
    const turnPromise = new Promise<void>((resolve, reject) => {
      this.activeTurn = turn = {
        unrestrictedExecution: this.deps.options.permissionMode === 'bypassPermissions',
        resolve,
        reject,
        settled: false,
        ...(beforeDispatch && input.uuid ? {
          delivery: { id: input.uuid, beforeDispatch, accepted: onAccepted, dispatched: false },
        } : {}),
        messageIds: new Set(input.uuid ? [input.uuid] : []),
      };
    });
    // Startup can reject the turn before it is awaited below.
    turnPromise.catch(() => undefined);

    try {
      // The SDK consumes input as soon as it is available, even when the CLI
      // fails to launch. Hand the prompt over only to an initialized process.
      await this.ensureStarted('turn');
      if (this.activeTurn === turn) {
        this.inputQueue.push(input);
        this.wakeInput();
      }
      if (!beforeDispatch) onAccepted?.();
      await turnPromise;
    } catch (error) {
      this.rejectActiveTurn(error);
      throw error;
    } finally {
      if (beforeDispatch) {
        // Initialization can fail before the SDK takes the input. Never let
        // a later warm turn pick up a message classified as unsent.
        const queued = this.inputQueue.indexOf(input);
        if (queued !== -1) this.inputQueue.splice(queued, 1);
      }
      this.lastUsedAtMsValue = Date.now();
      if (!this.closed) {
        this.scheduleIdleShutdown();
      }
    }
  }

  private async *createPromptIterable(): AsyncIterable<SDKUserMessage> {
    while (!this.closed) {
      const next = this.inputQueue.shift();
      if (next) {
        const delivery = this.activeTurn?.delivery;
        if (delivery && next.uuid === delivery.id) {
          delivery.beforeDispatch();
          delivery.dispatched = true;
        }
        yield next;
        continue;
      }

      await new Promise<void>((resolve) => {
        this.inputWake = resolve;
      });
    }
  }

  private async pumpMessages(runtimeQuery: Query): Promise<void> {
    try {
      for await (const message of runtimeQuery) {
        const delivery = this.activeTurn?.delivery;
        // The lifecycle receipt confirms the CLI queue owns this message. Its
        // replay follows the first model output, which can take minutes. CLIs
        // without lifecycle events still confirm through the replay or result.
        if (delivery?.dispatched && (
          acceptedCommand(message) === delivery.id ||
          (message.type === 'user' && message.uuid === delivery.id) ||
          (message.type === 'result' && (message.user_message_uuid === delivery.id || message.user_message_uuids?.includes(delivery.id)))
        )) {
          delete this.activeTurn?.delivery;
          delivery.accepted?.();
        }
        if (message.type === 'result')
          for (const id of message.user_message_uuids ??
            (message.user_message_uuid ? [message.user_message_uuid] : []))
            this.independentInputs.delete(id);
        if (message.type === 'result' && this.activeTurn?.messageIds.size) {
          const ids =
            message.user_message_uuids ??
            (message.user_message_uuid ? [message.user_message_uuid] : []);
          if (
            ids.length &&
            !ids.some((id) => this.activeTurn!.messageIds.has(id))
          )
            continue;
          if (ids.length)
            for (const id of ids) this.activeTurn.messageIds.delete(id);
          else this.activeTurn.messageIds.clear();
        }
        if (
          message.type === 'system' &&
          message.subtype === 'session_state_changed'
        ) {
          this.trackCliSessionState(message.state);
        }
        await this.deps.onMessage(message);
        if (message.type === 'result' && !this.activeTurn?.messageIds.size) {
          this.resolveActiveTurn();
        }
      }
    } catch (error) {
      if (!this.closed) {
        this.handleFatal(error, runtimeQuery);
      }
    } finally {
      if (this.activeTurn && !this.closed) {
        this.rejectActiveTurn(
          new Error('Claude runtime exited before completing the turn.'),
        );
      } else {
        this.resolveActiveTurn();
      }
      if (this.queryInstance === runtimeQuery) {
        this.queryInstance = null;
        this.startPromise = null;
        this.outputPump = null;
        this.cliSessionState = null;
      }
      if (!this.closed) {
        this.setWarmState('cold');
      }
      this.notifyClosed();
    }
  }

  private handleFatal(error: unknown, runtimeQuery: Query): void {
    if (this.queryInstance !== runtimeQuery) {
      return;
    }

    this.queryInstance = null;
    this.startPromise = null;
    this.outputPump = null;
    this.clearIdleTimer();
    this.rejectActiveTurn(error);
    this.setWarmState('cold');
    this.deps.onFatal(error);
  }

  private resolveActiveTurn(): void {
    const turn = this.activeTurn;
    if (!turn || turn.settled) {
      return;
    }

    turn.settled = true;
    this.activeTurn = null;
    turn.resolve();
  }

  private rejectActiveTurn(error: unknown): void {
    const turn = this.activeTurn;
    if (!turn || turn.settled) {
      return;
    }

    turn.settled = true;
    this.activeTurn = null;
    turn.reject(error);
  }

  /**
   * Starts the countdown for an idle runtime. Idleness is re-checked when the
   * timer fires, not only when it is armed: the CLI can start a turn on its
   * own in between, and closing then would kill that turn mid-flight.
   */
  private scheduleIdleShutdown(): void {
    this.clearIdleTimer();
    const timeoutMs = this.hasSubmittedTurnValue
      ? this.deps.postTurnIdleShutdownMs
      : this.deps.prewarmIdleShutdownMs;
    this.idleTimer = setTimeout(() => {
      if (!this.isIdle || this.deps.isBackgroundWorkActive?.()) {
        this.scheduleIdleShutdown();
        return;
      }
      void this.close();
    }, timeoutMs);
    this.idleTimer.unref?.();
  }

  private trackCliSessionState(
    state: SDKSessionStateChangedMessage['state'],
  ): void {
    this.cliSessionState = state;
    this.lastUsedAtMsValue = Date.now();
    // A turn the CLI ran by itself counts as use: restart the countdown from
    // its end, as a submitted turn does when it settles.
    if (state === 'idle' && !this.activeTurn && !this.closed) {
      this.scheduleIdleShutdown();
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private wakeInput(): void {
    const wake = this.inputWake;
    this.inputWake = null;
    wake?.();
  }

  private setWarmState(state: ClaudeRuntimeWarmState): void {
    if (this.warmStateValue === state) {
      return;
    }
    this.warmStateValue = state;
    this.deps.onWarmStateChange?.(state);
  }

  private notifyClosed(): void {
    if (this.closedNotified) {
      return;
    }
    this.closedNotified = true;
    this.deps.onClosed();
  }
}
