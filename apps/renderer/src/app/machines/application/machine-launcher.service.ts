import { DestroyRef, Injectable, computed, effect, inject, linkedSignal, signal, untracked } from '@angular/core';
import { BackendClientService } from '../../backend/backend-client.service';
import type { Machine, MachineDestination, MachineDestinationRequest, MachineOpenEvent } from '../index';
import { MachineConnectionService } from './machine-connection.service';
import { machineId, machineSelection, presentMachines } from './machine-presentation';

const OPEN = 'elevenex.machine.open';
/** The machine this window showed before it was reloaded. */
function shownBefore(): string | null {
  try {
    const [page] = performance.getEntriesByType('navigation');
    return (page as PerformanceNavigationTiming | undefined)?.type === 'reload' ? sessionStorage.getItem(OPEN) : null;
  } catch { return null; }
}
function remember(id: string | null): void {
  try { if (id) sessionStorage.setItem(OPEN, id); else sessionStorage.removeItem(OPEN); } catch { /* Then a reload leads Home. */ }
}

/** Owns this window's launch intent. Home never connects unselected servers. */
@Injectable()
export class MachineLauncherService {
  readonly connection = inject(MachineConnectionService);
  private readonly client = inject(BackendClientService);
  private readonly destroy = inject(DestroyRef);
  readonly open = signal(false);
  readonly currentId = signal<string | null>(null);
  readonly pendingId = signal<string | null>(null);
  /** Only the selected candidate mounts; Home never prepares every saved server. */
  readonly workspace = computed(() => this.machines().find(machine => machine.id === (this.pendingId() ?? this.currentId())) ?? null);
  readonly workspaceGeneration = signal(0);
  private readonly preparedWorkspaceId = signal<string | null>(null);
  readonly error = signal('');
  /** A machine that somebody just asked for and Smart App Control kept out. One that is
   * lost in the background is only announced: it must not interrupt anybody's writing. */
  readonly blocked = signal<{ readonly id: string } | null>(null);
  private readonly retrying = signal<string | null>(null);
  private readonly openedHere = signal(false);
  private readonly selecting = signal(false);
  private readonly request = signal(0);
  /** The app opened this machine by itself, so there is no card to launch from. */
  readonly direct = signal(false);
  /** The server that was open last. Home begins on it, and Enter opens it. */
  readonly suggested = signal<string | null>(null);
  /** A machine whose first connection was announced. A later reconnect is not another opening. */
  private reached: string | null = null;
  private initialRequestConsumed = false;
  private readonly before = shownBefore();
  readonly firstRun = computed(() => !this.openedHere() && !this.connection.state()?.hasOpenedMachine);
  readonly machines = linkedSignal<readonly Machine[], readonly Machine[]>({
    source: () => {
      const state = this.connection.state();
      return state ? presentMachines(state, this.connection.platform === 'darwin' ? 'This Mac' : this.connection.platform === 'win32' ? 'This PC' : 'This computer') : [];
    },
    computation: (machines, previous) => {
      const beforeById = new Map(previous?.value.map(machine => [machine.id, machine]));
      return machines.map(machine => {
        const before = beforeById.get(machine.id);
        if (machine.error) return { ...machine, error: { ...machine.error, progress: machine.error.progress ?? before?.busy?.progress ?? before?.error?.progress } };
        // Releasing a failed server's connection must not erase its actionable card.
        // A fresh busy/ready snapshot or a changed destination clears this memory.
        if (machine.kind === 'ssh' && machine.conn === 'idle' && !machine.busy && before?.error && before.address === machine.address) {
          return { ...machine, conn: 'fail', last: before.last, error: before.error };
        }
        return machine;
      });
    },
  });
  readonly current = computed(() => this.machines().find(machine => machine.id === this.currentId()) ?? null);
  /** Build from approved Connect routes, before Home collapses linked SSH aliases.
   * Keep directory order when a peer changes presence, including during recovery. */
  readonly destinations = computed((): readonly MachineDestination[] => {
    const account = this.connection.state()?.connect;
    const current = this.current();
    if (!current || (account?.phase !== 'online' && account?.phase !== 'offline')) return [];
    const machines = this.machines();
    const linked = new Set(machines.flatMap(machine => machine.linkedDevice ? [machine.linkedDevice] : []));
    const peers = new Map(machines.filter(machine => machine.connect).map(machine => [machine.id, machine]));
    const targets: MachineDestination[] = [];
    const local = machines.find(machine => machine.kind === 'local');
    if (local && current.id !== local.id) targets.push({ id: local.id, name: local.name, kind: 'local', available: true });
    for (const device of account.devices) {
      if (device.local || device.pending || !device.host || device.id === current.id || device.id === current.linkedDevice) continue;
      const peer = peers.get(device.id);
      if (!peer) continue;
      targets.push({
        id: peer.id, name: peer.name, kind: peer.connect?.server || linked.has(peer.id) ? 'server' : 'computer',
        available: account.phase === 'online' && device.online && !!peer.connect?.online,
      });
    }
    return targets;
  });
  readonly selectedId = computed(() => {
    const selection = this.connection.state()?.environment.selection;
    return selection ? machineId(selection) : null;
  });
  /** Its workspace was painted once, so that nothing is built during the launch. Writing can begin. */
  private readonly paintedId = computed(() => {
    const pending = this.pendingId();
    return pending && this.preparedWorkspaceId() === pending && this.selectedId() === pending ? pending : null;
  });
  private readonly readyId = computed(() => {
    const id = this.open() ? this.currentId() : null;
    const machine = this.machines().find(machine => machine.id === id);
    const scope = this.client.state().scope;
    return !this.selecting() && machine?.conn === 'live' && !machine.busy && scope && machineId(scope.environment) === id && this.selectedId() === id ? id : null;
  });
  /** The open workspace resumes a conversation once its machine is there. */
  readonly returning = computed(() => {
    const environment = this.connection.state()?.environment;
    return !!environment && this.workspace()?.id === machineId(environment.selection) && !!(environment.context.sessionId ?? environment.context.taskId);
  });

