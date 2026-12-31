import { setTimeout as delay } from 'node:timers/promises';
import type { RemoteChallenge, RemoteConnectionStatus, RemoteDiagnostic, RemoteHost, RemoteStage } from '@elevenex/shared';
import { connectRemote, type ConnectOptions, type RemoteTransport } from './bootstrap';
import { LocalNetworkBlocked, asFailure, failure } from './failure';
import { waitForLocalNetwork, type LocalNetworkTarget } from './local-network';
import type { SshAuthentication } from './ssh-authentication';

export interface ConnectionOptions {
  readonly host: RemoteHost;
  readonly helper: string;
  readonly engines: ConnectOptions['engines'];
  readonly files: ConnectOptions['files'];
  readonly namespace?: ConnectOptions['namespace'];
  readonly environment?: ConnectOptions['environment'];
  readonly connect?: (options: ConnectOptions) => Promise<RemoteTransport>;
  readonly changed: () => void;
  readonly random?: () => number;
  readonly healthInterval?: number;
  readonly backoff?: number;
  readonly retryWindow?: number;
  /** How long health may stay delayed while the transport still delivers bytes. */
  readonly delayedHealthWindow?: number;
  /** How long a connected transport may stay silent after a missed health reply. */
  readonly silentHealthWindow?: number;
  /** Deadline of an ordinary health check. */
  readonly healthTimeout?: number;
  /** How long a background reconnect may show no SSH progress before trying another path. */
  readonly connectStall?: number;
  readonly now?: () => number;
  /** Overrides the sign-in deadline; tests use it to observe expiry. */
  readonly authenticationTimeout?: number;
  /** The bootstrap this host accepted last time; a hint that still falls back. */
  readonly remoteShell?: 'posix' | 'windows';
  /** Called when a connection proves which bootstrap the host accepts. */
  readonly shellDetected?: (shell: 'posix' | 'windows') => void;
  /** Resolves when macOS allows this app to reach the target; tests replace the TCP probe. */
  readonly localNetwork?: (target: LocalNetworkTarget, signal: AbortSignal) => Promise<void>;
}

const HEALTH_TIMEOUT = 4000;
/** While stalled, one longer check accepts a reply that a mobile link delivers late. */
const STALLED_HEALTH_TIMEOUT = 10_000;
const STALLED_HEALTH_INTERVAL = 1000;
/** Mobile handovers and radio wakeups commonly pause traffic for several seconds. */
const SILENT_HEALTH_WINDOW = 12_000;
/** After an address change or wake the old socket is probably dead, so decide sooner. */
const CHANGED_NETWORK_WINDOW = 5000;
const CONNECT_STALL = 10_000;
/** Ordinary agent and hardware signing finishes well within this delay. */
const SLOW_SIGN_IN_NOTICE = 3000;
// Hedged: the wait is usually a confirmation outside the app, but can be a slow
// server-side account check. Either way it needs a person, not timed retries.
const unfinishedSignIn = () => failure('authentication', 'authentication',
  'SSH sign-in didn’t finish. If your SSH agent, security key or PIN asked you to confirm, choose Try again and confirm it.', 'authenticate');

/** One attempt's SSH login progress; owns the delayed slow-sign-in notice. */
class SignInProgress {
  private state: SshAuthentication = 'connecting';
  private timer: ReturnType<typeof setTimeout> | undefined;
  private showing = false;
  /** The notice appeared during this attempt; later failures are explained in its terms. */
  noticed = false;
  constructor(private readonly notice: (slow: boolean) => void, private readonly suppressed: () => boolean) {}
  /** The server accepted a key and the login has not finished. */
  get afterKeyAccepted(): boolean { return this.state === 'key-accepted'; }
  /** No server, including a jump host, has started a login yet. */
  get waitingForServer(): boolean { return this.state === 'connecting'; }
  update(state: SshAuthentication): void {
    this.state = state;
    if (state !== 'key-accepted') { this.finish(); return; }
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      // A prompt inside this app (passphrase, PIN) already says what to do.
      if (this.state !== 'key-accepted' || this.suppressed()) return;
      this.showing = this.noticed = true; this.notice(true);
    }, SLOW_SIGN_IN_NOTICE);
  }
  /** Login left the waiting state or the attempt ended. */
  finish(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    if (this.showing) { this.showing = false; this.notice(false); }
  }
}

