import type { SessionChatCatalog, SessionChatPreset } from './session-chat';

/** A repository on the machine. The IDs are those it has in the workspace, if it is there. */
export interface FoundRepository {
  readonly path: string;
  readonly name: string;
  readonly repoId: number | null;
  readonly projectId: number | null;
  /** In milliseconds since 1970. */
  readonly usedAt: number | null;
}
/** What a first message can be sent with, before any project or session exists. */
export interface StartOptions {
  /** At most 200, last used first. */
  readonly repositories: readonly FoundRepository[];
  /** The machine is still being searched, so more repositories may follow. */
  readonly searching: boolean;
  readonly providers: readonly { readonly id: string; readonly label: string }[];
  readonly presets: readonly SessionChatPreset[];
  /** May name a preset that is not listed, because its harness is not installed. */
  readonly defaultPreset: string | null;
  readonly catalog: SessionChatCatalog | null;
}
export interface StartOptionsQuery {
  /** Whose catalog to return. */
  readonly provider?: string;
  /** Answer once the search has ended. */
  readonly wait?: boolean;
}
export interface StartAgent {
  readonly provider: string;
  readonly model: string | null;
  readonly reasoning: string | null;
  readonly fast: boolean;
  readonly permissionMode?: string | null;
}
/** Uploaded with `sessionChatUpload` after the receipt. The engine holds the message until then. */
export interface StartFile {
  readonly id: string;
  readonly name: string;
  readonly size: number;
}
/** The same `requestId` always returns the same receipt. */
export interface StartRequest {
  readonly requestId: string;
  /** May be blank only if there are files. */
  readonly text: string;
  readonly projectId?: number;
  /** From 1 to 20. The first is home. */
  readonly paths?: readonly string[];
  readonly preset?: string;
  readonly agent?: StartAgent;
  /** At most 8, of 20 MiB each. */
  readonly files?: readonly StartFile[];
}
export interface StartReceipt {
  readonly task: number;
  readonly session: number;
  readonly project: number;
  readonly repo: number;
}