  constructor() {
    effect(() => {
      const id = this.currentId();
      if (!id || id === 'local') return;
      const machine = this.machines().find(machine => machine.id === id);
      const environment = this.connection.state()?.environment;
      if (!machine || this.open() && !this.pendingId() && environment?.selection.kind === 'remote' && environment.selection.hostId === id && environment.connection?.phase === 'disconnected') {
        untracked(() => { this.home(); if (!machine) this.currentId.set(null); });
      }
    });
    effect(() => {
      // Going Home and picking it again can happen between two renders. Only `open` tells the two apart.
      const id = this.paintedId(), open = this.open();
      if (id && (!open || this.currentId() !== id)) untracked(() => { this.currentId.set(id); this.open.set(true); });
    });
    effect(() => {
      const id = this.readyId(), pending = this.pendingId();
      if (!id) return;
      untracked(() => {
        if (pending === id) this.pendingId.set(null);
        if (this.reached === id) return;
        this.reached = id; this.openedHere.set(true);
        void this.connection.opened(machineSelection(id)).catch(() => {
          if (!this.destroy.destroyed) this.error.set('The machine opened, but first-run preferences could not be saved.');
        });
      });
    });
    effect(() => {
      const state = this.connection.state();
      if (!state || this.initialRequestConsumed) return;
      this.initialRequestConsumed = true;
      const selection = state.launchSelection, before = this.before && this.before === this.selectedId() ? this.before : null;
      // Nobody has to pick a machine before they know what one is, or this computer when it was the last one. The others
      // are behind the island. A server can ask for a password, so opening that again stays a choice of somebody.
      const last = state.lastMachine ? machineId(state.lastMachine) : null, own = before ?? (last === 'local' || !last && !state.hasOpenedMachine ? 'local' : null);
      if (!selection && !own) this.suggested.set(last);
      if (!selection && own) this.direct.set(true);
      if (selection || own) untracked(() => { void this.choose(selection ? machineId(selection) : own!); });
    });
    effect(() => remember(this.open() ? this.currentId() : null));
    effect(() => {
      const id = this.pendingId();
      if (!id) return;
      const machine = this.machines().find(machine => machine.id === id);
      // Another window can revoke a machine while its workspace is mounting.
      if (!machine) { untracked(() => this.home()); return; }
      if (this.selecting() || this.selectedId() !== id) return;
      if (id !== 'local' && this.connection.state()?.environment.connection?.phase === 'disconnected') {
        untracked(() => this.pendingId.set(null)); return;
      }
      if (machine?.conn === 'fail' || (id !== 'local' && this.connection.state()?.environment.connection?.phase === 'paused')) {
        untracked(() => { this.pendingId.set(null); if (machine?.error?.smartAppControl) this.blocked.set({ id }); if (!machine?.error) this.error.set(machine?.last ?? 'The connection paused. Open the machine to try again.'); });
      }
    });
    effect(() => {
      const id = this.retrying(), phase = this.connection.state()?.environment.connection?.phase;
      if (!id || this.selectedId() === id && phase !== 'ready' && phase !== 'paused' && phase !== 'disconnected') return;
      const blocked = this.current()?.id === id && this.current()?.error?.smartAppControl;
      untracked(() => { this.retrying.set(null); if (blocked) this.blocked.set({ id }); });
    });
    this.destroy.onDestroy(() => this.request.update(value => value + 1));
  }

