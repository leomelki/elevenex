import { DOCUMENT } from '@angular/common';
import {
  ChangeDetectionStrategy, Component, DestroyRef, ElementRef, afterRenderEffect, computed, effect, inject, input,
  linkedSignal, untracked, viewChild,
} from '@angular/core';
import { SessionChatAttachments } from '../../session-chat/session-chat-attachments';
import { SessionChatMedia } from '../../session-chat/session-chat-media';
import { SessionChatStore } from '../../session-chat/session-chat.store';
import { ButtonComponent, IconComponent, StatusGlyphComponent } from '../../ui';
import { PhonePageComponent } from '../navigation/phone-page.component';
import { PhoneDevice } from '../host/phone-device';
import { pinLimit } from '../host/phone-pins';
import type { ThreadRoute } from '../navigation/phone-route';
import { ChatAgentsComponent } from './chat-agents.component';
import { ChatChangesComponent } from './chat-changes.component';
import { ChatComposerComponent } from './chat-composer.component';
import { ChatContentComponent } from './chat-content.component';
import { ChatContextComponent } from './chat-context.component';
import { ChatIncomingComponent } from './chat-incoming.component';
import { ChatDecisionComponent } from './chat-decision.component';
import { ChatMediaComponent } from './chat-media.component';
import { ChatPresetsComponent } from './chat-presets.component';
import { ChatPromptComponent } from './chat-prompt.component';
import { ChatQueueComponent } from './chat-queue.component';
import { ChatReadingDirective } from './chat-reading.directive';
import { ChatSession, type ChatPanel } from './chat-session';
import { ChatSettingsComponent } from './chat-settings.component';
import { ChatTurnComponent } from './chat-turn.component';
import { ChatWorkComponent } from './chat-work.component';

const titles: Record<ChatPanel['kind'], string> = {
  incoming: 'Review draft', reference: 'Edit reference',
  settings: 'Agent settings', presets: 'Presets', queue: 'Message queue', history: 'History',
  agents: 'Agents and activity', native: 'Agent history', context: 'Add context', decision: 'Needs you',
  stop: 'Stop turn', turn: 'Message actions', work: 'Activity', content: 'Original output',
  media: 'Attachment', changes: 'Turn changes', edit: 'Edit message', fork: 'New conversation',
};

@Component({
  selector: 'ex-phone-chat',
  changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [SessionChatStore, SessionChatAttachments, SessionChatMedia, ChatSession],
  imports: [
    PhonePageComponent, IconComponent, StatusGlyphComponent, ButtonComponent, ChatReadingDirective, ChatTurnComponent,
    ChatComposerComponent, ChatSettingsComponent, ChatPresetsComponent, ChatContextComponent, ChatDecisionComponent, ChatIncomingComponent,
    ChatQueueComponent, ChatMediaComponent, ChatPromptComponent, ChatWorkComponent, ChatChangesComponent, ChatContentComponent, ChatAgentsComponent,
  ],
  host: { '(keydown)': 'key($event)' },
  templateUrl: './chat.component.html',
  styleUrl: './chat.component.css',
})
export class ChatComponent {
  readonly route = input.required<ThreadRoute>();
  protected readonly session = inject(ChatSession);
  protected readonly hub = this.session.hub;
  protected readonly chat = this.session.chat;
  protected readonly titles = titles;
  protected readonly panel = this.session.panel;
  protected readonly pins = inject(PhoneDevice).pins;
  protected readonly pin = computed(() => this.pins.items().find(item =>
    item.sessionId === this.route().sessionId && item.taskId === this.route().taskId));
  protected readonly wrongProject = computed(() => {
    const task = this.hub.task(), project = this.pin()?.projectId;
    return !!task && project !== undefined && task.projectId !== project;
  });
  protected readonly pinnable = computed(() => {
    const row = this.row(), task = this.hub.task();
    return !!row && !!task && this.current() && !this.wrongProject() && !this.hub.error() &&
      (!!this.pin() || row.status !== 'archived' && !row.archivedAt && task.state !== 'finished');
  });
  protected readonly pinNotice = linkedSignal({ source: this.route, computation: () => '' });
  protected readonly returningToSource = computed(() => {
    const panel = this.panel();
    return panel?.kind === 'incoming' && panel.context.kind !== 'browser-image';
  });
  protected readonly query = linkedSignal({ source: this.panel, computation: () => '' });
  protected readonly history = computed(() => {
    const query = this.query().trim().toLocaleLowerCase();
    return this.session.turns().filter(turn => !query ||
      turn.prompt.toLocaleLowerCase().includes(query) || turn.answer.toLocaleLowerCase().includes(query)).reverse();
  });
  protected readonly selected = computed(() => {
    const panel = this.panel();
    // A successful rewrite can replace the original row before its command
    // returns. Keep that editor mounted until its own operation settles.
    if (panel?.kind === 'edit') return panel.turn;
    return panel && 'id' in panel ? this.session.turns().find(turn => turn.id === panel.id) : null;
  });
  protected readonly row = computed(() => this.hub.selection() ? this.hub.store.selectedSession() : null);
  protected readonly current = computed(() => !this.wrongProject() && !!this.session.target() && this.hub.nav.route() === this.route());
  protected readonly hasWork = computed(() => {
    const state = this.chat.state();
    return !!(state?.work.totalRunning || state?.work.recent.length || state?.work.sessions?.length || state?.delegation?.parent);
  });
  protected readonly page = viewChild.required(PhonePageComponent);
  private readonly reading = viewChild(ChatReadingDirective);
  private readonly settings = viewChild(ChatSettingsComponent);
  private readonly composer = viewChild(ChatComposerComponent);
  private readonly detail = viewChild<ElementRef<HTMLElement>>('detail');
  private readonly destroy = inject(DestroyRef);
  private destination?: string;

