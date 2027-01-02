import { TestBed } from '@angular/core/testing';
import type { EnvironmentSelection, MachineState } from '@elevenex/shared';
import { BackendClientService, BACKEND_API, ELEVENEX_BRIDGE } from '../../backend/backend-client.service';
import { MachineStartupFixture } from '../../../../preview/machine-startup-fixture';
import { MachineConnectionService } from './machine-connection.service';
import { MachineLauncherService } from './machine-launcher.service';
import { MachineActionsService } from './machine-actions.service';
import { SshSetupService } from './ssh-setup.service';
import { machineHomeStatus } from '../machine-home-status';
import { describeUsage, machineCards, presentMachines, remoteEngineSteps, remotePresentation, parseSshDestination } from './machine-presentation';
import { RemoteChallengeDialogComponent } from './remote-challenge-dialog.component';
import { MachineErrorDialogComponent } from './machine-error-dialog.component';
import { SmartAppControlDialogComponent } from './smart-app-control-dialog.component';

async function flush(): Promise<void> { await Promise.resolve(); await Promise.resolve(); TestBed.tick(); }
/** A window that opens on Home, unless it is about the first run. */
function setup(firstRun = false, lastMachine: EnvironmentSelection | null = null) {
  TestBed.configureTestingModule({ providers: [MachineStartupFixture, MachineConnectionService, MachineLauncherService, MachineActionsService, SshSetupService, BackendClientService, { provide: BACKEND_API, useExisting: ELEVENEX_BRIDGE }, { provide: ELEVENEX_BRIDGE, useExisting: MachineStartupFixture }] });
  TestBed.inject(MachineStartupFixture).reset(!firstRun, lastMachine);
  return { platform: TestBed.inject(MachineStartupFixture), connection: TestBed.inject(MachineConnectionService), launcher: TestBed.inject(MachineLauncherService) };
}