  async openDestination({ id, newWindow }: MachineDestinationRequest): Promise<void> {
    // Recheck the latest snapshot. Removal, sign-out or sleep may have raced the click.
    if (!this.open() || !this.destinations().some(target => target.id === id && target.available)) return;
    const machine = this.machines().find(item => item.id === id);
    if (!machine) return;
    if (!newWindow) this.home();
    await this.openMachine({ machine, newWindow });
  }

  async openMachine(event: MachineOpenEvent): Promise<void> {
    if (event.newWindow) {
      try { await this.connection.newWindow(machineSelection(event.machine.id)); }
      catch { if (!this.destroy.destroyed) this.error.set('A new window could not be opened. Try again.'); }
    } else await this.choose(event.machine.id);
  }

  async choose(id: string): Promise<void> {
    if (this.destroy.destroyed || this.pendingId() === id || !this.machines().some(machine => machine.id === id)) return;
    this.request.update(value => value + 1);
    const request = this.request();
    if (this.workspace()?.id !== id) {
      this.preparedWorkspaceId.set(null);
      // Cancel/reselect can happen before Angular removes the old candidate.
      // Require a fresh paint acknowledgement even if that view is retained.
      this.workspaceGeneration.update(value => value + 1);
    }
    this.error.set(''); this.pendingId.set(id); this.selecting.set(true);
    try {
      const current = this.connection.state();
      if (this.selectedId() !== id || (id === 'local' && current?.localBackend.phase === 'idle')) await this.connection.select(machineSelection(id));
      else if (id === 'local' ? ['failed', 'stopped'].includes(current?.localBackend.phase ?? '') : ['paused', 'disconnected'].includes(current?.environment.connection?.phase ?? 'disconnected')) {
        // The card offers "Allow access": show the macOS setting, and retry in case it is already on.
        if (id !== 'local' && current?.environment.connection?.failure?.action === 'allow-local-network') void this.connection.openLocalNetworkSettings().catch(() => undefined);
        await this.connection.retry();
      }
    } catch {
      if (!this.destroy.destroyed && request === this.request()) { this.pendingId.set(null); this.error.set('This machine could not be opened. Check its connection and try again.'); }
    } finally { if (!this.destroy.destroyed && request === this.request()) this.selecting.set(false); }
  }

  /** Try the machine of the open workspace again. */
  async retry(): Promise<void> {
    const id = this.currentId();
    this.retrying.set(null);
    await this.connection.retry();
    if (!this.destroy.destroyed && this.currentId() === id) this.retrying.set(id);
  }

  workspacePrepared(id: string, generation: number): void {
    if (!this.destroy.destroyed && this.workspace()?.id === id && generation === this.workspaceGeneration()) this.preparedWorkspaceId.set(id);
  }

  home(): void { this.request.update(value => value + 1); this.reached = null; this.direct.set(false); this.pendingId.set(null); this.selecting.set(false); this.open.set(false); }
  async newWindow(): Promise<void> {
    try { await this.connection.newWindow(null); }
    catch { if (!this.destroy.destroyed) this.error.set('A new window could not be opened. Try again.'); }
  }
  async disconnect(): Promise<void> {
    this.home();
    try { await this.connection.disconnect(); }
    catch { if (!this.destroy.destroyed) this.error.set('The connection could not be closed. Try again.'); }
  }
}
