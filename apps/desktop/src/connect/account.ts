import { randomBytes, X509Certificate } from 'node:crypto';
import type { Duplex } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import type { ConnectAction, ConnectState } from '@elevenex/shared';
import { object } from '../remote/validation';
import { approveDevice, comparison, digest, fingerprint, management, newIdentity, validId, type Identity } from './identity';
import { HostRegistration } from './hosting';
import { directory, type Directory } from './directory';
import { relay, request, Revoked, tunnel } from './relay';

interface AccountOptions {
  readonly store: { load(): Promise<string | null>; save(value: string | null): Promise<void> };
  readonly open: (url: string, id: string) => Promise<void>;
  readonly incoming: (stream: Duplex) => void;
  readonly changed: (state: ConnectState) => void;
  readonly name: string;
  /** Only the explicitly installed Linux service runs as a headless host. */
  readonly service?: 'host' | 'manage';
}

interface Session {
  readonly identity: Identity;
  readonly token: string;
  readonly account: string;
  readonly root: string;
  confirmed: boolean;
  sharing?: boolean;
  revoked?: string[];
}

const opaque = (s: unknown): s is string => typeof s === 'string' && /^[a-zA-Z0-9_-]{43}$/.test(s);
export const loginUrl = (s: unknown): s is string => typeof s === 'string' &&
  /^https:\/\/connect\.elevenex\.app\/auth\/start\/[a-zA-Z0-9_-]{43}$/.test(s);

export class ConnectAccount {
  private state: ConnectState = { phase: 'signed-out', devices: [] };
  private lifetime = new AbortController();
  private session?: Session;
  private registration?: HostRegistration;
  private current?: Directory;
  private wake?: () => void;
  private readonly links = new Map<AbortController, { id: string; incoming: boolean }>();
  private saving = Promise.resolve();
  private consentRevision = 0;

  constructor(private readonly options: AccountOptions) {}
  snapshot(): ConnectState { return this.state; }
  private publish(state: ConnectState): void { this.state = state; this.options.changed(state); }

  async load(): Promise<void> {
    const { signal } = this.lifetime;
    try {
      const value = await this.options.store.load();
      if (!value || signal.aborted || this.state.phase !== 'signed-out') return;
      const session: Session = JSON.parse(value);
      if (!validId(session.root) || !/^(?:github|google):[0-9]+$/.test(session.account) || !opaque(session.token) || typeof session.confirmed !== 'boolean' ||
          fingerprint(new X509Certificate(session.identity.cert).raw) !== session.identity.id) throw new Error();
      this.session = session;
      this.publish({ phase: 'offline', account: session.account, sharing: this.hostRole(session) ? 'paused' : 'off',
        devices: [{ id: session.identity.id, name: this.options.name, code: comparison(session.identity.id),
          online: false, local: true, pending: !session.confirmed, host: this.hostRole(session) }] });
      void this.watch(session, signal);
    } catch {
      if (!signal.aborted) this.publish({ phase: 'signed-out', devices: [], error: 'Could not unlock Connect. Check your system keychain.' });
    }
  }

  private persist(session: Session | null): Promise<void> {
    const value = session && JSON.stringify(session);
    // Sign-out can race keychain encryption of the initial credentials.
    this.saving = this.saving.catch(() => undefined).then(() => this.options.store.save(value));
    return this.saving;
  }

  async action(input: ConnectAction): Promise<void> {
    const { signal } = this.lifetime;
    signal.throwIfAborted();
    if (input.kind === 'sign-out') return this.logout(true);
    if (input.kind === 'sign-in' && this.state.phase === 'signed-out') {
      if (input.provider !== 'google' && input.provider !== 'github') throw new Error('Invalid provider');
      const identity = newIdentity();
      this.publish({ phase: 'signing-in', code: comparison(identity.id), devices: [] });
      void this.login(input.provider, identity, signal).catch(() => {
        if (!signal.aborted) this.publish({ phase: 'signed-out', devices: [], error: 'Sign-in failed. Check your connection and system keychain, then try again.' });
      });
      return;
    }
    const session = this.session;
    const current = this.current;
    if (input.kind === 'set-sharing') {
      if (!session || this.options.service || session.identity.id !== input.id || typeof input.enabled !== 'boolean')
        throw new Error('This computer changed.');
      return this.setSharing(session, input.enabled, signal);
    }
    if (!session || !current) throw new Error('Sign in before managing access.');
    if (input.kind === 'confirm' && this.state.phase === 'pending' && input.code === this.state.code) {
      const confirmed = { ...session, confirmed: true };
      await this.persist(confirmed);
      signal.throwIfAborted();
      session.confirmed = true;
      this.update(session, this.current ?? current);
      return;
    }
    if (this.state.phase !== 'online' || (input.kind !== 'approve' && input.kind !== 'revoke')) throw new Error('Connect is unavailable.');
    const device = this.state.devices.find(d => d.id === input.id && d.code === input.code && !d.local);
    if (!device || (input.kind === 'approve' && !device.pending)) throw new Error('Device changed. Check its code again.');
    const grant = input.kind === 'approve' ? approveDevice(session.identity, session.account, session.root, current.self.grant, device.id) : undefined;
    await request(input.kind, signal, session.token, { ...management(session.identity, session.account, input.kind, device.id), grant });
    signal.throwIfAborted();
    if (!grant) {
      // Do not wait for a watch event to close the gate. Retain the local
      // denial across restarts even if the directory rolls back.
      this.drop(device.id);
      session.revoked = [...(session.revoked ?? []), device.id];
      if (this.current) this.update(session, this.current);
      await this.persist(session);
    }
    this.wake?.();
  }