describe('Production machine application', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => { TestBed.resetTestingModule(); vi.useRealTimers(); });

  it('does not open online peers until selected, and cancels a pending launch if access is revoked', async () => {
    const { platform, launcher } = setup();
    const select = vi.spyOn(platform, 'selectEnvironment');
    platform.previewConnect({ phase: 'online', devices: [{ id: 'mac', name: 'Studio', host: 'desktop', local: false, online: true, pending: false, code: 'D82A-2331-4B61-91CD' }] });
    await flush();
    expect(launcher.machines()[1]).toMatchObject({ conn: 'idle', kind: 'peer', last: 'Online' });
    expect(select).not.toHaveBeenCalled();
    await launcher.choose('mac'); await flush();
    expect(select).toHaveBeenCalledExactlyOnceWith({ kind: 'remote', hostId: 'mac' });
    expect(launcher.workspace()?.busy?.step).toBe('Connecting securely');
    platform.ready(); launcher.workspacePrepared('mac', launcher.workspaceGeneration()); await flush();
    platform.previewConnect({ phase: 'signed-out', devices: [] });
    await flush(); await vi.advanceTimersByTimeAsync(500); await flush();
    expect(launcher.pendingId()).toBeNull();
    expect(launcher.open()).toBe(false);
    expect(launcher.workspace()).toBeNull();
  });

  it('keeps the local workspace private while connecting to an independently shared server without SSH', async () => {
    const { platform, launcher } = setup();
    const local = { id: 'viewer', local: true, name: 'Studio', online: false, pending: false, code: 'BD43-2815-B48D-AB34' };
    const server = { ...local, id: 'linux', local: false, name: 'Linux', host: 'server' as const, online: true };
    const viewer = { ...server, id: 'guest', host: null, name: 'Mobile' };
    const account = { phase: 'online', account: 'github:42', devices: [local, server, viewer] } as const;
    platform.previewConnect(account);
    await flush();
    await launcher.choose('local');
    launcher.workspacePrepared('local', launcher.workspaceGeneration());
    platform.ready(); await flush(); await vi.advanceTimersByTimeAsync(500); await flush();
    expect(launcher.machines().map(machine => machine.id)).toEqual(['local', 'linux']);
    expect(launcher.machines()[1]?.connect?.server).toBe(true);
    expect(launcher.destinations()).toEqual([{ id: 'linux', name: 'Linux', kind: 'server', available: true }]);
    await launcher.openDestination({ id: 'linux', newWindow: false });
    launcher.workspacePrepared('linux', launcher.workspaceGeneration());
    platform.ready(); await flush(); await vi.advanceTimersByTimeAsync(500); await flush();
    expect(launcher.currentId()).toBe('linux');
    await platform.connectAction({ kind: 'set-sharing', id: local.id, enabled: true });
    await platform.connectAction({ kind: 'set-sharing', id: local.id, enabled: false });
    await flush();
    expect(launcher.open()).toBe(true);
    expect(launcher.currentId()).toBe('linux');
    platform.previewConnect({ ...account, devices: [local, { ...server, host: null }] });
    await flush();
    expect(launcher.open()).toBe(false);
  });

  it('offers approved routes once and switches only available destinations on explicit intent', async () => {
    const { platform, launcher } = setup();
    const host = await platform.saveRemoteHost({ name: 'Server', host: 'dev' });
    const pc = { id: 'pc', name: 'Studio', host: 'desktop' as const, local: false, pending: false, online: true, code: 'D82A-2331-4B61-91CD' };
    const server = { ...pc, id: 'server', name: 'Build server', host: 'server' as const, code: 'D82A-2331-4B61-71DE' };
    const devices = [
      { ...pc, local: true, id: 'me' }, pc,
      { ...pc, id: 'pending', pending: true },
      { ...pc, id: 'trusted-viewer', host: null },
      { ...pc, id: 'sleep', online: false, code: 'ABCD-1234-EF12-9988' }, server,
    ];
    platform.previewConnect({ phase: 'online', devices, enrollment: { id: host.id, code: server.code } });
    await platform.connectAction({ kind: 'approve', id: server.id, code: server.code });
    await flush();
    await launcher.choose('local');
    launcher.workspacePrepared('local', launcher.workspaceGeneration());
    platform.ready(); await flush(); await vi.advanceTimersByTimeAsync(500); await flush();
    const select = vi.spyOn(platform, 'selectEnvironment');
    expect(launcher.destinations()).toEqual([
      { id: 'pc', name: 'Studio · 91CD', kind: 'computer', available: true },
      { id: 'sleep', name: 'Studio · 9988', kind: 'computer', available: false },
      { id: 'server', name: 'Build server', kind: 'server', available: true },
    ]);
    await launcher.openDestination({ id: 'sleep', newWindow: false });
    await launcher.openDestination({ id: 'pending', newWindow: true });
    await launcher.openDestination({ id: 'pc', newWindow: true });
    expect(platform.windows).toEqual([{ kind: 'remote', hostId: 'pc' }]);
    expect(launcher.open()).toBe(true);
    expect(select).not.toHaveBeenCalled();
    await launcher.openDestination({ id: 'server', newWindow: false });
    expect(select).toHaveBeenCalledExactlyOnceWith({ kind: 'remote', hostId: 'server' });
    expect(launcher.open()).toBe(false);
    expect(launcher.pendingId()).toBe('server');
    launcher.workspacePrepared('server', launcher.workspaceGeneration());
    platform.ready(); await flush(); await vi.advanceTimersByTimeAsync(500); await flush();
    expect(launcher.currentId()).toBe('server');
    expect(launcher.destinations().map(item => item.id)).toEqual(['local', 'pc', 'sleep']);
    platform.previewConnect({ phase: 'offline', devices });
    await launcher.openDestination({ id: 'pc', newWindow: true });
    platform.previewConnect({ phase: 'online', devices: [server] });
    await launcher.openDestination({ id: 'pc', newWindow: false });
    expect(platform.windows).toHaveLength(1);
    expect(launcher.open()).toBe(true);
    await launcher.openDestination({ id: 'local', newWindow: false });
    expect(select).toHaveBeenLastCalledWith({ kind: 'local' });
  });

  it('keeps one linked card in the same position while preserving both SSH and Connect routes', async () => {
    const { platform } = setup();
    const host = await platform.saveRemoteHost({ name: 'dev', host: 'dev' });
    await platform.selectEnvironment({ kind: 'remote', hostId: host.id });
    platform.ready(); platform.allowEnrollment();
    const state = { ...await platform.machineState(), connect: { phase: 'online', devices: [] } } as const;
    expect(presentMachines(state, 'Local')[1]?.canEnroll).toBe(true);
    const peer = { name: 'dev', id: 'peer', host: 'connect.invalid', connect: { online: true } };
    const other = { name: 'Other', id: 'other', host: 'other' };
    const machines = presentMachines({ ...state, hosts: [{ ...host, linkedDevice: peer.id }, other, peer] }, 'Local');
    const cards = machineCards(machines, null);
    expect(cards.map(machine => machine.id)).toEqual(['local', host.id, other.id]);
    expect(cards[1]).toMatchObject({ alternateId: peer.id, canEnroll: false, linkedOnline: true });
    expect(machineCards(machines, peer.id)[1]).toMatchObject({ id: peer.id, alternateId: host.id });
    expect(machineCards(machines.map(machine => machine.id === peer.id ? { ...machine, windows: 1 } : machine), null)[1]?.id).toBe(peer.id);
    const idle = machines.map(machine => machine.id === host.id ? { ...machine, conn: 'idle' as const, windows: 0 } : machine);
    expect(machineCards(idle, null)[1]).toMatchObject({ id: peer.id, alternateId: host.id });
    expect(machineCards(idle, host.id)[1]).toMatchObject({ id: host.id, alternateId: peer.id });
    expect(machineCards(idle.map(machine => machine.id === peer.id ? { ...machine, connect: { online: false } } : machine), null)[1]?.id).toBe(peer.id);
    const separate = presentMachines({ ...state, hosts: [host, peer] }, 'Local');
    expect(machineCards(separate, null)).toHaveLength(3);
  });

  it('opens this computer by itself on the first run of the app, and leads Home when somebody asks', async () => {
    const { platform, launcher } = setup(true);
    const select = vi.spyOn(platform, 'selectEnvironment');
    platform.setLocal({ phase: 'idle', version: null });
    await flush();
    expect(select).toHaveBeenCalledExactlyOnceWith({ kind: 'local' });
    expect(launcher.pendingId()).toBe('local');
    expect(launcher.direct()).toBe(true);
    launcher.workspacePrepared('local', launcher.workspaceGeneration()); await flush();
    // Writing can begin while the engine still starts.
    expect(launcher.open()).toBe(true); expect(launcher.pendingId()).toBe('local');
    expect((await platform.machineState()).hasOpenedMachine).toBe(false);
    platform.ready(); await flush();
    expect(launcher.pendingId()).toBeNull();
    expect((await platform.machineState()).hasOpenedMachine).toBe(true);
    launcher.home(); await flush();
    expect(launcher.open()).toBe(false); expect(launcher.direct()).toBe(false); expect(launcher.pendingId()).toBeNull();
  });

  it('goes on with this computer when it was the last one, and only puts a server in front', async () => {
    const begin = async (lastMachine: EnvironmentSelection | null) => {
      TestBed.resetTestingModule();
      const { platform, launcher } = setup(false, lastMachine), select = vi.spyOn(platform, 'selectEnvironment');
      await flush();
      return { launcher, select };
    };
    const own = await begin({ kind: 'local' });
    expect([own.launcher.pendingId(), own.launcher.direct(), own.launcher.suggested()]).toEqual(['local', true, null]);
    // A server can ask for a password, so only somebody's Enter opens it.
    const server = await begin({ kind: 'remote', hostId: 'dev' });
    expect([server.launcher.pendingId(), server.launcher.open(), server.launcher.suggested()]).toEqual([null, false, 'dev']);
    expect(server.select).not.toHaveBeenCalled();
    // A window that joins others says nothing of the last machine.
    const another = await begin(null);
    expect([another.launcher.pendingId(), another.launcher.suggested()]).toEqual([null, null]);
  });

  it('comes back to the machine it was on when the window is reloaded, and only then', async () => {
    sessionStorage.setItem('elevenex.machine.open', 'local');
    const { launcher } = setup(); await flush();
    expect(launcher.pendingId()).toBeNull();
    TestBed.resetTestingModule();
    const page = vi.spyOn(performance, 'getEntriesByType').mockReturnValue([{ type: 'reload' } as unknown as PerformanceEntry]);
    sessionStorage.setItem('elevenex.machine.open', 'local');
    const again = setup().launcher; await flush();
    expect([again.pendingId(), again.direct()]).toEqual(['local', true]);
    again.workspacePrepared('local', again.workspaceGeneration()); await flush();
    expect(sessionStorage.getItem('elevenex.machine.open')).toBe('local');
    again.home(); await flush();
    expect(sessionStorage.getItem('elevenex.machine.open')).toBeNull();
    page.mockRestore();
  });

  it('opens again when it is picked between leaving and the next render, ready or not', async () => {
    const { platform, launcher } = setup(); await flush();
    await launcher.choose('local'); launcher.workspacePrepared('local', launcher.workspaceGeneration()); await flush();
    expect(launcher.open()).toBe(true); expect(launcher.pendingId()).toBe('local');
    for (const ready of [false, true]) {
      if (ready) { platform.ready(); await flush(); }
      launcher.home(); await launcher.choose('local'); await flush();
      expect(launcher.open()).toBe(true); expect(launcher.pendingId()).toBe(ready ? null : 'local');
    }
  });

  it('stays in the open view with its failure, and tries again from there', async () => {
    const { platform, launcher } = setup(true); await flush();
    launcher.workspacePrepared('local', launcher.workspaceGeneration()); await flush();
    platform.fail(); await flush();
    expect(launcher.open()).toBe(true); expect(launcher.pendingId()).toBeNull();
    expect(launcher.current()?.error?.step).toContain('download was interrupted');
    await launcher.retry(); await flush(); platform.ready(); await flush();
    expect(launcher.open()).toBe(true);
    expect((await platform.machineState()).hasOpenedMachine).toBe(true);
  });

  it('leaves the local engine idle on Home until its card is chosen', async () => {
    const { platform, launcher } = setup();
    const select = vi.spyOn(platform, 'selectEnvironment');
    platform.setLocal({ phase: 'idle', version: null });
    await flush();
    expect(launcher.machines()[0]?.busy).toBeUndefined();
    expect(select).not.toHaveBeenCalled();
    await launcher.choose('local');
    expect(select).toHaveBeenCalledExactlyOnceWith({ kind: 'local' });
  });

  it('opens retained error details without retrying and ignores a stale error menu after recovery', async () => {
    const { platform } = setup(), actions = TestBed.inject(MachineActionsService); await flush();
    const message = 'Backend stopped during startup (1).\n\nstderr:\nCould not load better-sqlite3';
    platform.setLocal({ phase: 'failed', version: null, message }); await flush();
    const retry = vi.spyOn(platform, 'retryBackend');
    const event = { machine: actions.machines()[0]!, card: document.createElement('button'), x: 0, y: 0, fromButton: true };
    await actions.act({ event, action: 'details' });
    expect(actions.detailsOpen()).toBe(true); expect(actions.details()?.message).toBe(message);
    platform.ready(); await flush(); actions.detailsOpen.set(false);
    expect(actions.details()?.message).toBe(message);
    await actions.act({ event, action: 'details' });
    expect(actions.detailsOpen()).toBe(false); expect(retry).not.toHaveBeenCalled();
  });

  it('renders diagnostics as selectable text without interpreting HTML and disables Close during exit', () => {
    const fixture = TestBed.createComponent(MachineErrorDialogComponent), close = vi.fn();
    const message = '<img src=x onerror=alert(1)>\nBackend failed';
    fixture.componentRef.setInput('name', 'This Mac'); fixture.componentRef.setInput('message', message);
    fixture.componentInstance.closed.subscribe(close); fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('pre').textContent).toBe(message);
    expect(fixture.nativeElement.querySelector('img')).toBeNull();
    fixture.nativeElement.querySelector('button').click(); expect(close).toHaveBeenCalledOnce();
    fixture.componentRef.setInput('active', false); fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('button').disabled).toBe(true);
  });

  for (const fromMenu of [false, true]) it(`goes back Home when a first connection is ended ${fromMenu ? 'through its menu' : 'by another window'}`, async () => {
    const { platform, launcher, connection } = setup(), actions = TestBed.inject(MachineActionsService); await flush();
    const host = await connection.addHost({ name: 'Dev', host: 'dev' });
    await launcher.choose(host.id); launcher.workspacePrepared(host.id, launcher.workspaceGeneration()); await flush();
    expect(launcher.pendingId()).toBe(host.id); expect(launcher.open()).toBe(true);
    if (fromMenu) await actions.act({ action: 'disconnect', event: { machine: actions.machines().find(machine => machine.id === host.id)!, card: document.createElement('button'), x: 0, y: 0, fromButton: true } });
    else await platform.disconnectRemote();
    await flush(); await vi.advanceTimersByTimeAsync(1000); await flush();
    expect(launcher.pendingId()).toBeNull(); expect(launcher.open()).toBe(false); expect(launcher.error()).toBe('');
    await launcher.choose(host.id); await flush(); expect(launcher.pendingId()).toBe(host.id);
  });

  it('edits appearance without connecting, checks a changed host on Home, removes and restores its original identity', async () => {
    const { platform, launcher, connection } = setup(), actions = TestBed.inject(MachineActionsService); await flush();
    const host = await connection.addHost({ name: 'Dev', host: 'dev', identityFile: '/fixture/saved-key' }); await flush();
    const openEditor = async () => {
      const machine = actions.machines().find(machine => machine.id === host.id)!;
      await actions.act({ action: 'edit', event: { machine, card: document.createElement('button'), x: 0, y: 0, fromButton: true } });
    };
    await openEditor();
    const select = vi.spyOn(platform, 'selectEnvironment');
    await actions.save({ name: 'Build', hue: 'rose', host: 'dev' }); await flush();
    expect(select).not.toHaveBeenCalled(); expect((await platform.machineState()).hosts[0]?.identityFile).toBe('/fixture/saved-key');
    expect(actions.machines().find(machine => machine.id === host.id)?.hue).toBe('rose');
    await openEditor(); await actions.save({ name: 'Build', hue: 'rose', host: 'build', port: 2200 }); await flush();
    expect(select).toHaveBeenCalledOnce(); expect(launcher.pendingId()).toBeNull(); expect(launcher.open()).toBe(false);
    expect(actions.machines().find(machine => machine.id === host.id)?.busy).toBeDefined();
    const machine = actions.machines().find(machine => machine.id === host.id)!;
    await actions.act({ action: 'remove', event: { machine, card: document.createElement('button'), x: 0, y: 0, fromButton: false } });
    expect(actions.editOpen()).toBe(true); await actions.removeDraft(); await flush();
    expect(actions.machines().some(machine => machine.id === host.id)).toBe(false);
    const token = actions.notices()[0]!.id;
    const undo = actions.undo(token); actions.dismiss(token); await undo; await flush();
    expect(actions.machines()[1]?.id).toBe(host.id); expect(actions.machines()[1]?.conn).toBe('idle'); expect(actions.notices()).toEqual([]);
  });

  it('rolls a failed optimistic removal back and retains the edit draft after a rejected save', async () => {
    const { platform, connection } = setup(), actions = TestBed.inject(MachineActionsService); await flush();
    const host = await connection.addHost({ name: 'Dev', host: 'dev' }); await flush();
    const event = { machine: actions.machines().find(machine => machine.id === host.id)!, card: document.createElement('button'), x: 0, y: 0, fromButton: true };
    vi.spyOn(platform, 'removeMachine').mockRejectedValue(new Error('Write failed'));
    await actions.act({ event, action: 'remove' }); await flush();
    expect(actions.machines().some(machine => machine.id === host.id)).toBe(true); expect(actions.notices()).toEqual([]);
    await actions.act({ event, action: 'edit' }); vi.spyOn(platform, 'editMachine').mockRejectedValue(new Error('Write failed'));
    await actions.save({ name: 'Changed', hue: 'pine', host: 'dev' }); await flush();
    expect(actions.editOpen()).toBe(true); expect(actions.error()).not.toBe(''); expect(actions.saving()).toBe(false);
  });

  it('does not let a bootstrap read replace a newer lifecycle event, and unsubscribes on disposal', async () => {
    TestBed.configureTestingModule({ providers: [MachineStartupFixture, MachineConnectionService, { provide: BACKEND_API, useExisting: ELEVENEX_BRIDGE }, { provide: ELEVENEX_BRIDGE, useExisting: MachineStartupFixture }] });
    const platform = TestBed.inject(MachineStartupFixture);
    const initial = await platform.machineState();
    let resolve!: (state: MachineState) => void;
    vi.spyOn(platform, 'machineState').mockImplementation(() => new Promise(done => { resolve = done; }));
    const stop = vi.fn(); const subscribe = platform.onMachineStateChanged;
    vi.spyOn(platform, 'onMachineStateChanged').mockImplementation(listener => { const unsubscribe = subscribe(listener); return () => { stop(); unsubscribe(); }; });
    const connection = TestBed.inject(MachineConnectionService);
    platform.ready(); resolve(initial); await flush();
    expect(connection.state()?.localBackend.phase).toBe('ready');
    TestBed.resetTestingModule(); platform.fail();
    expect(stop).toHaveBeenCalledOnce(); expect(connection.state()?.localBackend.phase).toBe('ready');
  });

  it('opens before the machine is ready, persists only once it is and returns to the same Home', async () => {
    const { platform, launcher } = setup(true); await flush(); launcher.home(); await flush();
    await launcher.choose('local'); await flush();
    launcher.workspacePrepared('local', launcher.workspaceGeneration());
    expect(launcher.firstRun()).toBe(true); expect(launcher.open()).toBe(false);
    await flush(); await launcher.choose('local'); // Repeated clicks coalesce.
    expect(launcher.open()).toBe(true); expect(launcher.pendingId()).toBe('local'); expect(launcher.firstRun()).toBe(true);
    platform.ready(); await flush();
    expect(launcher.pendingId()).toBeNull(); expect(launcher.open()).toBe(true); expect(launcher.firstRun()).toBe(false);
    expect((await platform.machineState()).hasOpenedMachine).toBe(true);
    launcher.home(); await flush();
    expect(launcher.open()).toBe(false); expect(launcher.machines()[0]?.conn).toBe('live');
  });

  it('cancels pending opening on navigation, failure and destruction', async () => {
    const { platform, launcher } = setup(true); await flush(); launcher.home();
    await launcher.choose('local'); launcher.home(); platform.ready(); await flush();
    await vi.advanceTimersByTimeAsync(1000); expect(launcher.open()).toBe(false);
    platform.setLocal({ phase: 'starting', version: null }); await launcher.choose('local'); await flush();
    platform.fail(); await flush(); expect(launcher.pendingId()).toBeNull();
    platform.setLocal({ phase: 'starting', version: null }); await launcher.choose('local'); launcher.workspacePrepared('local', launcher.workspaceGeneration());
    TestBed.resetTestingModule(); platform.ready(); await vi.advanceTimersByTimeAsync(1000);
    expect(launcher.open()).toBe(false); expect((await platform.machineState()).hasOpenedMachine).toBe(false);
  });

  it('lets the last selection win and opens a separate window without changing this one', async () => {
    const { platform, launcher, connection } = setup(); await flush();
    const host = await connection.addHost({ name: 'Dev', host: 'dev' });
    await launcher.choose('local'); launcher.workspacePrepared('local', launcher.workspaceGeneration());
    await launcher.choose(host.id); await flush();
    await vi.advanceTimersByTimeAsync(500); expect(launcher.open()).toBe(false);
    platform.ready(); await flush();
    await launcher.choose('local'); launcher.workspacePrepared('local', launcher.workspaceGeneration()); await flush(); await vi.advanceTimersByTimeAsync(500); await flush();
    expect(launcher.currentId()).toBe('local'); expect(launcher.open()).toBe(true);
    const remote = launcher.machines().find(machine => machine.id === host.id);
    expect(remote).toBeDefined();
    if (remote) await launcher.openMachine({ machine: remote, newWindow: true });
    expect(platform.windows).toEqual([{ kind: 'remote', hostId: host.id }]);
    expect(launcher.currentId()).toBe('local'); expect((await platform.machineState()).environment.selection.kind).toBe('local');
  });

  it('does not connect a server after its add dialog was cancelled during persistence', async () => {
    const { platform } = setup(); const ssh = TestBed.inject(SshSetupService); await flush();
    let resolve!: (host: { id: string; name: string; host: string }) => void;
    vi.spyOn(platform, 'saveRemoteHost').mockImplementation(() => new Promise(done => { resolve = done; }));
    const select = vi.spyOn(platform, 'selectEnvironment');
    ssh.begin(document.createElement('button')); ssh.pick('dev-box');
    const connecting = ssh.connect(); ssh.cancel();
    resolve({ id: 'saved', name: 'dev-box', host: 'dev-box' }); await connecting; await flush();
    expect(select).not.toHaveBeenCalled(); expect(ssh.open()).toBe(false);
  });

  it('shows on Home why the engine did not start, and clears it on retry', async () => {
    const { platform, launcher } = setup(); await flush();
    expect(launcher.machines()[0]?.busy).toBeDefined();
    platform.fail(); await flush();
    expect(machineHomeStatus(launcher.machines())?.text).toBe("Couldn't download the engine");
    expect(machineHomeStatus(launcher.machines())?.tone).toBe('warn');
    await launcher.choose('local'); await flush();
    expect(launcher.machines()[0]?.error).toBeUndefined();
    expect(launcher.machines()[0]?.busy).toBeDefined();
  });

  it('reserves danger for host trust failures while keeping the island amber', async () => {
    const { platform, connection } = setup(); await flush();
    const host = await connection.addHost({ name: 'dev-box', host: 'dev-box' }); await connection.select({ kind: 'remote', hostId: host.id });
    const status = (await platform.machineState()).environment.connection!;
    const machine = { id: host.id, name: 'dev-box', kind: 'ssh' as const, ...remotePresentation({ ...status, phase: 'paused', progress: { receivedBytes: 38, totalBytes: 100 }, failure: { stage: 'authentication', code: 'host-trust', message: 'The host key changed', action: 'verify-host', transient: false } }) };
    expect(machine.error).toEqual({ step: 'The host key changed', tone: 'danger', progress: .38, action: 'Review the key' });
    expect(machineHomeStatus([machine])?.tone).toBe('warn');
  });

  it('describes a slow SSH sign-in as a possibility while it continues', async () => {
    const { platform, connection } = setup(); await flush();
    const host = await connection.addHost({ name: 'dev-box', host: 'dev-box' }); await connection.select({ kind: 'remote', hostId: host.id });
    const status = (await platform.machineState()).environment.connection!;
    expect(remotePresentation({ ...status, phase: 'recovering', stage: 'authentication', slowSignIn: true })).toEqual({ conn: 'idle', busy: { step: 'Still signing in', meta: 'a key prompt may be waiting', progress: undefined } });
    expect(remotePresentation({ ...status, phase: 'recovering', stage: 'authentication' }).busy).toEqual({ step: 'Reconnecting', progress: undefined });
  });

  it('keeps a stalled connection open and says that it is slow', async () => {
    const { platform, connection } = setup(); await flush();
    const host = await connection.addHost({ name: 'dev-box', host: 'dev-box' }); await connection.select({ kind: 'remote', hostId: host.id });
    const status = (await platform.machineState()).environment.connection!;
    expect(remotePresentation({ ...status, phase: 'ready', transport: 'unresponsive' })).toEqual({ conn: 'live', status: 'Slow connection' });
    expect(remotePresentation({ ...status, phase: 'ready', transport: 'healthy' }).status).toBe('Ready to work');
  });

  it('says why it is reconnecting instead of only "Reconnecting"', async () => {
    const { platform, connection } = setup(); await flush();
    const host = await connection.addHost({ name: 'dev-box', host: 'dev-box' }); await connection.select({ kind: 'remote', hostId: host.id });
    const status = (await platform.machineState()).environment.connection!;
    const failure = { stage: 'authentication', code: 'unavailable', message: 'This computer can’t reach the server. Check that it is on.', action: 'retry', transient: true } as const;
    expect(remotePresentation({ ...status, phase: 'recovering', stage: 'authentication', failure }).busy).toEqual({ step: 'Reconnecting', meta: 'This computer can’t reach the server', retrying: true, progress: undefined });
  });

  it('turns a macOS Local Network block into one "Allow access" action that opens the setting and retries', async () => {
    const { platform, launcher, connection } = setup(); await flush();
    const host = await connection.addHost({ name: 'dev-box', host: '192.168.0.10' }); await connection.select({ kind: 'remote', hostId: host.id });
    platform.blockLocalNetwork(); await flush();
    const blocked = launcher.machines().find(machine => machine.id === host.id)!;
    expect(blocked.error).toMatchObject({ step: 'macOS is blocking local network access for Elevenex Desktop', action: 'Allow access' });
    const retry = vi.spyOn(platform, 'retryRemote');
    await launcher.choose(host.id); await flush();
    expect(platform.localNetworkSettingsOpened).toBe(1); expect(retry).toHaveBeenCalledOnce();
    expect(launcher.error()).toBe('');
  });

  it('reviews Smart App Control before retrying and retires the command when the server recovers', async () => {
    const { platform, launcher, connection } = setup(), actions = TestBed.inject(MachineActionsService);
    await flush();
    const host = await connection.addHost({ name: 'Builder', host: 'win' });
    await launcher.choose(host.id);
    platform.blockSmartAppControl(); await flush();
    const machine = actions.machines().find(item => item.id === host.id)!;
    expect(machine.error?.action).toBe('Review');
    expect(machineHomeStatus(actions.machines())?.icon).toBe('shield');
    const retry = vi.spyOn(platform, 'retryRemote');
    // Whoever asked for the machine sees it at once, and again from its card.
    expect(actions.detailsOpen()).toBe(true);
    actions.detailsOpen.set(false); await flush();
    expect(actions.detailsOpen()).toBe(false);
    actions.openCard({ machine, newWindow: false });
    expect(actions.detailsOpen()).toBe(true);
    expect(actions.details()?.blocked?.address).toBe('win');
    expect(retry).not.toHaveBeenCalled();
    platform.ready(); await flush();
    expect(actions.detailsOpen()).toBe(false);
    actions.retryBlocked();
    expect(retry).not.toHaveBeenCalled();
    platform.blockSmartAppControl(); await flush();
    actions.showDetails(host.id);
    actions.retryBlocked(); await flush();
    expect(retry).toHaveBeenCalledOnce();
    expect(actions.detailsOpen()).toBe(false);
    for (let step = 0; step < 4; step++) await flush();
    platform.blockSmartAppControl(); await flush();
    expect(actions.detailsOpen()).toBe(true);
  });

  it('interrupts nobody when Smart App Control blocks a lost machine, but answers a retry from its workspace', async () => {
    const { platform, launcher, connection } = setup(), actions = TestBed.inject(MachineActionsService);
    await flush();
    const host = await connection.addHost({ name: 'Builder', host: 'win' });
    await launcher.choose(host.id);
    launcher.pendingId.set(null); launcher.currentId.set(host.id); launcher.open.set(true);
    platform.ready(); await flush();
    platform.blockSmartAppControl(); await flush();
    expect(launcher.current()?.error?.smartAppControl).toBe(true);
    expect(actions.detailsOpen()).toBe(false);
    await launcher.retry(); await flush();
    expect(actions.detailsOpen()).toBe(false);
    platform.blockSmartAppControl(); await flush();
    expect(actions.detailsOpen()).toBe(true);
    // Another problem has its own words.
    actions.detailsOpen.set(false); await launcher.retry(); await flush();
    platform.ready(); await flush();
    platform.blockSmartAppControl(); await flush();
    expect(actions.detailsOpen()).toBe(false);
  });

  it('copies only the reviewed command, keeps SSH data out and recovers from clipboard errors', async () => {
    const { platform } = setup();
    const copy = vi.spyOn(platform, 'writeClipboardText').mockRejectedValueOnce(new Error('Busy')).mockResolvedValue(undefined);
    const fixture = TestBed.createComponent(SmartAppControlDialogComponent);
    fixture.componentRef.setInput('address', 'untrusted-host');
    fixture.componentRef.setInput('active', true);
    fixture.detectChanges();
    const dialog: HTMLElement = fixture.nativeElement;
    expect(dialog.querySelector('details')?.open).toBe(false);
    expect(copy).not.toHaveBeenCalled();
    dialog.querySelector('summary')!.click();
    const button = dialog.querySelector('button')!;
    button.click(); await flush();
    expect(dialog.querySelector('[role=alert]')?.textContent).toContain('manually');
    button.click(); await flush();
    expect(button.textContent).toContain('Copied');
    expect(dialog.querySelector('[role=alert]')).toBeNull();
    const text = copy.mock.calls[1]![0];
    expect(text).toBe(dialog.querySelector('pre')?.textContent);
    expect(text).not.toContain('untrusted-host');
    expect(text).toContain('SSH_CONNECTION');
    expect(text).toContain('Read-Host');
    fixture.componentRef.setInput('active', false); fixture.detectChanges();
    button.click();
    expect(copy).toHaveBeenCalledTimes(2);
  });

  it('keeps a failed server actionable after another machine is selected, until it retries', async () => {
    const { platform, launcher, connection } = setup(); await flush();
    const host = await connection.addHost({ name: 'dev-box', host: 'dev-box' });
    await launcher.choose(host.id); platform.fail(); await flush();
    expect(launcher.machines().find(machine => machine.id === host.id)?.error).toBeDefined();
    await launcher.choose('local'); await flush();
    expect(launcher.machines().find(machine => machine.id === host.id)?.error?.step).toBe('Sign-in was refused');
    await launcher.choose(host.id); await flush();
    const machine = launcher.machines().find(machine => machine.id === host.id);
    expect(machine?.error).toBeUndefined(); expect(machine?.busy).toBeDefined();
  });

  it('says when a Windows server has no screen for apps, and restarts it only once somebody is signed in', async () => {
    const { platform, launcher, connection } = setup(); await flush();
    const host = await connection.addHost({ name: 'Gaming PC', host: 'pc' });
    await launcher.choose(host.id); platform.ready('background'); await flush();
    const background = launcher.machines().find(machine => machine.id === host.id)!;
    expect(background.backgroundSession).toBe(true); expect(background.status).toContain('Windows sign-in');
    const signedOut = connection.useDesktopSession(host.id); await vi.advanceTimersByTimeAsync(600);
    expect(await signedOut).toBe('signed-out');
    platform.desktopSignedIn = true;
    const switching = connection.useDesktopSession(host.id); await vi.advanceTimersByTimeAsync(600);
    expect(await switching).toBe('switching'); await connection.refresh(); await flush();
    expect(launcher.machines().find(machine => machine.id === host.id)!.backgroundSession).toBeUndefined();
  });

  it('shows the upload of the engine as its own step', async () => {
    const { platform, launcher, connection } = setup(); await flush();
    const host = await connection.addHost({ name: 'Offline box', host: 'offline' });
    const remote = () => connection.state()!.environment.connection!;
    await launcher.choose(host.id); platform.transferEngine('download', 0.5); await flush();
    expect(remoteEngineSteps(remote()).map(step => step.id)).toEqual(['download', 'installation', 'runtime', 'application']);
    platform.transferEngine('upload', 0.25); await flush();
    expect(launcher.machines().find(machine => machine.id === host.id)!.busy).toMatchObject({ step: 'Uploading the engine', progress: 0.25 });
    expect(remoteEngineSteps(remote()).map(step => [step.id, step.state, step.progress])).toEqual([
      ['download', 'done', undefined], ['upload', 'active', 0.25], ['installation', 'todo', undefined], ['runtime', 'todo', undefined], ['application', 'todo', undefined]]);
  });

  it('says what an update of the engine would interrupt', () => {
    const usage = { desktops: 0, agents: 0, terminals: 0, apps: 0 };
    expect(describeUsage({ ...usage, desktops: 1 }).now).toMatch(/^Another computer is connected\. The update starts by itself/);
    expect(describeUsage({ ...usage, terminals: 1 }).now).toMatch(/^One terminal is running\. /);
    expect(describeUsage({ ...usage, desktops: 2, agents: 2, terminals: 1 }).now).toMatch(/^2 other computers are connected, and 2 agents and one terminal are running\. /);
    expect(describeUsage(usage).now).toMatch(/^It is about to be free\. /);
    // Nobody can wait for that one, and it cannot say what it does.
    expect(describeUsage({ ...usage, earlier: true }).now).toContain('does not stop by itself');
  });

  it('accepts explicit SSH destinations and rejects command syntax and invalid ports', () => {
    expect(parseSshDestination('leo@dev-box:2222')).toEqual({ name: 'leo@dev-box:2222', host: 'dev-box', user: 'leo', port: 2222 });
    expect(parseSshDestination('dev')).toEqual({ name: 'dev', host: 'dev' });
    for (const value of ['dev:0', 'dev:65536', '-oProxyCommand=evil', 'dev;touch x', '$(whoami)', 'host\ncommand']) expect(parseSshDestination(value)).toBeNull();
  });

  it('can cancel and immediately reselect the same ready machine before the next render', async () => {
    const { platform, launcher } = setup(); await flush();
    await launcher.choose('local'); platform.ready(); await flush();
    launcher.home(); await launcher.choose('local'); await flush();
    launcher.workspacePrepared('local', launcher.workspaceGeneration()); await flush();
    await vi.advanceTimersByTimeAsync(500); await flush();
    expect(launcher.open()).toBe(true); expect(launcher.currentId()).toBe('local');
  });

  it('waits for a painted workspace even on a ready machine and rejects a superseded preparation', async () => {
    const { platform, launcher, connection } = setup(); await flush();
    platform.ready(); await flush();
    await launcher.choose('local'); await flush();
    expect(launcher.workspace()?.id).toBe('local');
    await vi.advanceTimersByTimeAsync(1000);
    expect(launcher.open()).toBe(false);
    const oldGeneration = launcher.workspaceGeneration();
    const host = await connection.addHost({ name: 'Dev', host: 'dev' });
    await launcher.choose(host.id); platform.ready(); await flush();
    launcher.workspacePrepared('local', launcher.workspaceGeneration()); await flush();
    launcher.workspacePrepared(host.id, oldGeneration); await flush();
    await vi.advanceTimersByTimeAsync(1000); expect(launcher.open()).toBe(false);
    launcher.workspacePrepared(host.id, launcher.workspaceGeneration()); await flush();
    launcher.home();
    await vi.advanceTimersByTimeAsync(1000); expect(launcher.open()).toBe(false);
    await launcher.choose(host.id); launcher.workspacePrepared(host.id, launcher.workspaceGeneration()); await flush();
    await vi.advanceTimersByTimeAsync(500); await flush();
    expect(launcher.open()).toBe(true); expect(launcher.currentId()).toBe(host.id);
  });

  it('omits redundant credential instructions but retains specific server context accessibly', () => {
    const fixture = TestBed.createComponent(RemoteChallengeDialogComponent);
    const challenge = { id: 'credential', kind: 'credential', prompt: 'Enter the passphrase for your SSH key:', expiresAt: Date.now() + 1000 };
    fixture.componentRef.setInput('machineName', 'Dev'); fixture.componentRef.setInput('challenge', challenge); fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    expect(root.querySelector('label')?.textContent?.trim()).toBe('Passphrase');
    expect(root.querySelector('.prompt')).toBeNull();
    expect(root.querySelector('input')?.hasAttribute('aria-describedby')).toBe(false);
    const prompt = 'Enter passphrase for key /Users/leo/.ssh/work:';
    fixture.componentRef.setInput('challenge', { ...challenge, prompt }); fixture.detectChanges();
    expect(root.querySelector('.prompt')?.textContent).toBe(prompt);
    expect(root.querySelector('input')?.getAttribute('aria-describedby')).toBe('remote-challenge-prompt');
  });

  it('clears a credential after submitting, rejects expired prompts and renders no raw HTML', async () => {
    const fixture = TestBed.createComponent(RemoteChallengeDialogComponent);
    const challenge = { id: 'credential', kind: 'credential', prompt: '<b>Passphrase</b>', expiresAt: Date.now() + 1000 };
    fixture.componentRef.setInput('machineName', 'Dev'); fixture.componentRef.setInput('challenge', challenge); fixture.detectChanges();
    const answered = vi.fn(); fixture.componentInstance.answered.subscribe(answered);
    const input = fixture.nativeElement.querySelector('input') as HTMLInputElement;
    input.value = 'temporary'; input.dispatchEvent(new Event('input')); fixture.detectChanges();
    fixture.nativeElement.querySelector('form').dispatchEvent(new Event('submit', { cancelable: true })); fixture.detectChanges();
    expect(answered).toHaveBeenCalledExactlyOnceWith({ id: 'credential', answer: 'temporary' });
    expect(input.value).toBe(''); expect(fixture.nativeElement.querySelector('.prompt b')).toBeNull();
    await vi.advanceTimersByTimeAsync(1000); fixture.detectChanges();
    expect(input.disabled).toBe(true); expect(fixture.nativeElement.textContent).toContain('expired');
  });
});
