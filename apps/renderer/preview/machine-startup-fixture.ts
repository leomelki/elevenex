import type { ConnectAction, ConnectState, DesktopUpdate, DesktopUpdateAction, WaitingWriting, WaitingWritingSnapshot } from '@elevenex/shared';
import { Injectable } from '@angular/core';
import type { BackendClientState, BackendResult, BackendStatus, EnvironmentContext, EnvironmentSelection, EnvironmentSnapshot, MachineEditInput, MachineState, RemoteChallenge, RemoteHost, RemoteHostInput, WorkspaceFolder, WorkspacePage, WorkspaceProject, WorkspaceSession, WorkspaceSessionQuery, WorkspaceTask, WorkspaceTaskQuery } from '@elevenex/shared';

const key = (selection: EnvironmentSelection) => selection.kind === 'local' ? 'local' : selection.hostId;
const emptyEnvironment = (): EnvironmentSnapshot => ({ selection: { kind: 'local' }, context: { projectId: null, taskId: null, sessionId: null, draft: '', cursor: null }, connection: null, challenge: null, forwards: [] });

/** Deterministic platform fixture for the production composition, outside its entry graph. */
@Injectable()
export class MachineStartupFixture {
  // Captures exercise the real native bridge; standalone browser previews use
  // their browser's clipboard rather than pretending a copy succeeded.
  writeClipboardText = (text: string): Promise<void> => window.elevenex
    ? window.elevenex.writeClipboardText(text)
    : navigator.clipboard.writeText(text);
  readonly platform = 'darwin' as const;
  private state: MachineState = { revision: 0, hasOpenedMachine: false, settingsError: null, hosts: [], remoteMachines: [],
    localBackend: { phase: 'downloading', version: 'a'.repeat(40), receivedBytes: 42 * 1024 * 1024, totalBytes: 100 * 1024 * 1024 }, environment: emptyEnvironment(), launchSelection: null };
  private scope: BackendClientState = { revision: 0, scope: null };
  private readonly listeners = new Set<(state: MachineState) => void>();
  private readonly clients = new Set<(state: BackendClientState) => void>();
  private readonly contexts = new Map<string, EnvironmentContext>();
  readonly windows: (EnvironmentSelection | null)[] = [];
  private nextHost = 0;
  private nextChallenge = 0;
  private readonly removed = new Map<string, { host: RemoteHost; index: number }>();

  private update: DesktopUpdate = {
    revision: 0, build: 1834, channel: 'master', installer: 'mac', automatic: true,
    phase: 'available', nextBuild: 1862, checkedAt: Date.now(), received: 0, total: null, error: null,
  };
  private readonly updateListeners = new Set<(value: DesktopUpdate) => void>();
  desktopUpdate = async () => this.update;
  onDesktopUpdate = (listener: (value: DesktopUpdate) => void) => {
    this.updateListeners.add(listener);
    return () => this.updateListeners.delete(listener);
  };
  previewUpdate(value: Partial<DesktopUpdate>): void {
    this.update = { ...this.update, ...value, revision: this.update.revision + 1 };
    this.updateListeners.forEach(listener => listener(this.update));
  }
  setAutomaticUpdateChecks = async (automatic: boolean) => this.previewUpdate({ automatic });
  desktopUpdateAction = async (action: DesktopUpdateAction) => {
    if (action === 'check') this.previewUpdate({ phase: 'available', nextBuild: 1862, error: null });
    if (action === 'download') this.previewUpdate({ phase: 'downloading', received: 78000000, total: 130000000 });
    if (action === 'cancel') this.previewUpdate({ phase: 'available' });
  };

