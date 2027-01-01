import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, input, signal, untracked } from '@angular/core';
import type { TaskArtefact } from '@elevenex/shared';
import { ButtonComponent, IconComponent } from '../../ui';
import { PhoneRefusal, type FilesStatus } from '../host/phone-gateway';
import type { BrowserLink } from './browser/browser-link';
import { ViewerSession } from './viewer-session';

interface Download {
  readonly reviewId: string;
  readonly link: BrowserLink;
  current(): boolean;
  started(): void;
  interrupted(): void;
}

const messages = {
  preparing: 'Preparing a copy…', pending: 'Review the file on this phone.', claimed: 'Waiting for Files…',
  saved: 'Saved to Files.', cancelled: 'Save cancelled.', expired: 'Save expired.', failed: 'Couldn’t save this file.',
  unknown: 'Save unconfirmed. Check Files before trying again.', checking: 'Checking the save…',
  cancelling: 'Stopping the save…', busy: 'Finish the other save or reopen this workspace.',
  unavailable: 'Save unavailable. Update Connect or use the desktop.',
  lost: 'No confirmation. Check Files before trying again.',
};

export function deliberate(event: Event): boolean {
  return event.isTrusted && event.currentTarget instanceof HTMLButtonElement && event.currentTarget.isConnected &&
    !event.currentTarget.disabled && !event.currentTarget.closest('[inert]') && !document.hidden &&
    Math.abs(performance.now() - event.timeStamp) < 5000;
}

@Component({
  selector: 'ex-phone-save',
  imports: [ButtonComponent, IconComponent],
  host: { '(document:visibilitychange)': 'visibility()', '(window:pagehide)': 'leave()' },
  templateUrl: './save-to-files.component.html',
  styleUrl: './save-to-files.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SaveToFilesComponent {
  readonly source = input.required<TaskArtefact | Download>();
  protected readonly download = computed(() => 'reviewId' in this.source());
  private readonly session = inject(ViewerSession);
  private readonly connection = this.session.hub.connection;
  private readonly scope = this.session.target.scopeId;
  private readonly owner = inject(DestroyRef);
  private operation?: string;
  private release?: () => void;
  private poll?: ReturnType<typeof setTimeout>;
  private expires = 0;
  private serial = 0;
  private observing = false;
  protected readonly cancelSent = signal(false);
  protected readonly phase = signal<keyof typeof messages | null>(null);
  protected readonly message = computed(() => {
    const phase = this.phase();
    return phase && messages[phase];
  });
  readonly pending = computed(() => ['preparing', 'pending', 'claimed', 'checking', 'cancelling', 'lost'].includes(this.phase() ?? ''));

  constructor() {
    this.owner.onDestroy(() => this.leave());
    effect(() => {
      const source = this.source();
      if (!this.session.current() || !this.connection.canSave() || this.session.hub.task()?.state !== 'ready' ||
          'reviewId' in source && !source.current()) untracked(() => this.leave());
    });
  }

  protected start(event: Event): void {
    const source = this.source(), taskId = this.session.target.taskId;
    if (!deliberate(event) || this.operation || !this.session.current() || !this.session.visible() ||
        this.session.hub.task()?.state !== 'ready' || !this.connection.canSave()) return;
    if ('reviewId' in source) {
      if (!source.current() || this.phase()) return;
    } else if (source.taskId !== taskId || !Number.isSafeInteger(source.revision) || source.revision < 1 ||
        !['text', 'markdown', 'chart'].includes(source.format)) return;
    const requestId = this.operation = crypto.randomUUID();
    this.cancelSent.set(false);
    this.phase.set('preparing');
    this.expires = Date.now() + 185_000;
    const release = this.connection.filesPicker(this.scope);
    if ('reviewId' in source) {
      source.started();
      source.link.choosing(true, true);
    }
    this.release = () => {
      release();
      if ('reviewId' in source) source.link.choosing(false);
    };
    void this.observe('start', 'reviewId' in source ? source.link.saveDownload(source.reviewId, requestId) :
      this.connection.files(this.scope, { action: 'report', taskId, requestId, revision: source.revision, artefactId: source.id }));
  }

  protected update(action: 'status' | 'cancel'): void {
    const requestId = this.operation;
    if (!requestId || document.hidden || !this.session.current() || this.phase() === 'cancelling' ||
        action === 'status' && this.observing) return;
    if (action === 'cancel') {
      if (this.cancelSent()) return;
      this.cancelSent.set(true);
      this.phase.set('cancelling');
    } else if (this.phase() === 'lost') this.phase.set('checking');
    void this.observe(action, this.connection.files(this.scope, { action, requestId }));
  }

  private async observe(action: 'start' | 'status' | 'cancel', reply: Promise<FilesStatus>): Promise<void> {
    clearTimeout(this.poll);
    const serial = ++this.serial;
    this.observing = true;
    let status: FilesStatus;
    try { status = await reply; }
    catch (error) {
      if (serial !== this.serial || !this.session.current()) return;
      this.observing = false;
      if (action === 'start') {
        if (error instanceof PhoneRefusal && [403, 404, 429].includes(error.status)) {
          this.phase.set(error.status === 429 ? 'busy' : 'unavailable');
          this.finish();
        } else this.update('status');
      } else {
        this.phase.set('lost');
        this.poll = setTimeout(() => {
          this.phase.set('unknown');
          this.finish();
        }, Math.max(0, this.expires - Date.now()));
      }
      return;
    }
    if (serial !== this.serial || !this.session.current()) return;
    this.observing = false;
    this.phase.set(status);
    if (!this.pending()) { this.finish(); return; }
    if (Date.now() >= this.expires) { this.phase.set('unknown'); this.finish(); return; }
    if (!document.hidden) this.poll = setTimeout(() => this.update('status'), 1000);
  }

  protected visibility(): void {
    // Native review can hide the WebView even before admission returns.
    // Native owns background cancellation. Only resume polling this same save.
    if (!this.operation || this.phase() === 'lost') return;
    if (document.hidden) clearTimeout(this.poll);
    else this.update('status');
  }

  private finish(): void {
    ++this.serial;
    this.observing = false;
    clearTimeout(this.poll);
    this.operation = undefined;
    this.release?.();
    this.release = undefined;
  }

  protected leave(): void {
    const requestId = this.operation;
    if (!requestId) return;
    this.finish();
    const source = this.source();
    if ('reviewId' in source && this.session.current()) {
      source.interrupted();
    }
    if (!this.cancelSent()) void this.connection.files(this.scope, { action: 'cancel', requestId }).catch(() => undefined);
    if (!this.owner.destroyed) this.phase.set('unknown');
  }
}
