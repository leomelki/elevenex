import { handleForWindow, type TrustedSender } from '../ipc';
import type { BackendClient } from './client';
import type { TerminalLifetime } from './terminal-lifetime';
import { registerTerminals } from './terminals';
import type { TerminalPreferences } from './terminal-preferences';
import { registerTerminalPreferencesIpc } from './terminal-preferences-ipc';

export function registerBackendClientIpc(client: BackendClient, trusted: TrustedSender, terminals: () => TerminalLifetime, preferences: TerminalPreferences, diagnoseTerminal?: (reason: string) => void): () => void {
  const stopState = handleForWindow('backend-client:state', trusted, (windowId, ...args) => {
    if (args.length !== 0) throw new Error('Backend client state accepts no arguments');
    return client.state(windowId);
  });
  const stopTerminals = registerTerminals(client, trusted, terminals, diagnoseTerminal);
  const stopPreferences = registerTerminalPreferencesIpc(client, trusted, preferences);
  return () => { stopState(); stopTerminals(); stopPreferences(); };
}
