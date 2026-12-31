import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, input, output, resource, signal } from '@angular/core';
import { SESSION_CHAT_PROMPT_LIMIT, type SessionChatPromptEdit } from '@elevenex/shared';
import type { ChatExchange } from '../../conversation';
import { ambiguousChatDelivery } from '../../session-chat/session-chat-delivery';
import { ButtonComponent, IconComponent } from '../../ui';
import { ChatSession } from './chat-session';
import type { NewChat } from './chat-writing';

@Component({
  selector: 'ex-phone-chat-prompt',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ButtonComponent, IconComponent],
  templateUrl: './chat-prompt.component.html',
  styleUrl: './panel-content.css',
})
export class ChatPromptComponent {
  readonly turn = input.required<ChatExchange>();
  readonly mode = input.required<'edit' | 'fork' | 'turn'>();
  readonly edited = output<void>();
  protected readonly session = inject(ChatSession);
  protected readonly chat = this.session.chat;
  protected readonly limit = SESSION_CHAT_PROMPT_LIMIT;
  protected readonly composing = signal(false);
  protected readonly saving = signal(false);
  protected readonly error = signal('');
  protected readonly conflict = signal(false);
  protected readonly creation = computed(() => this.session.writing()?.creation());
  protected readonly editable = computed(() => this.session.turns().some(row => row.id === this.turn().id && row.promptEditable));
  protected readonly snapshot = resource({
    params: () => {
      const target = this.session.connected(), turn = this.turn();
      return this.mode() === 'edit' && target && this.editable() ? { target, itemId: turn.id } : undefined;
    },
    loader: ({ params, abortSignal }) => this.session.read(params.target, abortSignal, input =>
      this.session.client.promptEdit(input.scopeId, { ...input, itemId: params.itemId })),
  });
  protected readonly info = computed(() => {
    const reply = this.snapshot.value();
    return reply?.ok ? reply.value : null;
  });
  protected readonly src = computed(() => this.chat.visibleItems().find(item => item.id === this.turn().id));
  protected readonly saved = computed(() => this.session.writing()?.edit());
  protected readonly draft = computed(() => this.saved()?.itemId === this.turn().id ? this.saved() : null);
  protected readonly value = computed(() => this.draft()?.text ?? this.info()?.text ?? '');
  protected readonly canSave = computed(() => {
    const snapshot = this.info(), text = this.value();
    return !!snapshot && this.editable() && this.session.writable() && !this.session.blocked() && !this.saving() && !this.composing() &&
      !this.snapshot.isLoading() && !this.chat.promptEditDisabledReason() && !this.conflict() &&
      !this.draft()?.interrupted && !this.stale() && text.length <= this.limit && !!text.trim() &&
      text.trim() !== snapshot.text.trim();
  });
  protected readonly stale = computed(() => !!this.draft() && this.draft()?.revision !== this.info()?.revision);
  private readonly destroy = inject(DestroyRef);

  protected write(value: string, snapshot: SessionChatPromptEdit): void {
    if (this.saving() || this.stale() || this.draft()?.interrupted || snapshot !== this.info()) return;
    this.session.writing()?.edit.set({ itemId: snapshot.itemId, revision: snapshot.revision, text: value });
  }

  protected refresh(): void {
    this.conflict.set(false);
    this.error.set('');
    this.snapshot.reload();
  }

  protected async save(snapshot: SessionChatPromptEdit): Promise<void> {
    const target = this.session.connected(), notes = this.session.writing(), draft = this.draft();
    if (!target || !notes || !draft || !this.canSave() || this.info() !== snapshot || snapshot.itemId !== this.turn().id) return;
    this.saving.set(true);
    this.error.set('');
    // If the editor is left while waiting, require review before using the text again.
    const pending = { ...draft, interrupted: true };
    notes.edit.set(pending);
    const ok = await this.chat.editPrompt(target, snapshot.itemId, snapshot.revision, draft.text);
    if (ok && notes.edit() === pending) notes.edit.set(null);
    if (this.destroy.destroyed || !this.session.matches(target)) return;
    this.saving.set(false);
    if (ok) { this.edited.emit(); return; }
    const error = this.chat.promptEditError();
    if (error && !error.interrupted && notes.edit() === pending) notes.edit.set(draft);
    this.conflict.set(error?.status === 409);
    this.error.set(error?.message || 'Check the transcript. The edit wasn’t confirmed.');
  }

  protected async fork(turn: ChatExchange): Promise<void> {
    const target = this.session.connected(), notes = this.session.writing(), panel = this.session.panel();
    if (!target || !notes || notes.creation() || panel?.kind !== 'fork' || panel.id !== turn.id ||
        !this.session.writable() || this.session.blocked() || this.turn() !== turn || turn.sender ||
        !turn.prompt.trim() || this.src()?.kind !== 'user' || this.src()?.truncated) return;
    const known = this.session.hub.store.conversations().get(target.taskId)?.rows ?? [];
    this.error.set('');
    const pending = { phase: 'creating' } as const;
    notes.creation.set(pending);
    // There is no conversation clone command. Keep the receipt on the original
    // entry until a user in that thread can hand off the prompt as a draft.
    const result = await this.session.hub.api.workspaceCreateSession(target.scopeId, { taskId: target.taskId });
    if (notes.creation() !== pending) return;
    const present = !this.destroy.destroyed && this.session.matches(target) && this.session.panel() === panel;
    if (!result.ok) {
      notes.creation.set(ambiguousChatDelivery(result.error) ? { phase: 'uncertain', reason: result.error.message } : null);
      if (present && !notes.creation()) this.error.set(result.error.message);
      return;
    }
    const created = result.value;
    if (created.taskId !== target.taskId || created.id === target.sessionId || known.some(row => row.id === created.id) ||
        created.archivedAt || created.status === 'archived') {
      notes.creation.set({ phase: 'uncertain', reason: 'The new conversation wasn’t confirmed.' });
      return;
    }
    const receipt = { phase: 'created', sessionId: created.id, prompt: turn.prompt } as const;
    notes.creation.set(receipt);
    if (present) this.openCreated(receipt);
  }

  protected openCreated(receipt: Extract<NewChat, { phase: 'created' }>): void {
    const target = this.session.connected(), notes = this.session.writing();
    if (!target || !notes || notes.creation() !== receipt || this.destroy.destroyed || this.session.panel()?.kind !== 'fork') return;
    const next = { ...target, sessionId: receipt.sessionId };
    const draft = this.session.drafts.entry(next);
    if (draft.text() || draft.delivery() || draft.retained().length || draft.files().length || draft.mentions().length || draft.error()) {
      notes.creation.set({ phase: 'uncertain', reason: 'This conversation already has a draft. Open it from Threads.' });
      return;
    }
    notes.creation.set(null);
    draft.setText(receipt.prompt);
    this.session.thread(next);
  }
}