export const disconnected = (hostId: string): RemoteConnectionStatus => ({
  hostId, phase: 'disconnected', stage: 'transport', authenticated: false, transport: 'closed', application: 'unknown',
  attempt: 0, retryAt: null, failure: null, progress: null, generation: 0,
});

/** One coordinator owns authentication, setup, transport, health and recovery. */
export class RemoteConnection {
  private status: RemoteConnectionStatus;
  private readonly owners = new Set<number>();
  private readonly beforeDisconnect = new Set<() => Promise<void>>();
  private readonly diagnostics: RemoteDiagnostic[] = [];
  private lifetime: AbortController | undefined;
  private loop: Promise<void> | undefined;
  private wakeup: AbortController | undefined;
  private paused = false;
  /** The network changed since the last successful health check. */
  private networkSuspect = false;
  private outageStarted: number | undefined;
  private interactiveOwner: number | undefined;
  private requestedInteractiveOwner: number | undefined;
  private attemptInteractive = false;
  private disposed = false;
  private challenge: { value: RemoteChallenge; owner: number; resolve: (value: string | null) => void } | undefined;
  private remoteShell?: 'posix' | 'windows';
  private transport: RemoteTransport | undefined;
  private engine: Awaited<ReturnType<RemoteTransport['engine']>> | undefined;
  private updateNow: (() => void) | undefined;

  constructor(private readonly options: ConnectionOptions) { this.status = disconnected(options.host.id); this.remoteShell = options.remoteShell; }
  snapshot(): RemoteConnectionStatus { return structuredClone(this.status); }
  logs(): readonly RemoteDiagnostic[] { return structuredClone(this.diagnostics); }
  get active(): boolean { return this.owners.size > 0; }
  currentTransport(): RemoteTransport | undefined { return this.status.phase === 'ready' ? this.transport : undefined; }
  /** Run bounded engine cleanup on the existing transport only. This does
   * not acquire a connection, keep a window selected or schedule a retry. */
  onDisconnect(stop: () => Promise<void>): () => void {
    if (!this.currentTransport() || this.disposed) throw new Error('Remote connection changed');
    this.beforeDisconnect.add(stop);
    return () => this.beforeDisconnect.delete(stop);
  }
  /** Main-only capability. Never include its headers in an IPC snapshot. */
  backendAccess() {
    if (this.status.phase !== 'ready' || !this.engine || !this.transport) return null;
    return { url: `http://127.0.0.1:${this.engine.port}`, headers: this.engine.headers, version: this.transport.version, generation: this.status.generation };
  }
  challengeFor(windowId: number): RemoteChallenge | null { return this.challenge?.owner === windowId ? { ...this.challenge.value } : null; }

