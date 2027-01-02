import type { BackendStatus, EngineUsage, EnvironmentSelection, MachineState, RemoteConnectionStatus, RemoteHostInput } from '@elevenex/shared';
import type { Machine, ReadyStep } from '../index';

export const machineId = (selection: EnvironmentSelection): string => selection.kind === 'local' ? 'local' : selection.hostId;
export const machineSelection = (id: string): EnvironmentSelection => id === 'local' ? { kind: 'local' } : { kind: 'remote', hostId: id };
const failureStep = (message: string): string => message.split(/[.!?](?:\s|$)/, 1)[0] || message;
const failureAction = (action: NonNullable<RemoteConnectionStatus['failure']>['action']): string =>
  action === 'verify-host' ? 'Review the key' : action === 'allow-local-network' ? 'Allow access' : 'Try again';
const progress = (received: number, total: number | null): number | undefined => total && total > 0 ? Math.min(1, Math.max(0, received / total)) : undefined;

export function localMachine(status: BackendStatus, name: string): Machine {
  const base = { id: 'local', name, kind: 'local', color: 'pine', address: 'Local workspace' } as const;
  switch (status.phase) {
    case 'idle': return { ...base, conn: 'idle', last: 'Open to start' };
    case 'ready': return { ...base, conn: 'live', status: 'Ready to work' };
    case 'failed': return { ...base, conn: 'fail', last: status.message, error: { step: failureStep(status.message) } };
    case 'stopped': case 'stopping': return { ...base, conn: 'idle', last: 'Engine stopped · open to restart' };
    case 'starting': return { ...base, conn: 'idle', busy: { step: 'Starting Elevenex' } };
  }
}

export function remotePresentation(connection: RemoteConnectionStatus, connect?: Machine['connect']): Pick<Machine, 'conn' | 'status' | 'last' | 'busy' | 'error' | 'backgroundSession'> {
  // A brief stall keeps the workspace open; the connection resumes or reconnects by itself.
  if (connection.phase === 'ready' && connection.transport === 'unresponsive') return { conn: 'live', status: 'Slow connection',
    ...(connection.windowsSession === 'background' ? { backgroundSession: true } : {}) };
  if (connection.phase === 'ready') return connection.windowsSession === 'background'
    ? { conn: 'live', status: 'Ready · no Windows sign-in', backgroundSession: true } : { conn: 'live', status: 'Ready to work' };
  if (connection.updateWaiting) return { conn: 'idle', busy: { step: 'Waiting to update the engine' } };
  if (!connect && (connection.phase === 'paused' || connection.phase === 'disconnected') && connection.failure?.action === 'review-smart-app-control') {
    return { conn: 'fail', last: connection.failure.message, error: { step: 'Blocked by Smart App Control', tone: 'warn', action: 'Review', smartAppControl: true } };
  }
  if (connection.phase === 'paused' || connection.phase === 'disconnected') return { conn: connection.failure ? 'fail' : 'idle', last: connection.failure?.message ?? 'Open to connect', error: connection.failure ? { step: failureStep(connection.failure.message), tone: connection.failure.code === 'host-trust' ? 'danger' : 'warn', progress: connection.progress ? progress(connection.progress.receivedBytes, connection.progress.totalBytes) : undefined, action: failureAction(connection.failure.action) } : undefined };
  const labels: Record<RemoteConnectionStatus['stage'], string> = {
    authentication: connect ? 'Connecting securely' : connection.phase === 'awaiting-input' ? 'Waiting for your sign-in' : 'Connecting over SSH',
    discovery: 'Checking the server', download: 'Downloading the engine', upload: 'Uploading the engine', installation: 'Installing the engine', runtime: 'Starting the engine', transport: 'Connecting', application: 'Starting Elevenex',
  };
  const step = connection.slowSignIn ? 'Still signing in' : connection.phase === 'recovering' ? 'Reconnecting' : labels[connection.stage];
  // While retrying, say why the last attempt failed instead of only "Reconnecting".
  const reason = connection.phase === 'recovering' && connection.failure ? failureStep(connection.failure.message) : undefined;
  return { conn: 'idle', busy: { step, ...(connection.slowSignIn ? { meta: 'a key prompt may be waiting' } : reason ? { meta: reason, retrying: true } : {}),
    progress: connection.progress ? progress(connection.progress.receivedBytes, connection.progress.totalBytes) : undefined } };
}

/** What an update would interrupt, for whoever may decide not to wait. */
export function describeUsage(usage: EngineUsage): { readonly now: string; readonly update: string } {
  if (usage.earlier) return {
    now: 'Agents and terminals may be running in it. It does not stop by itself.',
    update: 'Updating stops it. Your projects and conversations come along.',
  };
  return { now: `${inUse(usage)} The update starts by itself when nobody uses it any more.`, update: 'Updating now stops what is running there and disconnects the others.' };
}

function inUse({ desktops, agents, terminals, apps }: EngineUsage): string {
  const counted = ([[agents, 'agent'], [terminals, 'terminal'], [apps, 'app']] as const).filter(([count]) => count > 0)
    .map(([count, name]) => count === 1 ? `one ${name}` : `${count} ${name}s`);
  const running = counted.length > 1 ? counted.slice(0, -1).join(', ') + ' and ' + counted.at(-1) : counted[0];
  const others = desktops === 1 ? 'Another computer is connected' : desktops > 1 ? `${desktops} other computers are connected` : undefined;
  const parts = [others, running && `${running} ${counted.length > 1 || !running.startsWith('one ') ? 'are' : 'is'} running`].filter(part => !!part);
  const text = parts.join(', and ');
  return text ? text.charAt(0).toUpperCase() + text.slice(1) + '.' : 'It is about to be free.';
}