  private hostRole(session: Session): 'desktop' | 'server' | null {
    if (!session.confirmed) return null;
    if (this.options.service) return this.options.service === 'host' ? 'server' : null;
    return session.sharing === true ? 'desktop' : null;
  }

  private async setSharing(session: Session, enabled: boolean, signal: AbortSignal): Promise<void> {
    if (enabled) {
      if (this.state.phase !== 'online' || !session.confirmed || !this.current || this.current.self.pending)
        throw new Error('Approve this computer before sharing.');
      // Never publish before the permission is saved for this exact identity.
      const revision = this.consentRevision;
      await this.persist({ ...session, sharing: true });
      signal.throwIfAborted();
      if (revision !== this.consentRevision) return;
      session.sharing = true;
      if (this.state.phase === 'online') this.update(session, this.current);
      else this.publish({ ...this.state, sharing: 'paused' });
      return;
    }
    // Stop first. Neither a slow keychain nor an absent relay can keep a
    // pending handshake or an authenticated shell alive on this computer.
    this.consentRevision++;
    session.sharing = false;
    this.registration?.set(null);
    this.publish({ ...this.state, sharing: 'off' });
    try { await this.persist(session); }
    catch {
      // If the previous grant could return on restart, discard the registration.
      if (session === this.session) await this.logout(true);
      throw new Error('Could not save access settings.');
    }
  }