  acquire(windowId: number, interactive: boolean): void {
    if (this.disposed) throw new Error('This remote connection has been disposed');
    this.owners.add(windowId);
    if (interactive && this.status.phase !== 'ready') {
      this.paused = false;
      if (this.loop && this.attemptInteractive && ['connecting', 'awaiting-input', 'setting-up'].includes(this.status.phase)) this.interactiveOwner = windowId;
      else this.requestedInteractiveOwner = windowId;
      // A restored connection may be waiting on a locked agent or dead proxy.
      // Stop its noninteractive authentication promptly; the coordinator waits
      // for owned process cleanup before starting the requested interactive try.
      if (this.loop && !this.attemptInteractive && this.status.stage === 'authentication') this.lifetime?.abort();
      // A coordinator waiting for Local Network access tries again now.
      else if (this.loop && this.status.phase === 'paused') this.wakeup?.abort();
    }
    this.ensureLoop();
  }
  async release(windowId: number): Promise<void> {
    this.owners.delete(windowId);
    if (this.interactiveOwner === windowId) this.interactiveOwner = undefined;
    if (this.requestedInteractiveOwner === windowId) this.requestedInteractiveOwner = undefined;
    if (this.challenge?.owner === windowId) {
      const next = this.owners.values().next().value;
      if (next !== undefined) { this.challenge.owner = next; this.interactiveOwner = next; }
      else this.challenge.resolve(null);
      this.options.changed();
    }
    if (this.owners.size) return;
    if (this.beforeDisconnect.size) {
      const current = this.lifetime;
      await this.finishClients();
      if (this.owners.size || current !== this.lifetime) return;
    }
    this.lifetime?.abort(); this.wakeup?.abort();
    await this.loop;
    if (!this.active) this.publish({ ...disconnected(this.options.host.id), generation: this.status.generation });
  }
  retry(windowId: number): void {
    this.outageStarted = undefined;
    this.status = { ...this.status, retryStoppedAt: undefined };
    this.acquire(windowId, true); this.wakeup?.abort();
  }
  /** Do not wait for whoever uses the older engine there. */
  forceUpdate(windowId: number): void {
    if (!this.owners.has(windowId) || !this.status.updateWaiting || !this.updateNow) throw new Error('This remote update is no longer waiting.');
    this.updateNow();
    this.updateNow = undefined;
    this.publish({ ...this.status, updateWaiting: undefined });
  }
  async useDesktopSession(windowId: number): Promise<'switching' | 'signed-out'> {
    if (!this.owners.has(windowId)) throw new Error('This window is not connected to the server.');
    const transport = this.currentTransport();
    if (!transport?.background) throw new Error('Apps are already available on this server, or it is reconnecting.');
    const outcome = await transport.toScreen(AbortSignal.timeout(30_000));
    // The connection has closed, and the next one starts an engine with a screen.
    if (outcome === 'switching') this.log('runtime', 'desktop-session', 'Starting the engine again on the Windows desktop.');
    return outcome;
  }
  networkChanged(): void {
    if (!this.active) return;
    this.networkSuspect = true;
    // Only the clock stop resumes automatically. Authentication/trust failures wait for a person.
    if (this.status.retryStoppedAt !== undefined) {
      this.paused = false; this.outageStarted = undefined;
      this.status = { ...this.status, retryStoppedAt: undefined };
      this.ensureLoop();
    }
    if (!this.paused) this.wakeup?.abort();
  }
  answer(windowId: number, challengeId: string, answer: string | null): void {
    if (!this.challenge || this.challenge.owner !== windowId || this.challenge.value.id !== challengeId || this.challenge.value.expiresAt <= Date.now()) throw new Error('This SSH challenge is no longer active in this window');
    if (this.challenge.value.kind === 'trust' && answer !== null && answer !== 'yes') throw new Error('Host trust requires the explicit answer yes');
    if (this.challenge.value.kind === 'confirmation' && answer !== null && answer !== 'yes') throw new Error('SSH confirmation requires the explicit answer yes');
    if (this.challenge.value.kind === 'notification') throw new Error('This SSH notification needs no reply; disconnect to cancel the operation');
    this.challenge.resolve(answer);
  }
  async dispose(): Promise<void> {
    this.disposed = true;
    this.owners.clear();
    if (this.beforeDisconnect.size) await this.finishClients();
    this.lifetime?.abort(); this.wakeup?.abort(); await this.loop;
  }

  private async finishClients(): Promise<void> {
    // Aborting the connection also destroys its streams. Allow the terminal
    // owner's five-second DELETE to finish first, even on a machine switch.
    const timer = new AbortController();
    try {
      await Promise.race([
        Promise.allSettled([...this.beforeDisconnect].map(async stop => stop())),
        delay(5500, undefined, { signal: timer.signal }),
      ]);
    } finally { timer.abort(); }
  }

  private publish(status: RemoteConnectionStatus): void {
    this.status = status; this.options.changed();
  }
  private log(stage: RemoteStage, code: string, message: string): void {
    this.diagnostics.push({ at: Date.now(), stage, code, message });
    if (this.diagnostics.length > 100) this.diagnostics.shift();
  }
  private ask = (value: RemoteChallenge, signal: AbortSignal): Promise<string | null> => {
    const owner = this.interactiveOwner;
    if (owner === undefined || !this.owners.has(owner)) return Promise.resolve(null);
    return new Promise(resolve => {
      const done = (answer: string | null) => {
        signal.removeEventListener('abort', aborted);
        if (this.challenge?.value.id === value.id) this.challenge = undefined;
        if (!signal.aborted && this.status.phase === 'awaiting-input') this.publish({ ...this.status, phase: 'connecting' });
        resolve(answer);
      };
      const aborted = () => done(null);
      this.challenge = { value, owner, resolve: done };
      signal.addEventListener('abort', aborted, { once: true });
      if (signal.aborted) done(null);
      else this.publish({ ...this.status, phase: 'awaiting-input' });
    });
  };