  machineState = async () => this.state;
  previewConnect(connect: ConnectState): void {
    const hosts = this.state.hosts.filter(host => !host.connect);
    if (connect.phase === 'online' || connect.phase === 'offline') {
      for (const device of connect.devices) if (!device.local && !device.pending && device.host) {
        hosts.push({ id: device.id, name: device.name, host: 'connect.invalid', connect: { online: device.online } });
      }
    }
    const selected = this.state.environment.selection;
    const revoked = selected.kind === 'remote' && !hosts.some(host => host.id === selected.hostId);
    this.publish({ connect, hosts, ...(revoked ? { environment: emptyEnvironment() } : {}) });
  }
  connectAction = async (action: ConnectAction) => {
    const current = this.state.connect;
    if (!current) throw new Error('Enable Connect preview first');
    switch (action.kind) {
      case 'set-sharing': {
        const self = current.devices.find(device => device.local && !device.pending);
        if (!self || action.id !== self.id || (action.enabled && current.phase !== 'online')) throw new Error('Invalid sharing request');
        this.previewConnect({
          ...current, sharing: action.enabled ? 'on' : 'off', error: undefined,
          devices: current.devices.map(device => device.local ? { ...device, host: action.enabled ? 'desktop' : null, online: action.enabled } : device),
        });
        break;
      }
      case 'enroll': this.previewConnect({ ...current, enrollment: { id: action.id, code: '91DE-8382-16CC-0843' } }); break;
      case 'cancel-enrollment': this.previewConnect({ ...current, enrollment: undefined }); break;
      case 'sign-in': this.previewConnect({ phase: 'signing-in', code: 'A48D-815E-734A-C12F', devices: [] }); break;
      case 'sign-out': this.previewConnect({ phase: 'signed-out', devices: [] }); break;
      case 'confirm': this.previewConnect({ ...current, confirmed: true }); break;
      case 'revoke': this.previewConnect({ ...current, devices: current.devices.filter(device => device.id !== action.id) }); break;
      case 'approve':
        if (current.enrollment?.code === action.code) {
          this.state = { ...this.state, hosts: this.state.hosts.map(host =>
            host.id === current.enrollment?.id ? { ...host, linkedDevice: action.id } : host) };
        }
        this.previewConnect({ ...current, enrollment: undefined, devices: current.devices.map(device => device.id === action.id
          ? { ...device, pending: false, host: current.enrollment?.code === action.code ? 'server' : null } : device) });
        break;
    }
    return this.state;
  };
  environmentStatus = async () => this.state.environment;
  saveEnvironmentContext = async (context: EnvironmentContext, expected: EnvironmentSelection) => {
    if (key(expected) !== key(this.state.environment.selection)) throw new Error('Stale environment');
    this.contexts.set(key(expected), structuredClone(context));
    this.state = { ...this.state, environment: { ...this.state.environment, context: structuredClone(context) } };
    return this.state.environment;
  };
  private readonly waitingSnapshots = new Map<string, WaitingWriting>();
  workspaceWaitingRead = async (expected: EnvironmentSelection): Promise<WaitingWritingSnapshot> => {
    const identity = key(expected);
    if (identity !== key(this.state.environment.selection)) throw new Error('Stale machine');
    return structuredClone({ identity, ...(this.waitingSnapshots.get(identity) ?? { chat: [], tasks: [] }) });
  };
  workspaceWaitingSave = async (expected: EnvironmentSelection, identity: string, input: WaitingWriting): Promise<void> => {
    if (identity !== key(expected) || identity !== key(this.state.environment.selection)) throw new Error('Stale machine');
    this.waitingSnapshots.set(identity, structuredClone(input));
  };
  backendClientState = async () => this.scope;
  backendInfo = async () => ({ ok: true as const, value: { backendSha: 'a'.repeat(40) } });
  workspaceWait = async (_scope: string, _input: import('@elevenex/shared').WorkspaceRevisionWait): Promise<BackendResult<import('@elevenex/shared').WorkspaceRevision>> => { void _scope; void _input; return this.workspaceRevision(); };
  workspaceCancelWait = async (_scope: string, _requestId: string): Promise<void> => { void _scope; void _requestId; };
  workspaceRevision = async (): Promise<BackendResult<{ readonly revision: number; readonly version: 1 }>> => ({ ok: true, value: { revision: 0, version: 1 } });
  workspaceProjects = async (): Promise<BackendResult<WorkspacePage<WorkspaceProject>>> => ({ ok: true, value: { items: [], nextCursor: null } });
  workspaceTasks = async (scope: string, query: WorkspaceTaskQuery): Promise<BackendResult<WorkspacePage<WorkspaceTask>>> => { void scope; void query; return { ok: true, value: { items: [], nextCursor: null } }; };
  workspaceSessions = async (scope: string, query: WorkspaceSessionQuery): Promise<BackendResult<WorkspacePage<WorkspaceSession>>> => { void scope; void query; return { ok: true, value: { items: [], nextCursor: null } }; };
  workspaceFolders = async (): Promise<BackendResult<readonly WorkspaceFolder[]>> => ({ ok: true, value: [] });
  workspaceProjectNameAvailability = async (scope: string, name: string): Promise<BackendResult<{ readonly available: boolean }>> => { void scope; void name; return { ok: true, value: { available: true } }; };
  onMachineStateChanged = (listener: (state: MachineState) => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  onBackendClientChanged = (listener: (state: BackendClientState) => void) => { this.clients.add(listener); return () => { this.clients.delete(listener); }; };
  sshHostSuggestions = async (query: string) => ['dev-box', 'gpu-runner'].filter(host => host.includes(query)).map(host => ({ host }));
  openMachineWindow = async (selection: EnvironmentSelection | null) => { this.windows.push(selection); };
  markMachineOpened = async () => { this.publish({ hasOpenedMachine: true }); return this.state; };
  saveRemoteHost = async (input: RemoteHostInput) => {
    const host = { ...input, id: `server-${++this.nextHost}` };
    this.publish({ hosts: [...this.state.hosts, host] }); return host;
  };
  editMachine = async (selection: EnvironmentSelection, input: MachineEditInput) => {
    if (selection.kind === 'local') this.publish({ localAppearance: { name: input.name, hue: input.hue } });
    else {
      const before = this.state.hosts.find(host => host.id === selection.hostId);
      if (!before || !input.host) throw new Error('Unknown machine');
      const next = { ...before, name: input.name, hue: input.hue, host: input.host, user: input.user, port: input.port, identityFile: input.identityFile === undefined ? before.identityFile : input.identityFile ?? undefined };
      this.publish({ hosts: this.state.hosts.map(host => host.id === next.id ? next : host) });
      if (next.host !== before.host || next.user !== before.user || next.port !== before.port || next.identityFile !== before.identityFile) await this.selectEnvironment(selection);
    }
    return this.state;
  };
  chooseRemoteSshFile = async () => '/fixture/id_ed25519';
  disconnectMachine = async (hostId: string) => {
    if (this.state.environment.selection.kind === 'remote' && this.state.environment.selection.hostId === hostId) await this.disconnectRemote();
    return this.state;
  };
  removeMachine = async (hostId: string, confirmWindows: boolean) => {
    const index = this.state.hosts.findIndex(host => host.id === hostId), host = this.state.hosts[index];
    if (!host) throw new Error('Unknown machine');
    const windows = this.state.remoteMachines.find(machine => machine.hostId === hostId)?.windows ?? (this.state.environment.selection.kind === 'remote' && this.state.environment.selection.hostId === hostId && this.state.environment.connection?.phase === 'ready' ? 1 : 0);
    if (windows && !confirmWindows) throw new Error('Confirm removal');
    const undoToken = `undo-${host.id}`; this.removed.set(undoToken, { host, index });
    this.publish({ hosts: this.state.hosts.filter(host => host.id !== hostId), remoteMachines: this.state.remoteMachines.filter(machine => machine.hostId !== hostId),
      ...(this.state.environment.selection.kind === 'remote' && this.state.environment.selection.hostId === hostId ? { environment: emptyEnvironment() } : {}) });
    return { state: this.state, undoToken };
  };
  undoRemoveMachine = async (token: string) => {
    const removal = this.removed.get(token); if (!removal) throw new Error('Unknown Undo');
    this.removed.delete(token); const hosts = [...this.state.hosts]; hosts.splice(removal.index, 0, removal.host);
    this.publish({ hosts }); return this.state;
  };
  dismissMachineRemoval = async (token: string) => { this.removed.delete(token); };
  selectEnvironment = async (selection: EnvironmentSelection) => {
    this.publish({ environment: { ...emptyEnvironment(), selection, context: this.contexts.get(selection.kind === 'local' ? 'local' : selection.hostId) ?? emptyEnvironment().context, connection: selection.kind === 'remote' ? {
      hostId: selection.hostId, phase: 'connecting', stage: 'authentication', authenticated: false, transport: 'opening', application: 'unknown', attempt: 1, retryAt: null, failure: null, progress: null, generation: 0, instanceId: null,
    } : null } }); return this.state.environment;
  };
  retryBackend = async () => { this.setLocal({ phase: 'starting', version: 'a'.repeat(40) }); return this.state.localBackend; };
  retryRemote = async () => this.selectEnvironment(this.state.environment.selection);
  /** Preview only: counts requests for the macOS Local Network settings pane. */
  localNetworkSettingsOpened = 0;
  openLocalNetworkSettings = async () => { this.localNetworkSettingsOpened++; };
  forceRemoteUpdate = async (hostId: string, instance: string) => {
    const connection = this.state.environment.connection;
    if (connection?.hostId !== hostId || connection.updateWaiting?.instance !== instance) throw new Error('Stale remote update');
    this.updateConnections(undefined);
  };
  startRemoteWithoutApps = async (hostId: string) => {
    const connection = this.state.environment.connection;
    if (connection?.hostId !== hostId || connection.failure?.action !== 'choose-session') throw new Error('Stale sign-in choice');
    this.ready('background');
    return this.state.environment;
  };
  uploadRemoteEngine = async (hostId: string) => {
    const connection = this.state.environment.connection;
    if (connection?.hostId !== hostId || connection.failure?.action !== 'choose-upload') throw new Error('Stale upload choice');
    this.transferEngine('download', 0.4, true);
    return this.state.environment;
  };
  /** Preview only: `desktopSignedIn` decides whether the switch succeeds. */
  desktopSignedIn = false;
  useRemoteDesktopSession = async (hostId: string): Promise<'switching' | 'signed-out'> => {
    const connection = this.state.environment.connection;
    if (connection?.hostId !== hostId || connection.windowsSession !== 'background') throw new Error('Not a background engine');
    await new Promise(resolve => setTimeout(resolve, 600));
    if (!this.desktopSignedIn) return 'signed-out';
    this.ready('desktop');
    return 'switching';
  };
  disconnectRemote = async () => {
    const environment = this.state.environment;
    this.publish({ environment: { ...environment, challenge: null, connection: environment.connection ? { ...environment.connection, phase: 'disconnected', updateWaiting: undefined } : null } });
    return this.state.environment;
  };
  answerRemoteChallenge = async (id: string, answer: string | null) => {
    if (id !== this.state.environment.challenge?.id) throw new Error('Expired challenge');
    if (answer === null) await this.disconnectRemote();
    else {
      const connection = this.state.environment.connection;
      if (connection) this.publish({ environment: { ...this.state.environment, challenge: null, connection: { ...connection, phase: 'setting-up', stage: 'installation', authenticated: true } } });
    }
  };

  setLocal(status: BackendStatus): void { this.publish({ localBackend: status }); }
  allowEnrollment(): void {
    const { environment } = this.state;
    if (!environment.connection || environment.connection.phase !== 'ready') throw new Error('Connect SSH first');
    this.publish({ environment: { ...environment, connection: { ...environment.connection, connectEnrollment: true } } });
  }
  updateConnections(connections: number | null | undefined): void {
    const environment = this.state.environment;
    if (!environment.connection) throw new Error('Select a remote server first');
    this.publish({ environment: { ...environment, connection: { ...environment.connection, phase: 'setting-up', stage: 'runtime', authenticated: true,
      updateWaiting: connections === undefined ? undefined : { instance: '33333333-3333-4333-8333-333333333333', connections },
    } } });
  }
  ready(windowsSession?: 'desktop' | 'background'): void {
    const environment = this.state.environment;
    if (environment.connection) this.publish({ environment: { ...environment, challenge: null, connection: { ...environment.connection, phase: 'ready', transport: 'healthy', application: 'ready', authenticated: true, generation: environment.connection.generation + 1, instanceId: 'test', retryAt: null, retryStoppedAt: undefined, unreachableSince: undefined, failure: null, windowsSession } } });
    else this.setLocal({ phase: 'ready', version: 'a'.repeat(40), url: 'http://127.0.0.1:11111' });
  }
  challenge(kind: RemoteChallenge['kind'] = 'trust'): void {
    const environment = this.state.environment;
    if (!environment.connection) return;
    this.publish({ environment: { ...environment, connection: { ...environment.connection, phase: 'awaiting-input' }, challenge: {
      id: `challenge-${++this.nextChallenge}`, kind, expiresAt: Date.now() + 120_000,
      prompt: kind === 'trust' ? 'ED25519 key fingerprint is SHA256:fixtureFingerprint123456789.\nAre you sure you want to continue connecting?' : 'Enter the passphrase for your SSH key:',
    } } });
  }
  fail(safety = false): void {
    const environment = this.state.environment;
    if (environment.connection) this.publish({ environment: { ...environment, challenge: null, connection: { ...environment.connection, phase: 'paused', failure: { stage: 'authentication', code: safety ? 'host-trust' : 'authentication', message: safety ? 'The host key changed. Check it before connecting.' : 'Sign-in was refused. Check your SSH key and try again.', action: safety ? 'verify-host' : 'authenticate', transient: false } } } });
    else this.setLocal({ phase: 'failed', version: null, message: 'The engine download was interrupted. Open this machine to try again.' });
  }
  /** A macOS connect blocked by Local Network privacy; production resumes once access is allowed. */
  blockLocalNetwork(): void {
    const environment = this.state.environment;
    if (environment.connection) this.publish({ environment: { ...environment, challenge: null, connection: { ...environment.connection, phase: 'paused', retryAt: null, failure: { stage: 'authentication', code: 'configuration', message: 'macOS is blocking local network access for Elevenex Desktop. SSH can’t reach this server, so no sign-in was requested. Turn on Elevenex Desktop in System Settings › Privacy & Security › Local Network; the connection resumes on its own.', action: 'allow-local-network', transient: false } } } });
  }
  /** A Windows connect that found nobody signed in to the desktop. */
  needsWindowsSignIn(): void {
    const environment = this.state.environment;
    if (environment.connection) this.publish({ environment: { ...environment, challenge: null, connection: { ...environment.connection, phase: 'paused', stage: 'runtime', authenticated: true, failure: { stage: 'runtime', code: 'compatibility', message: 'Nobody is signed in to Windows on this server. Sign in there to use apps, or start without apps.', action: 'choose-session', transient: false } } } });
  }
  /** A server that could not download the engine itself. */
  needsEngineUpload(): void {
    const environment = this.state.environment;
    if (environment.connection) this.publish({ environment: { ...environment, challenge: null, connection: { ...environment.connection, phase: 'paused', stage: 'download', authenticated: true, engineUpload: undefined, progress: null, failure: { stage: 'download', code: 'unavailable', message: 'This server couldn’t download the engine from GitHub. Check its internet access and try again, or download it on this computer and upload it.', action: 'choose-upload', transient: false } } } });
  }
  transferEngine(stage: 'download' | 'upload', fraction: number, engineUpload = false): void {
    const environment = this.state.environment;
    if (environment.connection) this.publish({ environment: { ...environment, challenge: null, connection: { ...environment.connection, phase: 'setting-up', stage, authenticated: true, failure: null, engineUpload: engineUpload ? true : undefined, progress: { receivedBytes: fraction * 50_000_000, totalBytes: 50_000_000 } } } });
  }
  stopRetries(): void {
    const environment = this.state.environment;
    if (environment.connection) this.publish({ environment: { ...environment, challenge: null, connection: { ...environment.connection, phase: 'paused', retryAt: null, retryStoppedAt: Date.now(), unreachableSince: Date.now() - 600000, failure: { stage: 'transport', code: 'unavailable', message: 'Timed retries stopped.', action: 'retry', transient: true } } } });
  }
  recover(): void {
    const environment = this.state.environment;
    if (environment.connection) this.publish({ environment: { ...environment, connection: { ...environment.connection, phase: 'recovering', retryAt: Date.now() + 4000, retryStoppedAt: undefined, unreachableSince: Date.now(), failure: null, transport: 'closed', application: 'unavailable' } } });
  }
  reset(opened = false): void { this.removed.clear(); this.publish({ hasOpenedMachine: opened, localAppearance: undefined, environment: emptyEnvironment(), remoteMachines: [], hosts: [], localBackend: { phase: 'downloading', version: 'a'.repeat(40), receivedBytes: 0, totalBytes: null } }); }

  private publish(patch: Partial<MachineState>): void {
    this.state = { ...this.state, ...patch, revision: this.state.revision + 1 };
    const connection = this.state.environment.connection;
    this.state = { ...this.state, remoteMachines: connection ? [{ hostId: connection.hostId, connection, windows: connection.phase === 'disconnected' ? 0 : 1 }] : [] };
    // Presence and directory changes do not replace the active backend. A
    // synthetic scope rotation here remounts onboarding and steals menu focus.
    if (patch.environment || patch.localBackend) {
      const environment = this.state.environment.selection;
      const ready = environment.kind === 'local' ? this.state.localBackend.phase === 'ready' : this.state.environment.connection?.phase === 'ready';
      this.scope = { revision: this.scope.revision + 1, scope: ready ? { id: `fixture-${this.scope.revision + 1}`, environment } : null };
      for (const listener of this.clients) listener(this.scope);
    }
    for (const listener of this.listeners) listener(this.state);
  }
}
