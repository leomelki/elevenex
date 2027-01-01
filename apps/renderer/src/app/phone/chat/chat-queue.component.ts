import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, linkedSignal, signal } from '@angular/core';
import { SESSION_CHAT_PROMPT_LIMIT, type SessionChatState } from '@elevenex/shared';
import { sessionAgentTitle, type QueuedMessage } from '../../conversation';
import { ButtonComponent, IconComponent } from '../../ui';
import { ChatSession } from './chat-session';

interface Confirmation {
  readonly kind: 'remove' | 'send-again' | 'discard' | 'dismiss';
  readonly id: string | null;
  readonly text: string;
}

export function queuePreviews(queue: SessionChatState['queue'], undelivered: SessionChatState['undelivered'] = []) {
  const editable = new Set<string>(), shortened = new Set<string>(), senders = new Map<string, string>();
  // The engine projects undelivered messages before queued ones against
  // one shared UTF-16 budget. Each remaining row gets at least 1,000 units.
  // A split surrogate can leave one unit unused. Never edit a partial copy.
  let room = 256_000;
  for (const row of [...undelivered, ...queue]) {
    if (row.sender) senders.set(row.id, sessionAgentTitle(row.sender.session));
    if (room < SESSION_CHAT_PROMPT_LIMIT && row.text.length + 1 >= Math.max(room, 1000)) shortened.add(row.id);
    else if (!('state' in row) && !row.sender && row.text.trim()) editable.add(row.id);
    room = Math.max(0, room - row.text.length);
  }
  return { editable, shortened, senders };
}

@Component({
  selector: 'ex-phone-chat-queue',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ButtonComponent, IconComponent],
  templateUrl: './chat-queue.component.html',
  styleUrls: ['./panel-content.css', './chat-queue.component.css'],
})
export class ChatQueueComponent {
  protected readonly session = inject(ChatSession);
  protected readonly chat = this.session.chat;
  private readonly destroy = inject(DestroyRef);
  private readonly scope = computed(() => this.session.connected()?.scopeId);
  protected readonly confirm = linkedSignal<string | undefined, Confirmation | null>({
    source: this.scope, computation: () => null,
  });
  protected readonly checking = signal<string | null>(null);
  protected readonly composing = signal(false);
  protected readonly previews = computed(() => queuePreviews(this.chat.state()?.queue ?? [], this.chat.undelivered()));
  protected readonly edit = computed(() => this.session.writing()?.queue());
  protected readonly original = computed(() => {
    const draft = this.edit();
    return draft && this.previews().editable.has(draft.id) && this.chat.queue().some(row => row.id === draft.id && row.text === draft.original);
  });
  protected readonly occupied = computed(() => !!this.chat.draft() || !!this.chat.mentions().length ||
    !!this.session.uploads.files().length || !!this.chat.draftError() || this.chat.draftRestoring());
  protected readonly held = computed(() => {
    switch (this.chat.state()?.queueHeld) {
      case 'failed': return 'The last turn failed.';
      case 'stopped': return 'The last turn was stopped.';
      case 'waiting': return 'Waiting for you to resume.';
      default: return '';
    }
  });
  protected readonly ready = computed(() => this.session.writable() && !this.session.blocked() && !this.session.decision());
  protected readonly canResume = computed(() => {
    const first = this.chat.queue()[0];
    return !!this.held() && this.ready() && !this.chat.dispatching() && !!first && first.id === this.chat.state()?.queue[0]?.id;
  });
  protected readonly checkingCount = computed(() => this.chat.retained().length - this.chat.visibleRetained().length);
  private read?: AbortController;

  constructor() {
    this.destroy.onDestroy(() => this.read?.abort());
  }

  protected move(row: QueuedMessage, delta: number): void {
    const ids = this.chat.queue().map(item => item.id);
    const from = ids.indexOf(row.id), to = from + delta;
    if (!this.session.writable() || !this.chat.queueReorderable() || from < 0 || to < 0 || to >= ids.length ||
        ids.length !== this.chat.state()?.queue.length) return;
    ids.splice(from, 1);
    ids.splice(to, 0, row.id);
    void this.chat.reorderQueue(ids);
  }

