import { ChangeDetectionStrategy, Component, computed, inject, input, signal } from '@angular/core';
import { ButtonComponent } from '../../ui';
import { ChatSession, type ChatPanel } from './chat-session';

@Component({
  selector: 'ex-phone-chat-incoming',
  imports: [ButtonComponent],
  templateUrl: './chat-incoming.component.html',
  styleUrls: ['./panel-content.css', './chat-incoming.component.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ChatIncomingComponent {
  readonly review = input.required<Extract<ChatPanel, { kind: 'incoming' }>>();
  protected readonly session = inject(ChatSession);
  protected readonly chat = this.session.chat;
  protected readonly error = signal('');
  protected readonly reason = computed(() => {
    const { target } = this.review();
    if (!this.session.matches(target) || this.session.panel() !== this.review()) return 'The conversation changed.';
    if (this.chat.readOnly() || this.session.hub.task()?.state !== 'ready') return 'This conversation is read-only.';
    if (!this.chat.state() || this.chat.loading() || this.chat.draftRestoring()) return 'Opening your draft…';
    if (!this.chat.state()?.images) return 'This agent can’t receive images. Choose a different conversation.';
    if (this.session.blocked()) return this.session.hub.leads.reserved() || 'Checking conversation access…';
    if (!this.session.writable() || this.chat.historical() || this.chat.draftError()) {
      return 'Finish the pending action or return to the latest messages first.';
    }
    return '';
  });

  protected stage(): void {
    if (this.reason()) return;
    const { target, context: { file } } = this.review();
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