  private async login(provider: string, identity: Identity, signal: AbortSignal): Promise<void> {
    const verifier = randomBytes(32).toString('base64url');
    const { url } = object(await request('login', signal, undefined, {
      provider, id: identity.id, name: this.options.name, challenge: digest(verifier).toString('base64url'),
    }), ['url']);
    if (!loginUrl(url)) throw new Error('Unexpected sign-in address');
    signal.throwIfAborted();
    await this.options.open(url, identity.id);
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(600000)]);
    for (;;) {
      await delay(1800, undefined, { signal: deadline });
      const { token, pending, account } = object(await request('claim', deadline, undefined, { verifier }), ['token', 'pending', 'account']);
      if (pending === true) continue;
      if (!opaque(token) || typeof account !== 'string' || account.length > 128) throw new Error('Invalid session');
      try {
        const first = directory(await request('devices', deadline, token), identity.id);
        if (account !== first.account) throw new Error('Unexpected account');
        const session = { token, identity, account: first.account, root: first.root, confirmed: first.root === identity.id };
        signal.throwIfAborted();
        await this.persist(session);
        signal.throwIfAborted();
        this.session = session;
        void this.watch(session, signal);
        return;
      } catch (error) {
        await request('revoke', AbortSignal.timeout(5000), token, management(identity, account, 'revoke', identity.id)).catch(() => undefined);
        throw error;
      }
    }
  }

  private update(session: Session, current: Directory): void {
    this.current = current;
    const pending = current.self.pending || !session.confirmed;
    const devices = current.devices.filter(device => !session.revoked?.includes(device.id));
    for (const [link, peer] of this.links) {
      if (pending || !devices.some(d => d.id === peer.id && !d.pending && (peer.incoming || d.host))) link.abort();
    }
    const role = this.hostRole(session);
    if (!pending && this.options.service !== 'manage') this.registration?.set(role);
    this.publish({ phase: pending ? 'pending' : 'online', account: session.account, confirmed: session.confirmed,
      sharing: !pending && role ? (this.registration?.incoming ? 'on' : 'starting') : 'off',
      code: devices.find(d => d.local)?.code, devices: pending ? devices.filter(d => d.local) : devices });
  }

  /** Only invalidations are replayable. Re-open the directory after every
   * reconnect, even when the previous watch missed a revocation. */
  private async watch(session: Session, signal: AbortSignal): Promise<void> {
    let backoff = 500;
    while (!signal.aborted) {
      const cycle = new AbortController();
      const watching = AbortSignal.any([signal, cycle.signal]);
      try {
        const refresh = async () => {
          const result = await request('devices', watching, session.token);
          watching.throwIfAborted();
          this.update(session, directory(result, session.identity.id, session));
        };
        await refresh();
        const socket = relay('watch', session.token, watching);
        const registration = new HostRegistration(socket, session.identity, session.account);
        this.registration = registration;
        watching.addEventListener('abort', () => registration.dispose(), { once: true });
        let dirty = false;
        let wake = new AbortController();
        const changed = () => { dirty = true; wake.abort(); };
        this.wake = changed;
        socket.once('close', () => cycle.abort());
        let heartbeat = Date.now();
        socket.on('ping', () => { heartbeat = Date.now(); });
        socket.on('open', () => { changed(); });
        socket.on('message', data => {
          try {
            if (watching.aborted) return;
            const { kind, id, ticket, nonce, sequence } = object(JSON.parse(data.toString()), ['kind', 'id', 'ticket', 'nonce', 'sequence']);
            if (kind === 'changed') changed();
            else if (kind === 'hosting' && typeof nonce === 'string') {
              registration.challenge(nonce);
              if (this.state.phase === 'online' && this.options.service !== 'manage') registration.set(this.hostRole(session));
            } else if (kind === 'published' && typeof sequence === 'number') {
              registration.acknowledge(sequence);
              if (this.current) this.update(session, this.current);
            } else if (kind === 'incoming' && validId(id) && opaque(ticket)) {
              const permit = registration.incoming;
              if (permit && this.hostRole(session)) {
                void this.openLink(id, permit, ticket).then(stream => {
                  if (permit.aborted || !this.hostRole(session)) stream.destroy();
                  else this.options.incoming(stream);
                }).catch(() => undefined);
              }
            }
          } catch { cycle.abort(); }
        });
        while (!watching.aborted) {
          if (!dirty) await delay(35000, undefined, { signal: AbortSignal.any([watching, wake.signal]) }).catch(() => undefined);
          if (Date.now() - heartbeat > 60000) break;
          if (!dirty) continue;
          await delay(150, undefined, { signal: watching });
          dirty = false; wake = new AbortController();
          await refresh();
          backoff = 500;
        }
      } catch (error) {
        if (!signal.aborted && error instanceof Revoked) { await this.logout(false).catch(() => undefined); return; }
      } finally {
        if (!signal.aborted) { this.wake = undefined; this.registration = undefined; }
        cycle.abort();
      }
      if (signal.aborted) return;
      for (const controller of this.links.keys()) controller.abort();
      this.publish({ phase: 'offline', account: session.account, sharing: this.hostRole(session) ? 'paused' : 'off', devices: this.state.devices.map(d => ({ ...d, online: false })) });
      await delay(backoff * (0.75 + Math.random() / 2), undefined, { signal }).catch(() => undefined);
      backoff = Math.min(30000, backoff * 2);
    }
  }

  resume(): void { this.wake?.(); }

  link(id: string, signal: AbortSignal): Promise<Duplex> { return this.openLink(id, signal); }

  private async openLink(id: string, signal: AbortSignal, ticket?: string): Promise<Duplex> {
    const session = this.session;
    if (!session || this.state.phase !== 'online' || this.links.size >= 16 ||
        (ticket !== undefined && (!opaque(ticket) || !this.hostRole(session) || this.registration?.incoming !== signal)) ||
        !this.state.devices.some(d => d.id === id && !d.pending && !d.local && (ticket !== undefined || d.host && d.online)))
      throw new Error('Device unavailable');
    const controller = new AbortController();
    this.links.set(controller, { id, incoming: ticket !== undefined });
    const lifetime = AbortSignal.any([signal, controller.signal, this.lifetime.signal]);
    try {
      const stream = await tunnel(session.identity, session.token, id, lifetime, ticket);
      if (lifetime.aborted) { stream.destroy(); lifetime.throwIfAborted(); }
      stream.once('close', () => this.links.delete(controller));
      return stream;
    } catch (error) { this.links.delete(controller); throw error; }
  }

  private drop(id: string): void {
    for (const [controller, peer] of this.links) if (peer.id === id) controller.abort();
  }

  private async logout(revoke: boolean): Promise<void> {
    const session = this.session;
    this.dispose();
    this.lifetime = new AbortController();
    this.session = undefined;
    this.current = undefined;
    this.publish({ phase: 'signed-out', devices: [] });
    const clear = this.persist(null);
    const remove = session && revoke ? request('revoke', AbortSignal.timeout(5000), session.token, management(session.identity, session.account, 'revoke', session.identity.id)) : undefined;
    const results = await Promise.allSettled([clear, remove]);
    if (results[0].status === 'rejected') {
      if (session && results[1].status === 'rejected' && !this.session) {
        this.session = session;
        this.publish({ phase: 'offline', account: session.account, devices: [], error: 'Could not remove this computer. Retry sign-out before restarting.' });
      }
      throw new Error('Unable to clear Connect from your keychain.');
    }
    if (results[1].status === 'rejected') throw new Error('Signed out here. Remove this computer from another device when online.');
  }

  flush(): Promise<void> { return this.saving; }

  dispose(): void {
    this.registration?.dispose();
    this.registration = undefined;
    this.lifetime.abort();
    this.wake = undefined;
  }
}
