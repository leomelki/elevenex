import { ChangeDetectionStrategy, Component, computed, effect, inject, input, signal, untracked, viewChild } from '@angular/core';
import { isTaskReviewPath, parseTaskArtefactLink } from '@elevenex/shared';
import { AgentMarkComponent, MarkdownComponent, taskAppLinkId, taskTerminalLinkId } from '../../conversation';
import { SessionChatStore } from '../../session-chat/session-chat.store';
import { ButtonComponent, IconComponent, StatusGlyphComponent } from '../../ui';
import { PhonePageComponent } from '../navigation/phone-page.component';
import type { ThreadRoute } from '../navigation/phone-route';
import { PhoneWorkspace } from '../phone-workspace';

@Component({
  selector: 'ex-phone-chat',
  changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [SessionChatStore],
  imports: [PhonePageComponent, MarkdownComponent, AgentMarkComponent, IconComponent, StatusGlyphComponent, ButtonComponent],
  templateUrl: './chat.component.html',
  styleUrl: './chat.component.css',
})
export class ChatComponent {
  readonly route = input.required<ThreadRoute>();
  protected readonly hub = inject(PhoneWorkspace);
  protected readonly chat = inject(SessionChatStore);
  private readonly page = viewChild.required(PhonePageComponent);
  protected readonly session = computed(() => this.hub.selection() ? this.hub.store.selectedSession() : null);
  protected readonly current = computed(() => {
    const target = this.hub.selection();
    return !!target && this.chat.ownsSelection(target) && this.hub.nav.route() === this.route();
  });
  protected readonly agent = computed(() => {
    const state = this.chat.state();
    return state?.providers.find(item => item.id === state.provider)?.label || state?.provider || this.session()?.provider || 'Agent';
  });
  protected readonly writable = computed(() => this.current() && this.hub.scope() === this.hub.selection()?.scopeId &&
    !!this.chat.state() && !this.chat.readOnly() && !this.chat.confirmingLiveState() && !this.chat.loading() &&
    !this.chat.busy() && !this.chat.streamError() && !this.chat.offline());
  protected readonly canSend = computed(() => this.writable() && !this.chat.draftRestoring() && !this.chat.draftError() &&
    !!this.chat.draft().trim() && !this.chat.submissionBlocked() && !!this.hub.leads.known() && !this.hub.leads.reserved() &&
    !this.chat.state()?.permission && !this.chat.state()?.question);
  protected readonly feedback = signal('');
  protected readonly copied = signal<string | null>(null);
  protected readonly compose = signal(false);
  protected readonly queue = computed(() => this.chat.running() || !!this.chat.state()?.queueHeld);

  constructor() {
    effect(() => {
      const selection = this.hub.selection(), task = this.hub.task(), row = this.session(), place = this.route();
      if (!selection || !row || !task || selection.taskId !== place.taskId || selection.sessionId !== place.sessionId) return;
      const readOnly = task.state !== 'ready' || row.status === 'archived' || !!row.archivedAt;
      untracked(() => this.chat.open(selection, readOnly));
    });
    effect(() => {
      if (this.current() && !this.page().away() && this.chat.state()?.unseenCompletionAt && !this.chat.loading() &&
          !this.chat.confirmingLiveState() && !this.chat.offline()) untracked(() => void this.chat.markSeen());
    });
  }

  protected send(): void {
    if (!this.canSend() || this.compose()) return;
    this.page().jumpToLatest();
    void this.chat.submit({ text: this.chat.draft(), intent: this.queue() ? 'queue' : 'send', context: [] });
  }

  protected shortcut(event: KeyboardEvent): void {
    if (!event.isComposing && event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      this.send();
    }
  }

  protected decide(id: string, decision: 'approved' | 'denied'): void {
    if (this.writable() && this.chat.state()?.permission?.id === id) void this.chat.perform({ type: 'permission', id, decision });
  }

  protected file(path: string): void {
    const match = /^(.*?)(?:(?:#L|:)([1-9]\d{0,7})(?:(?:C|:)([1-9]\d{0,7}))?)?$/.exec(path);
    if (!match || !isTaskReviewPath(match[1])) { this.feedback.set('This file isn’t in the current task.'); return; }
    this.hub.nav.open({ screen: 'files', taskId: this.route().taskId, path: match[1],
      line: match[2] ? Number(match[2]) : undefined, column: match[3] ? Number(match[3]) : undefined });
  }

  protected link(url: string): void {
    const document = parseTaskArtefactLink(url);
    const app = taskAppLinkId(url), terminal = taskTerminalLinkId(url), taskId = this.route().taskId;
    if (document) this.hub.nav.open({ screen: 'artefacts', ...document });
    else if (terminal) this.hub.nav.open({ screen: 'terminal', taskId, runId: terminal });
    else if (app) this.hub.nav.open({ screen: 'apps', taskId, runId: app });
    else void this.copy(url, true);
  }

  protected async copy(text: string, link = false): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      if (!link) this.copied.set(text);
      this.feedback.set(link ? 'Link copied. Open it in your browser.' : 'Code copied.');
    } catch { this.feedback.set('Clipboard access is unavailable on this phone.'); }
  }
}