  private ensureLoop(): void {
    if (this.disposed || this.loop || !this.active || this.paused) return;
    const lifetime = new AbortController(); this.lifetime = lifetime;
    this.loop = this.coordinate(lifetime.signal).catch(() => {
      // The coordinator classifies all operational errors. This guard protects
      // shutdown if a listener or an adapter violates that boundary.
      if (!lifetime.signal.aborted) {
        this.paused = true;
        const problem = failure('transport', 'configuration', 'Remote cleanup could not complete. Check local SSH process permissions and retry.', 'edit').failure;
        this.log(problem.stage, problem.code, problem.message);
        this.publish({ ...this.status, phase: 'paused', transport: 'closed', application: 'unavailable', retryAt: null, failure: problem });
      }
    }).finally(() => {
      this.loop = undefined; this.lifetime = undefined;
      if (this.active && !this.paused) this.ensureLoop();
    });
  }
  private async coordinate(signal: AbortSignal): Promise<void> {
    let attempt = 0;
    let connectedBefore = false;
    let connectStalls = 0;
    while (!signal.aborted && this.active && !this.paused) {
      this.interactiveOwner = this.requestedInteractiveOwner;
      this.requestedInteractiveOwner = undefined;
      const interactive = this.interactiveOwner !== undefined;
      this.attemptInteractive = interactive;
      let stage: RemoteStage = 'authentication';
      let transferred: number | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let stallTimer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new AbortController();
      const setupSignal = AbortSignal.any([signal, deadline.signal]);
      // A login stalled after key acceptance usually waits on a confirmation the
      // app cannot see. Retrying it in the background would raise another one.
      const signIn = new SignInProgress(slow => {
        if (!slow && !this.status.slowSignIn) return;
        if (slow) this.log('authentication', 'slow-sign-in', 'SSH sign-in is waiting after the server accepted a key.');
        this.publish({ ...this.status, slowSignIn: slow ? true : undefined });
      }, () => this.challenge !== undefined || setupSignal.aborted);
      const resetDeadline = (next: RemoteStage) => {
        if (timer) clearTimeout(timer);
        // In development the engine may be built first.
        const timeout = next === 'discovery' && this.options.namespace ? 1_800_000 : next === 'download' ? 360_000 : next === 'upload' ? 120_000 : next === 'installation' ? 180_000 : next === 'authentication' ? this.options.authenticationTimeout ?? (interactive ? 150_000 : 60_000) : 60_000;
        timer = setTimeout(() => deadline.abort(next === 'authentication' && signIn.afterKeyAccepted && !this.challenge ? unfinishedSignIn()
          : failure(next, 'timeout', 'The remote operation timed out. Check the host and network, then retry.', 'retry', true)), timeout);
      };
      const authentication = (state: SshAuthentication) => { if (!setupSignal.aborted && stage === 'authentication') signIn.update(state); };
      let blocked: LocalNetworkTarget | undefined;
      try {
        this.publish({ ...this.status, phase: attempt ? 'recovering' : 'connecting', stage, authenticated: false,
          transport: 'opening', application: 'unknown', attempt: ++attempt, retryAt: null, failure: null, progress: null, updateWaiting: undefined, slowSignIn: undefined, windowsSession: undefined });
        resetDeadline(stage);
        this.log(stage, 'attempt', `Connecting, attempt ${attempt}.`);
        setupSignal.throwIfAborted();
        // A shared SSH master whose network died accepts new sessions but never
        // answers them until its own keepalive expires, often after 90 seconds.
        // Alternate with an independent connection; longer waits still let a
        // slow network or proxy finish. A sign-in in progress is never cut short.
        const independent = !interactive && connectStalls % 2 === 1;
        if (connectedBefore && !interactive) stallTimer = setTimeout(() => {
          if (stage !== 'authentication' || !signIn.waitingForServer) return;
          connectStalls++;
          deadline.abort(failure('authentication', 'timeout', 'The server is not answering yet. Trying again.', 'retry', true));
        }, Math.min(60_000, (this.options.connectStall ?? CONNECT_STALL) * 2 ** Math.floor(connectStalls / 2)));
        const transport = await (this.options.connect ?? connectRemote)({
          remoteShell: this.remoteShell, host: this.options.host, engines: this.options.engines, files: this.options.files, namespace: this.options.namespace, helper: this.options.helper, environment: this.options.environment, signal: setupSignal, interactive, independent, ask: this.ask, authentication,
          progress: (next, value) => {
            if (setupSignal.aborted) return;
            if (stage !== next) { stage = next; resetDeadline(stage); this.log(stage, 'stage', `Remote ${stage} started.`); }
            // A slow transfer may take many minutes. Only one that stops moving has failed.
            else if (value && value.receivedBytes !== transferred) resetDeadline(stage);
            transferred = value?.receivedBytes;
            if (stage !== 'authentication') signIn.finish();
            this.publish({ ...this.status, phase: next === 'discovery' ? 'connecting' : 'setting-up', stage: next,
              authenticated: true, progress: value ?? null, application: next === 'runtime' ? 'starting' : 'unknown' });
          },
          waiting: (usage, update) => {
            if (setupSignal.aborted) return;
            // It may take hours. Only the person or the other users end this.
            if (timer) { clearTimeout(timer); timer = undefined; }
            this.updateNow = () => { resetDeadline('runtime'); update(); };
            this.publish({ ...this.status, updateWaiting: usage });
          },
        });
        if (signal.aborted) { await transport.close(); signal.throwIfAborted(); }
        if (transport.remoteShell && transport.remoteShell !== this.remoteShell) this.options.shellDetected?.(transport.remoteShell);
        this.remoteShell = transport.remoteShell;
        this.transport = transport;
        this.engine = await transport.engine();
        if (timer) { clearTimeout(timer); timer = undefined; }
        this.interactiveOwner = undefined;
        this.requestedInteractiveOwner = undefined;
        this.outageStarted = undefined;
        connectedBefore = true; connectStalls = 0; this.networkSuspect = false;
        this.log('application', 'ready', 'Remote application readiness verified.');
        this.publish({ ...this.status, phase: 'ready', stage: 'application', authenticated: true, transport: 'healthy', application: 'ready',
          generation: this.status.generation + 1, failure: null, progress: null, retryAt: null, retryStoppedAt: undefined, unreachableSince: undefined, updateWaiting: undefined,
          connectEnrollment: transport.connectEnrollment, windowsSession: transport.background ? 'background' : undefined });
        const connectedAt = Date.now();
        // The exit promise can stay pending for days. Register once per SSH
        // transport so completed health checks leave no reactions on it.
        const closed = new AbortController();
        void transport.exited.then(
          () => closed.abort(failure('transport', 'unavailable', 'The remote connection closed. Reconnecting to the existing remote work.', 'retry', true)),
          (error: unknown) => closed.abort(error),
        );
        const connected = AbortSignal.any([signal, closed.signal]);
        let delayedSince: number | undefined;
        while (!signal.aborted) {
          this.wakeup = new AbortController();
          const interval = this.options.healthInterval ?? 5000;
          await delay(delayedSince === undefined ? interval : Math.min(interval, STALLED_HEALTH_INTERVAL), undefined, { signal: AbortSignal.any([connected, this.wakeup.signal]) }).catch(() => undefined);
          connected.throwIfAborted();
          const checkedAt = Date.now();
          const suspect = this.networkSuspect;
          const timeout = this.options.healthTimeout ?? HEALTH_TIMEOUT;
          try { await this.check(transport, connected,
            delayedSince === undefined || suspect ? timeout : Math.max(timeout, this.options.healthTimeout ?? STALLED_HEALTH_TIMEOUT)); }
          catch (error) {
            connected.throwIfAborted();
            // Health replies share the SSH stream with bulk frames. On a slow
            // link they can queue behind a transcript or media transfer for
            // longer than the check timeout. Closing that live transport would
            // discard the transfer and repeat the resync that saturated it. A
            // mobile link can also go silent briefly and then resume the same
            // TCP stream. Only a longer silence or delay means it is lost.
            const problem = asFailure(error, 'application');
            const receivedAt = transport.receivedAt?.() ?? 0;
            const delivering = receivedAt > checkedAt;
            const firstDelay = delayedSince === undefined;
            delayedSince ??= checkedAt;
            const silentFor = Date.now() - Math.max(receivedAt, delayedSince);
            const silentWindow = Math.min(this.options.silentHealthWindow ?? SILENT_HEALTH_WINDOW, this.networkSuspect ? CHANGED_NETWORK_WINDOW : Infinity);
            const waiting = delivering || problem.code === 'timeout' && silentFor <= silentWindow;
            if (!waiting || !problem.transient || Date.now() - delayedSince > (this.options.delayedHealthWindow ?? 60_000)) throw error;
            if (firstDelay) {
              this.log('application', 'delayed', 'The remote health reply was delayed. Keeping the active SSH transport.');
              this.publish({ ...this.status, transport: 'unresponsive' });
            }
            continue;
          }
          // A reply to a check that began before the change proves nothing about it.
          if (suspect) this.networkSuspect = false;
          if (delayedSince !== undefined) {
            delayedSince = undefined;
            this.log('application', 'resumed', 'The remote connection is responding again.');
            this.publish({ ...this.status, transport: 'healthy' });
          }
          if (Date.now() - connectedAt > 60_000) attempt = 0;
        }
      } catch (error) {
        if (signal.aborted) break;
        const reason: unknown = deadline.signal.aborted ? deadline.signal.reason : error;
        if (reason instanceof LocalNetworkBlocked) blocked = reason.target;
        let problem = asFailure(reason, stage);
        // An approver that declines or times out on its own makes SSH report an
        // ordinary key failure; keep explaining it as the sign-in the person saw.
        if (signIn.noticed && problem.stage === 'authentication' && problem.code === 'authentication') problem = unfinishedSignIn().failure;
        this.log(problem.stage, problem.code, problem.message);
        this.interactiveOwner = undefined;
        const now = (this.options.now ?? Date.now)();
        this.outageStarted ??= now;
        const stopped = problem.transient && now - this.outageStarted >= (this.options.retryWindow ?? 600_000);
        // A Local Network block needs a person, like a sign-in, but the coordinator
        // keeps running to notice the permission being granted and resume then.
        this.paused = !blocked && (stopped || !problem.transient && this.requestedInteractiveOwner === undefined);
        this.publish({ ...this.status, phase: this.paused || blocked ? 'paused' : 'recovering', stage: problem.stage,
          transport: 'unresponsive', application: 'unavailable', failure: problem, progress: null, retryAt: null, unreachableSince: this.outageStarted, retryStoppedAt: stopped ? now : undefined, updateWaiting: undefined, slowSignIn: undefined });
      } finally {
        if (timer) clearTimeout(timer);
        if (stallTimer) clearTimeout(stallTimer);
        signIn.finish();
        this.updateNow = undefined;
        this.wakeup?.abort();
        deadline.abort();
        this.challenge?.resolve(null); this.challenge = undefined;
        const transport = this.transport; this.transport = undefined;
        const engine = this.engine; this.engine = undefined;
        await transport?.close(); await engine?.close();
      }
      if (signal.aborted || this.paused || !this.active) break;
      if (this.requestedInteractiveOwner !== undefined) continue;
      if (blocked) {
        // Retry and network changes wake this wait like the backoff below.
        this.wakeup = new AbortController();
        await (this.options.localNetwork ?? waitForLocalNetwork)(blocked, AbortSignal.any([signal, this.wakeup.signal])).catch(() => undefined);
        if (!signal.aborted) this.log('authentication', 'local-network', 'Retrying after waiting for local network access.');
        continue;
      }
      const backoff = Math.min(30_000, (this.options.backoff ?? 500) * 2 ** Math.min(attempt - 1, 8));
      const wait = Math.min(30_000, Math.round(backoff * (0.8 + (this.options.random ?? Math.random)() * 0.4)));
      this.publish({ ...this.status, retryAt: Date.now() + wait });
      this.wakeup = new AbortController();
      await delay(wait, undefined, { signal: AbortSignal.any([signal, this.wakeup.signal]) }).catch(() => undefined);
    }
  }

  /** The other end answers for its engine as well: it closes the connection when that ends. */
  private async check(transport: RemoteTransport, signal: AbortSignal, timeout: number): Promise<void> {
    const deadline = AbortSignal.timeout(timeout);
    try { await transport.ping(AbortSignal.any([signal, deadline])); }
    catch { throw failure('application', deadline.aborted ? 'timeout' : 'unavailable', 'The server is not responding through the connection. Reconnecting to check it again.', 'retry', true); }
  }
}