export function presentMachines(state: MachineState, localName: string): readonly Machine[] {
  const shared = new Map(state.remoteMachines.map(machine => [machine.hostId, machine]));
  const devices = new Set(state.hosts.filter(host => host.connect).map(host => host.id));
  const names = new Map<string, number>();
  for (const host of state.hosts) {
    if (!host.linkedDevice || !devices.has(host.linkedDevice)) names.set(host.name, (names.get(host.name) ?? 0) + 1);
  }
  const local = localMachine(state.localBackend, state.localAppearance?.name ?? localName);
  const accountName = state.connect?.devices.find(device => device.local && !device.pending)?.name;
  return [{
    ...local, address: accountName && accountName !== local.name ? accountName : local.address,
    ...(state.localAppearance ? { hue: state.localAppearance.hue } : {}),
  }, ...state.hosts.map((host): Machine => {
    const presence = shared.get(host.id);
    const connection = state.environment.selection.kind === 'remote' && state.environment.selection.hostId === host.id
      ? state.environment.connection : presence?.connection;
    if (host.connect) {
      const active = connection && (connection.phase !== 'disconnected' || !!connection.failure);
      const device = state.connect?.devices.find(item => item.id === host.id);
      const code = (names.get(host.name) ?? 0) > 1 ? device?.code : null;
      return {
        id: host.id, name: code ? host.name + ' · ' + code.slice(-4) : host.name, kind: 'peer', color: 'plum', address: 'Elevenex Connect',
        connect: device?.host === 'server' ? { online: host.connect.online, server: true } : host.connect, windows: presence?.windows || undefined,
        ...(active ? remotePresentation(connection, host.connect) : { conn: 'idle', last: host.connect.online ? 'Online' : 'Offline' }),
      };
    }
    const linkedDevice = host.linkedDevice && devices.has(host.linkedDevice) ? host.linkedDevice : undefined;
    return {
      id: host.id, name: host.name, kind: 'ssh', color: 'ocean', hue: host.hue,
      linkedDevice, canEnroll: !linkedDevice && state.connect?.phase === 'online' && !state.connect.enrollment && connection?.phase === 'ready' && connection.connectEnrollment,
      host: host.host, user: host.user, port: host.port, key: host.identityFile ? host.identityFile.split(/[\\/]/).pop() : undefined,
      address: `${host.user ? host.user + '@' : ''}${host.host}${host.port ? ':' + host.port : ''}`,
      windows: presence?.windows || undefined,
      ...(connection ? remotePresentation(connection) : { conn: 'idle', last: host.host === host.name ? 'SSH' : host.host }),
    };
  })];
}

/** Keep both transport identities launchable, but use the saved SSH card's
 * position even when a Connect window is active. Only an explicit link counts. */
export function machineCards(machines: readonly Machine[], preferred: string | null): readonly Machine[] {
  const linked = new Set(machines.flatMap(machine => machine.linkedDevice ? [machine.linkedDevice] : []));
  if (!linked.size) return machines;
  const peers = new Map(machines.filter(machine => machine.connect && linked.has(machine.id)).map(machine => [machine.id, machine]));
  return machines.filter(machine => !peers.has(machine.id)).map(machine => {
    const peer = machine.linkedDevice && peers.get(machine.linkedDevice);
    if (!peer) return machine;
    // Two saved SSH aliases may identify the same server. Only one can
    // substitute the account card, or the grid would repeat its tracked id.
    peers.delete(peer.id);
    // Prefer Connect on a linked machine. Opening a saved SSH route is an
    // explicit choice, never an automatic fallback when presence changes.
    const usingSsh = preferred === machine.id || !!machine.windows || machine.conn !== 'idle' || !!machine.busy;
    if (preferred === peer.id || (preferred !== machine.id && (peer.windows || !usingSsh))) {
      return { ...peer, alternateId: machine.id };
    }
    const linkedOnline = !!peer.connect?.online;
    return { ...machine, alternateId: peer.id, linkedOnline,
      last: machine.conn === 'idle' && !machine.busy ? (linkedOnline ? 'Online via Connect' : 'Connect offline') : machine.last };
  });
}

export function remoteEngineSteps(status: RemoteConnectionStatus): readonly ReadyStep[] {
  const uploading = status.stage === 'upload';
  const order = ['discovery', 'download', 'upload', 'installation', 'runtime', 'transport', 'application'];
  const index = order.indexOf(status.stage);
  return [
    { id: 'download', label: 'Download the engine' },
    ...(uploading ? [{ id: 'upload', label: 'Upload to the server' }] : []), { id: 'installation', label: 'Install the engine' },
    { id: 'runtime', label: 'Start the engine' }, { id: 'application', label: 'Connect to Elevenex' },
  ].map(step => ({ ...step, state: order.indexOf(step.id) < index ? 'done' : order.indexOf(step.id) === index ? 'active' : 'todo',
    progress: step.id === status.stage && status.progress ? progress(status.progress.receivedBytes, status.progress.totalBytes) : undefined }));
}

/** Mirrors the destination grammar, never shell text. Main validates independently. */
export function parseSshDestination(value: string): RemoteHostInput | null {
  const match = /^(?:([a-zA-Z0-9_][a-zA-Z0-9_.@\\-]*)@)?(\[[a-fA-F0-9:]+\]|[a-zA-Z0-9][a-zA-Z0-9._-]{0,252})(?::([0-9]{1,5}))?$/.exec(value.trim());
  if (!match?.[2]) return null;
  const port = match[3] ? Number(match[3]) : undefined;
  if (port !== undefined && (port < 1 || port > 65535)) return null;
  const host = match[2].replace(/^\[|\]$/g, '');
  return { name: value.trim(), host, ...(match[1] ? { user: match[1] } : {}), ...(port ? { port } : {}) };
}
