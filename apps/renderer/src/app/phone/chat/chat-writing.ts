import { Injectable, signal } from '@angular/core';
import type { SessionChatAction, SessionChatPreset, SessionChatState } from '@elevenex/shared';
import type { DraftDestination } from '../context/draft-context';
import type { SessionDraft } from '../../session-chat/session-chat-draft';

export interface QuestionDraft {
  readonly selected: readonly string[];
  readonly custom: string;
}

export type NewChat =
  | { readonly phase: 'creating' }
  | { readonly phase: 'uncertain'; readonly reason: string }
  | { readonly phase: 'created'; readonly sessionId: number; readonly prompt: string };

export type PresetMix = Pick<SessionChatPreset, 'provider' | 'model' | 'reasoning' | 'fast'>;
export interface PresetForm {
  readonly preset?: SessionChatPreset;
  readonly revision: string;
  readonly id: string;
  readonly initial: PresetMix;
  readonly name: string;
  readonly useCurrent: boolean;
}
export type PresetUndo = Extract<SessionChatAction, { type: 'preset-default-restore' | 'preset-restore' }>;

export interface StagedReference {
  readonly target: DraftDestination;
  readonly text: string;
}

export function withReference(draft: string, reference?: string): string {
  return reference ? (draft ? draft + '\n\n' : '') + reference : draft;
}

export class ChatWriting {
  readonly reference = signal<StagedReference | null>(null);
  readonly preset = signal<PresetForm | null>(null);
  readonly undo = signal<PresetUndo | null>(null);
  readonly creation = signal<NewChat | null>(null);
  // An accepted command can arrive before the corresponding stream update.
  // Remember just its request key so reopening the form cannot repeat a decision.
  readonly receipt = signal<{ kind: 'permission' | 'question'; id: string; label: string } | null>(null);
  readonly answers = signal<{
    request: NonNullable<SessionChatState['question']>;
    values: ReadonlyMap<string, QuestionDraft>;
  } | null>(null);
  readonly edit = signal<{
    itemId: string; revision: string; text: string; interrupted?: boolean;
  } | null>(null);
  readonly queue = signal<{
    id: string; original: string; text: string; phase: 'editing' | 'removing' | 'uncertain' | 'removed';
  } | null>(null);
}

/** Extra in-progress forms share the lifetime of the existing bounded draft entry.
 * Never persist a request, provider transcript or decision on the device. */
@Injectable({ providedIn: 'root' })
export class ChatForms {
  private readonly drafts = new WeakMap<SessionDraft, ChatWriting>();
  for(entry: SessionDraft): ChatWriting {
    const current = this.drafts.get(entry);
    if (current) return current;
    const writing = new ChatWriting();
    this.drafts.set(entry, writing);
    return writing;
  }
}
