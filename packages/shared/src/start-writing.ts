import type { StartRequest } from './start';

/** Where a first message starts to work, as somebody picked it or as it was worked out. */
export type SavedStartPlace =
  | { readonly kind: 'project'; readonly id: number; readonly name: string }
  | { readonly kind: 'repository'; readonly path: string; readonly name: string }
  | { readonly kind: 'setup'; readonly path: string; readonly name: string; readonly clone?: string }
  | { readonly kind: 'text'; readonly name: string };
/** A first message that was sent off and has no conversation yet. */
export interface SavedStartAttempt {
  /** As far as it is known. Once it was sent, exactly this and nothing else is repeated under its ID. */
  readonly request: StartRequest;
  readonly sent: boolean;
  readonly place: SavedStartPlace | null;
  /** Its repository is being made, and may be there already. */
  readonly making?: boolean;
  /** It went to an engine that starts step by step. */
  readonly older?: boolean;
}
/** What is written for new work on one machine, before there is a conversation that could keep it. */
export interface StartWriting {
  readonly draft: string;
  /** Names of the files beside the draft. What is in them is not kept. */
  readonly files: readonly string[];
  readonly attempt: SavedStartAttempt | null;
}
export interface StartWritingSnapshot extends StartWriting {
  /** Reject writes that are left over from another destination of the same machine. */
  readonly identity: string;
}