  protected async steer(row: QueuedMessage): Promise<void> {
    if (!this.ready() || this.held() || !this.chat.running() || !this.chat.state()?.canSteer ||
        !this.chat.queue().some(item => item.id === row.id && item.text === row.text && item.steerable !== false)) return;
    if (await this.session.perform({ type: 'steer-queued', id: row.id }) && !this.destroy.destroyed) this.session.close();
  }

  protected resume(): void {
    if (!this.canResume()) return;
    void this.session.perform({ type: 'resume-queue' });
  }

  protected begin(row: QueuedMessage): void {
    if (!this.previews().editable.has(row.id) || !this.session.writable()) return;
    this.session.writing()?.queue.set({ id: row.id, original: row.text, text: row.text, phase: 'editing' });
  }

  protected write(text: string): void {
    this.session.writing()?.queue.update(edit => edit && edit.phase !== 'removing' ? { ...edit, text } : edit);
  }

  protected async transfer(): Promise<void> {
    const target = this.session.connected(), notes = this.session.writing(), edit = this.edit();
    if (!target || !notes || !edit?.text.trim() || this.composing() || this.occupied() || !this.session.writable()) return;
    if (edit.phase === 'editing' && this.original()) {
      // No atomic replace operation. Never create a second send or infer removal
      // from disappearance, which could also mean the message already ran.
      notes.queue.set({ ...edit, phase: 'removing' });
      const removed = await this.chat.perform({ type: 'cancel-queued', id: edit.id });
      notes.queue.set({ ...edit, phase: removed ? 'removed' : 'uncertain' });
      if (!removed || this.destroy.destroyed || !this.session.matches(target) || this.occupied()) return;
    } else if (edit.phase !== 'removed') return;
    this.chat.setDraft(edit.text);
    notes.queue.set(null);
    this.session.close(true);
    this.session.notify('Moved to your draft. Send when ready.');
  }

  protected async act(action: Confirmation): Promise<void> {
    if (this.confirm() !== action || !this.session.writable()) return;
    const { id, text, kind } = action;
    this.confirm.set(null);
    if (kind === 'dismiss') {
      if (this.chat.visibleRetained().some(item => item.id === id && item.text === text)) this.chat.removeRetained(id);
      return;
    }
    const source = kind === 'remove' ? this.chat.state()?.queue : this.chat.undelivered();
    if (!id || !source?.some(item => item.id === id && item.text === text)) {
      this.session.notify('The queue changed. Check the latest messages.');
      return;
    }
    if (kind === 'send-again' && !this.ready()) return;
    await this.session.perform({ type: kind === 'send-again' ? 'send-again' : 'cancel-queued', id });
  }

  protected async check(id: string): Promise<void> {
    const target = this.session.connected();
    if (!target || this.read || !this.chat.visibleRetained().some(row => row.id === id && !row.rejected)) return;
    const controller = this.read = new AbortController();
    this.checking.set(id);
    const result = await this.session.read(target, controller.signal,
      input => this.session.client.delivery(target.scopeId, { ...input, deliveryId: id }));
    this.read = undefined;
    this.checking.set(null);
    if (!this.session.matches(target) || this.destroy.destroyed ||
        !this.chat.visibleRetained().some(row => row.id === id && !row.rejected)) return;
    if (!result.ok) { this.session.notify(result.error.message); return; }
    const status = result.value.status;
    if (status === 'accepted' || status === 'failed') {
      this.session.drafts.entry(target).reconcileRetained(id, status === 'failed');
      this.session.notify(status === 'accepted' ? 'Delivery confirmed.' : 'The agent did not receive this message.');
    } else this.session.notify(status === 'pending' ? 'Delivery is still pending.' : 'Delivery is still unconfirmed.');
  }
}
