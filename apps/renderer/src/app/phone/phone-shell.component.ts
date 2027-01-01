import {
  type AnimationCallbackEvent, ChangeDetectionStrategy, Component, DestroyRef, HostListener, inject,
} from '@angular/core';
import { SessionChatClient } from '../backend/session-chat-client.service';
import { LeadStore } from '../leads/lead.store';
import { DRAFT_DEVICE, SessionChatDrafts } from '../session-chat/session-chat-drafts';
import { SessionChatToolCache } from '../session-chat/session-chat-tool-details';
import { SessionChatWorkCache } from '../session-chat/session-chat-turn-work';
import { IconComponent } from '../ui';
import { WorkspaceResume } from '../workspace/workspace-resume';
import { WorkspaceStore } from '../workspace/workspace.store';
import { ChatComponent } from './chat/chat.component';
import { CodeComponent } from './code/code.component';
import { DeskComponent } from './desk/desk.component';
import { MachineComponent } from './host/machine.component';
import { PhoneConnection } from './host/phone-connection';
import { PhoneDevice } from './host/phone-device';
import { PhoneViewport } from './host/phone-viewport';
import { PhoneNavigation } from './navigation/phone-navigation';
import { phoneTabs, routePath } from './navigation/phone-route';
import { PhoneWorkspace } from './phone-workspace';
import { TerminalComponent } from './terminal/terminal.component';
import { ThreadDirectory } from './threads/thread-directory';
import { ThreadsComponent } from './threads/threads.component';
import { ToolsComponent } from './tools/tools.component';
import { ViewersComponent } from './viewers/viewers.component';
import { WorkComponent } from './work/work.component';
import { WorkPlaces } from './work/work-places';

@Component({
  selector: 'ex-phone-shell',
  changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [
    WorkspaceStore, LeadStore, SessionChatClient, SessionChatDrafts, SessionChatToolCache, SessionChatWorkCache,
    PhoneWorkspace, PhoneNavigation, ThreadDirectory, WorkPlaces,
    { provide: PhoneDevice, useFactory: () => {
      const connection = inject(PhoneConnection);
      return new PhoneDevice(connection.machine()!, () => connection.device ?? localStorage);
    } },
    { provide: DRAFT_DEVICE, useExisting: PhoneDevice },
    { provide: WorkspaceResume, useFactory: () => new WorkspaceResume(null) },
  ],
  imports: [
    IconComponent, MachineComponent, DeskComponent, ThreadsComponent, ChatComponent,
    WorkComponent, ToolsComponent, CodeComponent, TerminalComponent, ViewersComponent,
  ],
  templateUrl: './phone-shell.component.html',
  styleUrl: './phone-shell.component.css',
})
export class PhoneShellComponent {
  protected readonly hub = inject(PhoneWorkspace);
  protected readonly nav = this.hub.nav;
  protected readonly host = this.hub.connection;
  protected readonly viewport = inject(PhoneViewport);
  protected readonly tabs = phoneTabs;
  protected readonly path = routePath;
  private readonly drafts = inject(SessionChatDrafts);
  private readonly reduce = matchMedia('(prefers-reduced-motion: reduce)');
  private exit?: () => void;

  constructor() {
    const stop = () => this.exit?.();
    this.reduce.addEventListener('change', stop);
    inject(DestroyRef).onDestroy(() => {
      this.reduce.removeEventListener('change', stop);
      stop();
    });
  }

  protected async retrySave(): Promise<void> {
    const selection = this.hub.selection();
    if (!await this.host.device?.retry() || !selection || this.hub.selection() !== selection) return;
    // Reconcile the active composer's failed receipt. This retries only draft storage.
    const draft = this.drafts.entry(selection);
    if (draft.error()) draft.retry();
  }

  @HostListener('document:keydown', ['$event'])
  protected key(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.isComposing || event.key !== 'Escape') return;
    if (event.target instanceof HTMLElement && event.target.matches('input, textarea, [contenteditable=true]')) {
      event.target.blur();
    } else if (this.nav.canGoBack()) this.nav.back();
    else return;
    event.preventDefault();
  }

  protected leave(event: AnimationCallbackEvent): void {
    this.exit?.();
    const element = event.target;
    // Retained pixels are never a second interactive page. Inert also removes
    // them from accessibility navigation without hiding a still-focused child.
    element.setAttribute('inert', '');
    if (this.reduce.matches || !element.animate) { event.animationComplete(); return; }
    const travel = this.nav.motion();
    // Keep the text planes opaque during depth changes. The returning page
    // slides out over its parent, starting at its actual interrupted position.
    if (travel === 'back') element.setAttribute('data-return', '');
    const style = getComputedStyle(element);
    const from = { opacity: style.opacity, transform: style.transform };
    const duration = travel === 'back' ? '--dur-base' : travel === 'push' ? '--dur-slow' : '--dur-fast';
    const animation = element.animate([from, {
      opacity: travel === 'push' ? .74 : 1,
      transform: travel === 'back' ? 'translateX(100%)' : travel === 'push' ? 'translateX(-10%)' : 'none',
    }], {
      duration: parseFloat(style.getPropertyValue(duration)),
      easing: style.getPropertyValue('--ease-out').trim(), fill: 'both',
    });
    const finish = () => {
      if (this.exit !== finish) return;
      this.exit = undefined;
      animation.cancel();
      event.animationComplete();
    };
    this.exit = finish;
    animation.onfinish = animation.oncancel = finish;
  }
}
