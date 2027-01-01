import { ChangeDetectionStrategy, Component, computed, inject, input, signal } from '@angular/core';
import { SESSION_CHAT_PROMPT_LIMIT } from '@elevenex/shared';
import { ButtonComponent } from '../../ui';
import { withReference } from './chat-writing';
import { ChatSession, type ChatPanel } from './chat-session';

@Component({
  selector: 'ex-phone-chat-incoming',
  imports: [ButtonComponent],
  templateUrl: './chat-incoming.component.html',
  styleUrls: ['./panel-content.css', './chat-incoming.component.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ChatIncomingComponent {
  readonly review = input.required<Extract<ChatPanel, { kind: 'incoming' | 'reference' }>>();
  protected readonly session = inject(ChatSession);
  protected readonly chat = this.session.chat;
  protected readonly error = signal('');
  protected readonly include = signal(false);
  protected readonly proposed = computed(() => {
    const panel = this.review();
    if (panel.kind !== 'incoming' || panel.context.kind === 'browser-image') return '';
    const { reference, excerpt } = panel.context;
    return this.include() && excerpt ? reference + '\n' + excerpt : reference;
  });
  protected readonly existing = this.session.message;
  protected readonly reason = computed(() => {
    const panel = this.review();
    if (panel.kind !== 'incoming') return '';
    const { target, context } = panel;
    if (!this.session.matches(target) || this.session.panel() !== panel || this.session.hub.nav.route() !== panel.route) {
      return 'The conversation changed.';
    }
    if (this.chat.readOnly() || this.session.hub.task()?.state !== 'ready') return 'This conversation is read-only.';
    if (!this.chat.state() || this.chat.loading() || this.chat.draftRestoring()) return 'Opening your draft…';
    if (context.kind === 'browser-image' && !this.chat.state()?.images) return 'This agent can’t receive images. Choose a different conversation.';
    if (this.session.blocked()) return this.session.hub.leads.reserved() || 'Checking conversation access…';
    if (!this.session.writable() || this.chat.historical() || this.chat.draftError()) {
      return 'Finish the pending action or return to the latest messages first.';
    }
    if (context.kind !== 'browser-image') {
      if (this.session.decision()) return 'Resolve the pending request in this conversation first.';
      const current = this.session.reference();
      if (!this.session.canReference(target) || current && !this.session.canReference(current.target)) {
        return 'Check access and any earlier reference before adding this one.';
      }
      if (withReference(this.existing(), this.proposed()).length > SESSION_CHAT_PROMPT_LIMIT) {
        return 'Shorten the message before adding this reference.';
      }
    }
    return '';
  });

  protected edit(text: string): void {
    const panel = this.review(), writing = this.session.writing();
    if (panel.kind !== 'reference' || this.session.panel() !== panel || writing?.reference()?.target !== panel.item.target) return;
    writing.reference.set({ target: panel.item.target, text });
  }

  protected remove(): void {
    const panel = this.review();
    const writing = this.session.writing();
    if (panel.kind !== 'reference' || this.session.panel() !== panel || writing?.reference()?.target !== panel.item.target) return;
    writing.reference.set(null);
    this.session.close(true);
  }

  protected stage(): void {
    const panel = this.review();
    if (panel.kind !== 'incoming' || this.session.panel() !== panel || this.reason()) return;
    const { target, context } = panel;
    if (context.kind !== 'browser-image') {
      const writing = this.session.writing();
      if (!writing || !this.session.canReference(target)) return;
      writing.reference.set({ target, text: withReference(writing.reference()?.text ?? '', this.proposed()) });
      this.session.close(true);
      return;
    }
    const { file } = context;
    this.session.uploads.open(target);
    this.session.uploads.add([file]);
    if (!this.session.uploads.files().some(item => item.file === file)) {
      this.error.set(this.session.uploads.error() || 'Couldn’t add this image. Check the attachments in your draft.');
      return;
    }
    this.session.handoff.images.add(file);
    this.session.close(true);
  }
}