  constructor() {
    effect(() => {
      const route = this.route(), panel = this.panel();
      if (panel?.kind === 'incoming') {
        if (!this.current() || panel.route !== route || !this.session.matches(panel.target) || this.hub.error()) this.session.close();
        return;
      }
      if (!this.current() || !this.session.connected()) return;
      const transfer = this.session.handoff.take(this.hub, route);
      if (transfer && !panel && this.session.matches(transfer.target)) {
        this.session.open({ kind: 'incoming', route, target: transfer.target, context: transfer.context });
      }
    });
    effect(() => {
      const selection = this.hub.selection(), task = this.hub.task(), row = this.row(), place = this.route();
      if (!selection || !row || !task || this.wrongProject() || selection.taskId !== place.taskId || selection.sessionId !== place.sessionId ||
          this.hub.nav.route() !== place) return;
      const readOnly = task.state !== 'ready' || row.status === 'archived' || !!row.archivedAt;
      untracked(() => this.chat.open(selection, readOnly));
    });
    effect(() => {
      if (this.current() && this.session.connected() && !this.panel() && !this.page().away() && this.chat.state()?.unseenCompletionAt &&
          !this.chat.loading() && !this.chat.historyLoading() && !this.chat.historical() &&
          !this.chat.confirmingLiveState() && !this.chat.streamError()) untracked(() => void this.chat.markSeen());
    });

    // Keep a single current screen and leave the browser's tab history with
    // PhoneNavigation. Android WebView can also dismiss it via system Back.
    const view: (Window & { CloseWatcher?: new () => EventTarget & { destroy(): void } }) | null = inject(DOCUMENT).defaultView;
    const inDetail = computed(() => !!this.panel());
    effect(onCleanup => {
      if (!inDetail() || !view?.CloseWatcher) return;
      const watcher = new view.CloseWatcher();
      watcher.addEventListener('close', () => this.back());
      onCleanup(() => watcher.destroy());
    });
    let wasOpen = false;
    afterRenderEffect(() => {
      const panel = this.panel(), area = this.detail()?.nativeElement;
      untracked(() => {
        if (area && panel) {
          area.scrollTop = 0;
          area.focus({ preventScroll: true });
          if (panel.kind === 'settings' && panel.modes) this.settings()?.showModes();
        } else if (wasOpen && this.current()) {
          if (this.destination) this.reading()?.jump(this.destination);
          else this.session.restoreFocus(this.composer()?.field()?.nativeElement);
          this.destination = undefined;
        }
        wasOpen = !!panel;
      });
    });
  }

  protected togglePin(): void {
    const pin = this.pin(), task = this.hub.task(), row = this.row();
    if (!this.pinnable() || !task || !row || !this.session.connected()) return;
    this.pinNotice.set('');
    if (pin) this.pins.remove(pin);
    else if (this.pins.items().length >= pinLimit) this.pinNotice.set('8 pins on this phone. Unpin one in Threads → All first.');
    else if (this.pins.items().some(item => item.sessionId === row.id)) {
      this.pinNotice.set('This chat number has an older pin. Remove it in Threads → All first.');
    } else this.pins.add({ projectId: task.projectId, taskId: task.id, sessionId: row.id });
  }

  protected key(event: KeyboardEvent): void {
    if (!this.panel() || event.defaultPrevented || event.isComposing || event.key !== 'Escape') return;
    if (event.target instanceof HTMLElement && event.target.matches('input, textarea, select')) return;
    event.preventDefault();
    this.back();
  }

  protected back(): void {
    if (this.returningToSource()) this.hub.nav.back();
    else this.session.close();
  }

  protected jump(id: string): void {
    this.destination = id;
    this.session.close();
  }

  protected adjacent(direction: 'older' | 'newer'): void {
    this.reading()?.page(direction);
  }

  protected async latest(): Promise<void> {
    const target = this.session.connected(), panel = this.panel();
    if (!this.current()) return;
    if (this.chat.historical()) {
      if (!target || this.chat.loading() || this.chat.historyLoading() || !await this.chat.refresh() ||
          !this.session.matches(target) || this.panel() !== panel || this.destroy.destroyed) return;
    }
    if (this.panel()) this.session.close();
    this.reading()?.release();
    this.page().jumpToLatest();
  }

  protected async stop(panel: Extract<ChatPanel, { kind: 'stop' }>): Promise<void> {
    const state = this.chat.state();
    if (this.panel() !== panel || !state?.canInterrupt || this.session.activePrompt() !== panel.prompt ||
        !this.session.matches(panel.target)) return;
    if (await this.session.perform({ type: 'stop' }) && this.panel() === panel) this.session.close();
  }
}
