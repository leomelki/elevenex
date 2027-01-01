import { ChangeDetectionStrategy, Component, ElementRef, computed, inject, output, signal, viewChild } from '@angular/core';
import { SESSION_CHAT_PROMPT_LIMIT, SESSION_CHAT_RETAINED_SEND_LIMIT } from '@elevenex/shared';
import { AgentMarkComponent, type ComposerSubmission } from '../../conversation';
import { IconComponent, StatusGlyphComponent } from '../../ui';
import { PhoneViewport } from '../host/phone-viewport';
import { ChatSession, permissionName, type ChatPanel } from './chat-session';

type Intent = ComposerSubmission['intent'];

@Component({
  selector: 'ex-phone-chat-composer',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AgentMarkComponent, IconComponent, StatusGlyphComponent],
  templateUrl: './chat-composer.component.html',
  styleUrl: './chat-composer.component.css',
})
export class ChatComposerComponent {
  protected readonly session = inject(ChatSession);
  protected readonly chat = this.session.chat;
  protected readonly hub = this.session.hub;
  protected readonly uploads = this.session.uploads;
  private readonly viewport = inject(PhoneViewport);
  protected readonly keyboard = this.viewport.keyboard;
  protected readonly tight = computed(() => this.keyboard() && (this.viewport.height() ?? Infinity) < 240);
  readonly latest = output<void>();
  readonly field = viewChild<ElementRef<HTMLTextAreaElement>>('message');
  protected readonly composing = signal(false);
  protected readonly limit = SESSION_CHAT_PROMPT_LIMIT;
  protected readonly count = computed(() => this.uploads.files().length + this.chat.mentions().length);
  protected readonly uploading = computed(() => this.uploads.files().find(file => file.status === 'uploading'));
  protected readonly failed = computed(() => this.uploads.files().some(file => file.status === 'error'));
  protected readonly unsupported = computed(() => !!this.session.browserImages().length && !this.chat.state()?.images);
  protected readonly model = computed(() => {
    const state = this.chat.state();
    return state?.models.find(model => model.id === state.model)?.label || state?.model;
  });
  protected readonly mode = computed(() => {
    const state = this.chat.state();
    return state?.fullAutoUntilTurnEnd ? 'Full auto now' : state?.plan ? 'Plan' :
      permissionName(state?.permissionMode, state?.provider ?? '');
  });
  protected readonly intent = computed<Intent>(() => this.session.queue() ? 'queue' : 'send');
  protected readonly canSteer = computed(() => this.chat.state()?.phase === 'running' &&
    !this.session.reference() && this.chat.steeringEnabled() && !this.chat.state()?.queueHeld && !this.chat.dispatching() &&
    !this.count() && !this.session.decision());
  protected readonly maxPending = computed(() => this.chat.retained().length >= SESSION_CHAT_RETAINED_SEND_LIMIT);
  protected readonly sendable = computed(() => this.session.writable() && !this.hub.connection.device?.issue() &&
    !this.chat.draftRestoring() && !this.chat.draftError() && !this.unsupported() &&
    !this.maxPending() && !this.composing() && !this.chat.submissionBlocked() && !this.session.blocked() &&
    !this.session.decision() && !this.uploading() && !this.failed() && this.session.message().length <= this.limit &&
    (!this.session.reference() || this.session.canReference(this.session.reference()!.target)) &&
    (!!this.session.message().trim() || !!this.uploads.files().length));
  protected readonly suggestion = signal<'mentions' | 'commands' | null>(null);
  protected readonly running = computed(() => this.chat.running() && this.chat.state()?.canInterrupt);
  protected readonly requestLabel = computed(() => {
    const entry = this.session.decision();
    if (entry?.kind === 'permission') return entry.request.title || 'Review permission';
    return entry?.request.message || 'Review request';
  });

  protected input(field: HTMLTextAreaElement): void {
    if (!this.session.target() || this.chat.readOnly()) return;
    this.chat.setDraft(field.value);
    this.suggest(field);
  }

  protected suggest(field: HTMLTextAreaElement): void {
    const prefix = field.value.slice(0, field.selectionStart);
    this.suggestion.set(this.composing() || field.selectionStart !== field.selectionEnd ? null :
      /^\/[\w.:-]*$/.test(prefix) ? 'commands' : /(?:^|\s)@[^\s@]*$/.test(prefix) ? 'mentions' : null);
  }

  protected context(tab?: Extract<ChatPanel, { kind: 'context' }>['tab']): void {
    const field = this.field()?.nativeElement;
    if (!field || this.composing()) return;
    this.session.open({ kind: 'context', tab, draft: this.chat.draft(), start: field.selectionStart, end: field.selectionEnd });
    this.suggestion.set(null);
  }

  protected paste(event: ClipboardEvent): void {
    const clipboard = event.clipboardData, field = this.field()?.nativeElement;
    if (!clipboard || !field || !this.session.target() || this.session.panel()) return;
    const files = clipboard.files.length ? Array.from(clipboard.files).slice(0, 9) :
      Array.from(clipboard.items ?? []).slice(0, 9).flatMap(item => {
        const file = item.kind === 'file' ? item.getAsFile() : null;
        return file ? [file] : [];
      });
    if (!files.length) {
      // Let the browser own normal paste, selection, undo, IME and dictation.
      // Native maxlength can silently discard the end of a large code paste.
      const pasted = clipboard.getData('text/plain');
      if (pasted && field.value.length - (field.selectionEnd - field.selectionStart) + pasted.length > this.limit) {
        event.preventDefault();
        this.session.notify('Too long to paste. Attach a file or paste a smaller selection.');
      }
      return;
    }
    event.preventDefault();
    if (!this.session.connected() || this.chat.readOnly() || this.composing()) {
      this.session.notify('Reconnect and paste the attachment again.');
      return;
    }
    this.uploads.add(files);
  }

  protected submit(intent: Intent): void {
    if (this.session.panel() || !this.sendable() ||
        (intent === 'steer' ? !this.canSteer() : intent !== this.intent())) return;
    if (this.chat.historical()) {
      this.latest.emit();
      this.session.notify('Review the latest reply before sending.');
      return;
    }
    this.suggestion.set(null);
    this.latest.emit();
    const writing = this.session.writing(), reference = writing?.reference();
    // Only the explicit submission enters the delivery journal. A refused
    // submit never consumes the reference. A failed send restores the full text.
    void this.chat.submit({ text: this.session.message(), intent, context: this.chat.mentions() }, () => {
      if (writing && reference && writing.reference() === reference) writing.reference.set(null);
    });
  }

  protected shortcut(event: KeyboardEvent): void {
    if (event.isComposing || this.composing() || event.keyCode === 229 || event.defaultPrevented) return;
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey || event.altKey)) {
      event.preventDefault();
      if (event.repeat || event.shiftKey || event.altKey && (event.ctrlKey || event.metaKey)) return;
      if (event.altKey) {
        if (this.canSteer()) this.submit('steer');
      } else this.submit(this.intent());
    } else if (event.key === 'Escape' && this.suggestion()) {
      event.preventDefault();
      this.suggestion.set(null);
    } else if ((event.ctrlKey || event.metaKey) && !event.repeat && !event.altKey && !event.shiftKey) {
      switch (event.key.toLowerCase()) {
        case 'u': event.preventDefault(); this.context(); break;
        case 'j': event.preventDefault(); this.session.open({ kind: 'settings' }); break;
        case '.': event.preventDefault(); this.session.reviewStop(); break;
      }
    }
  }
}
