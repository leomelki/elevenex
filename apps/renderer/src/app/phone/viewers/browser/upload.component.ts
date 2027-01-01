import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { ThemeService } from '../../../shell/theme.service';
import { ButtonComponent, IconComponent } from '../../../ui';
import { BrowserSession } from './browser-session';
import type { ChooserTarget } from './browser-link';

const chunk = 48 * 1024;
const unknownOutcome = 'The site may have received the files. Check the page before trying again.';

@Component({
  selector: 'ex-phone-upload',
  host: { '(document:visibilitychange)': 'resumePicker()' },
  imports: [ButtonComponent, IconComponent],
  templateUrl: './upload.component.html',
  styleUrl: './upload.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class UploadComponent {
  protected readonly browser = inject(BrowserSession);
  private readonly owner = inject(DestroyRef);
  private readonly theme = inject(ThemeService);
  private readonly link = this.browser.link()!;
  private readonly epoch = this.browser.uploadEpoch();
  private readonly tab = this.browser.upload()!.tab;
  protected readonly request = this.browser.upload()!.request;
  protected readonly target: ChooserTarget = {
    tabId: this.tab.id, generation: this.tab.generation, requestId: this.request.id, origin: new URL(this.tab.url).origin,
  };
  protected readonly files = signal<readonly File[]>([]);
  protected readonly total = computed(() => this.files().reduce((sum, file) => sum + file.size, 0));
  protected readonly phase = signal<'checking' | 'ready' | 'sharing' | 'finishing' | 'failed' | 'cancelled'>('checking');
  protected readonly error = signal('');
  protected readonly sent = signal(0);
  protected readonly enabled = computed(() => this.phase() === 'ready' && !this.browser.busy() &&
    this.browser.session.visible() && this.browser.session.hub.task()?.state === 'ready');
  private token?: string;
  private reader?: FileReader;
  private suspendedPicker?: HTMLInputElement;

  constructor() {
    this.owner.onDestroy(() => {
      this.clear();
      if (this.phase() === 'sharing' && this.browser.link() === this.link && this.browser.session.current()) {
        this.browser.notice.set('Sharing stopped because the request changed.');
      }
    });
    this.browser.onPanelVisible(() => {
      if (this.phase() === 'checking') void this.prepare();
    });
  }

  private current(): boolean {
    return !this.owner.destroyed && this.browser.link() === this.link && this.browser.uploadEpoch() === this.epoch &&
      this.browser.upload()?.request.id === this.request.id && this.browser.matches(this.tab) &&
      !this.browser.state()?.picking && this.browser.session.hub.task()?.state === 'ready' && !document.hidden;
  }

  private async prepare(): Promise<void> {
    this.phase.set('checking');
    this.error.set('');
    try {
      if (!this.current() || this.tab.loading || this.tab.error || this.tab.workflows?.length !== 1) throw new Error();
      // A reopened viewer has no surface to publish its first foreground layout.
      // A changed generation mounts a fresh review before the picker is enabled.
      if (!this.tab.ready) {
        await this.link.layout({
          width: Math.min(2560, Math.max(100, window.innerWidth)), height: Math.min(1600, Math.max(100, window.innerHeight)),
          visible: true, interactive: true, pixelRatio: Math.max(1, Math.min(2, window.devicePixelRatio || 1)),
          colorScheme: this.theme.theme(),
        });
        if (this.current()) throw new Error();
        return;
      }
      const token = await this.link.chooser(this.target, { part: { kind: 'check' } });
      if (!this.current() || this.phase() !== 'checking') return;
      this.token = token;
      this.phase.set('ready');
    } catch {
      if (this.owner.destroyed || this.phase() !== 'checking') return;
      this.phase.set('failed');
      this.error.set('Couldn’t verify this file request. Only the main page can receive files. Cancel or try again on the desktop.');
    }
  }

  protected choosing(open: boolean): void {
    if (!this.owner.destroyed && this.browser.link() === this.link) this.link.choosing(open && this.enabled() && this.current());
  }

  protected resumePicker(): void {
    if (!document.hidden && this.suspendedPicker) this.select(this.suspendedPicker);
  }

  protected select(input: HTMLInputElement): void {
    // Some WebViews deliver change before reporting that Files has returned.
    // Leave the selection in the native control until this same review is visible.
    if (document.hidden && !this.owner.destroyed) { this.suspendedPicker = input; return; }
    this.suspendedPicker = undefined;
    this.choosing(false);
    const list = input.files;
    const count = list?.length ?? 0;
    const files = list && count <= 16 ? Array.from(list) : [];
    input.value = '';
    if (!count || !this.current() || !this.enabled()) return;
    this.files.set([]);
    this.error.set('');
    if (count > (this.request.multiple ? 16 : 1)) this.error.set(this.request.multiple ? 'Choose up to 16 files.' : 'Choose one file.');
    else if (files.some(({ name, size }) => !name.trim() || name.length > 200 || name === '.' || name === '..' ||
      /[\\/:\p{Cc}\p{Bidi_Control}\p{Cs}\p{Zl}\p{Zp}]/u.test(name) || !Number.isSafeInteger(size) || size < 0)) {
      this.error.set('Choose files with simple names of up to 200 characters.');
    } else if (files.reduce((sum, file) => sum + file.size, 0) > 32 * 1024 * 1024) {
      this.error.set('These files exceed 32 MiB. Choose smaller files.');
    } else this.files.set(files);
  }

  private read(slice: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = this.reader = new FileReader();
      reader.onabort = reader.onerror = () => reject(new Error('File unavailable'));
      reader.onload = () => {
        if (!(reader.result instanceof ArrayBuffer) || reader.result.byteLength !== slice.size) { reject(new Error()); return; }
        resolve(btoa(String.fromCharCode(...new Uint8Array(reader.result))));
      };
      reader.readAsArrayBuffer(slice);
    });
  }

  private clear(): void {
    this.suspendedPicker = undefined;
    if (!this.owner.destroyed || this.token) this.link.choosing(false);
    this.token = undefined;
    this.reader?.abort();
    this.reader = undefined;
    this.files.set([]);
  }

  protected async share(): Promise<void> {
    const files = this.files(), token = this.token;
    if (!files.length || !token || !this.enabled() || !this.current()) return;
    this.phase.set('sharing');
    this.choosing(false);
    const guard = () => {
      if (!this.current() || this.phase() !== 'sharing' || token !== this.token) throw new Error();
    };
    try {
      // Files may have suspended the WebView. Confirm this lease before even
      // sending names. No automatic retry of any part, including the first one.
      await this.link.chooser(this.target, { token, part: { kind: 'verify' } });
      guard();
      await this.link.chooser(this.target, { token, part: { kind: 'upload-start', files: files.map(({ name, size }) => ({ name, size })) } });
      for (const [index, file] of files.entries()) {
        for (let offset = 0; offset < file.size; offset += chunk) {
          guard();
          const slice = file.slice(offset, offset + chunk);
          const data = await this.read(slice);
          guard();
          await this.link.chooser(this.target, { token, part: { kind: 'upload-chunk', index, offset, data } });
          guard();
          this.sent.update(n => n + slice.size);
        }
      }
      guard();
      this.phase.set('finishing');
      this.browser.submitting = { tab: this.tab, requestId: this.request.id };
      await this.link.chooser(this.target, { token, part: { kind: 'upload-finish' } });
      // Removal can be published before the receipt. Confirm the same page
      // still owns the viewer and the request has really gone away.
      if (this.browser.link() !== this.link || this.browser.submitting?.tab !== this.tab || !this.browser.matches(this.tab)) throw new Error();
      await this.link.read();
      if (this.browser.link() !== this.link || this.browser.submitting?.tab !== this.tab ||
          !this.browser.matches(this.tab) || this.browser.tab()?.workflows?.length ||
          this.browser.tab()?.loading || !this.browser.tab()?.ready || this.browser.session.hub.task()?.state !== 'ready') throw new Error();
      this.browser.notice.set('Files shared with ' + this.target.origin + '.');
    } catch {
      if (this.phase() === 'cancelled') return;
      const finishing = this.phase() === 'finishing';
      if (finishing && this.browser.session.current() && (!this.browser.link() || this.browser.link() === this.link)) {
        this.browser.notice.update(message => [message, unknownOutcome].filter(Boolean).join(' '));
      }
      if (!this.owner.destroyed && this.browser.link() === this.link && this.browser.uploadEpoch() === this.epoch) {
        this.phase.set('failed');
        this.error.set(finishing ? '' : 'Sharing stopped. Cancel this request and choose files again on the page.');
      }
    } finally {
      if (this.browser.submitting?.tab === this.tab) this.browser.submitting = undefined;
      this.clear();
    }
  }

  protected cancel(): void {
    if (this.owner.destroyed || this.browser.busy() || this.browser.link() !== this.link ||
        this.browser.uploadEpoch() !== this.epoch || this.browser.upload()?.request.id !== this.request.id ||
        this.phase() === 'finishing' || this.phase() === 'cancelled') return;
    this.phase.set('cancelled');
    this.clear();
    void this.browser.command({ kind: 'cancel-workflow', tabId: this.tab.id, requestId: this.request.id }, this.tab);
  }
}
