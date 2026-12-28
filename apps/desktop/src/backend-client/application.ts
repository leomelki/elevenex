import { ENGINE_KEY_HEADER } from '../backend/engine';
import type { BackendManager } from '../backend/manager';
import type { RemoteManager } from '../remote/manager';
import type { BackendClientState } from '@elevenex/shared';
import { BackendClient, type BackendTarget } from './client';

/** Credentials and endpoint selection stay behind this main-process boundary. */
export function createBackendClient(
  backend: BackendManager, remote: RemoteManager,
  changed: (windowId: number, state: BackendClientState) => void,
): { readonly client: BackendClient; dispose(): void } {
  const client = new BackendClient(windowId => resolveTarget(backend, remote, windowId), changed);
  const stopLocal = backend.subscribe(() => client.refreshAll());
  const stopRemote = remote.subscribe(windowId => client.refresh(windowId));
  return { client, dispose: () => { stopLocal(); stopRemote(); client.dispose(); } };
}

function resolveTarget(backend: BackendManager, remote: RemoteManager, windowId: number): BackendTarget | null {
  // Every scoped operation rechecks its destination. Window context, drafts,
  // and forwarding rows belong to the UI snapshot and can be large.
  const selection = remote.backendSelection(windowId);
  if (selection.kind === 'local') {
    const status = backend.snapshot();
    if (status.phase !== 'ready') return null;
    const key = backend.key();
    return {
      environment: selection, configurationIdentity: remote.backendCacheIdentity(windowId),
      // Every engine has a key of its own. A new one may well get the port of the last.
      identity: JSON.stringify(['local', key]),
      url: status.url, version: status.version, headers: key ? { [ENGINE_KEY_HEADER]: key } : {},
    };
  }
  const access = remote.backendAccess(windowId);
  if (!access) return null;
  return { url: access.url, headers: access.headers, version: access.version, environment: selection, configurationIdentity: remote.backendCacheIdentity(windowId),
    identity: JSON.stringify(['remote', selection.hostId, access.generation, access.instanceId, access.version, access.url]),
  };
}
