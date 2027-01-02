import type { BackendStatus } from './index';
import type { EnvironmentSelection, EnvironmentSnapshot, RemoteConnectionStatus, RemoteHost } from './remote';

export type MachineHue = 'ocean' | 'pine' | 'plum' | 'rust' | 'steel' | 'rose';
export interface MachineAppearance { readonly name: string; readonly hue: MachineHue }
export interface MachineEditInput extends MachineAppearance {
  readonly host?: string;
  readonly user?: string;
  readonly port?: number;
  /** Undefined keeps the current choice; null restores OpenSSH defaults. */
  readonly identityFile?: string | null;
}
export interface MachineRemoval { readonly state: MachineState; readonly undoToken: string }

/** One ordered snapshot per window. Directory changes never initiate connections. */
export interface MachineState {
  readonly connect?: ConnectState;
  readonly revision: number;
  readonly hasOpenedMachine: boolean;
  readonly settingsError: string | null;
  readonly localAppearance?: MachineAppearance;
  readonly hosts: readonly RemoteHost[];
  /** Shared connection presence; contains no other window's challenges or drafts. */
  readonly remoteMachines: readonly RemoteMachineSummary[];
  readonly localBackend: BackendStatus;
  readonly environment: EnvironmentSnapshot;
  /** An explicit card → new-window request; ordinary windows start on Home. */
  readonly launchSelection: EnvironmentSelection | null;
  /** The machine that was open last, for the first window after the app starts. Not for one that joins others. */
  readonly lastMachine?: EnvironmentSelection | null;
}

export interface ConnectDevice {
  /** Account membership alone grants no inbound access. */
  readonly host?: 'desktop' | 'server' | null;
  readonly id: string;
  readonly name: string;
  readonly online: boolean;
  readonly pending: boolean;
  readonly code: string;
  readonly local: boolean;
}

export interface ConnectState {
  /** Local permission, separate from directory visibility. */
  readonly sharing?: 'off' | 'starting' | 'on' | 'paused';
  readonly enrollment?: { readonly id: string; readonly code?: string };
  readonly phase: 'signed-out' | 'signing-in' | 'pending' | 'online' | 'offline';
  readonly account?: string;
  readonly error?: string;
  readonly code?: string;
  readonly confirmed?: boolean;
  readonly devices: readonly ConnectDevice[];
}

export type ConnectAction =
  | { readonly kind: 'set-sharing'; readonly id: string; readonly enabled: boolean }
  | { readonly kind: 'enroll'; readonly id: string }
  | { readonly kind: 'cancel-enrollment' }
  | { readonly kind: 'sign-in'; readonly provider: 'google' | 'github' }
  | { readonly kind: 'sign-out' }
  | { readonly kind: 'confirm'; readonly code: string }
  | { readonly kind: 'approve' | 'revoke'; readonly id: string; readonly code: string };

export interface RemoteMachineSummary {
  readonly hostId: string;
  readonly connection: RemoteConnectionStatus;
  readonly windows: number;
}

export interface SshHostSuggestion {
  readonly host: string;
}
