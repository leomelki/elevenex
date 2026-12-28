import type { EnvironmentSelection } from './remote';

/** Desktop main ↔ managed engine only. Never include these in renderer snapshots. */
export type DesktopClientSessionRequest = {
  readonly scopeId: string;
} & (
  | { readonly role: 'workspace' }
  | { readonly role: 'review'; readonly taskId: number }
);

export interface DesktopClientSession {
  readonly token: string;
  readonly expiresAt: number;
}

/** Opaque lease for one window and one ready backend generation; never persist it. */
export interface BackendScope {
  readonly id: string;
  /** Expected engine identity for the scoped info probe. */
  readonly backendSha?: string;
  readonly environment: EnvironmentSelection;
}

/** Ordered per window, including across renderer reloads. Null means unavailable. */
export interface BackendClientState {
  readonly revision: number;
  readonly scope: BackendScope | null;
}

export interface BackendInfo {
  readonly backendSha: string;
}

export interface BackendClientError {
  readonly code: 'unavailable' | 'stale-scope' | 'timeout' | 'transport' | 'http' | 'invalid-response' | 'outcome-unknown';
  /** Bounded text for people, written by the engine or by us; never a raw body or URL. */
  readonly message: string;
  readonly status?: number;
  /** The engine's stable code for why it refused, to react to. */
  readonly reason?: string;
}

/** Expected failures survive Electron IPC without depending on Error serialization. */
export type BackendResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: BackendClientError };
