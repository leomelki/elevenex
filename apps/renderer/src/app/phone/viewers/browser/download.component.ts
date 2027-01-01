import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, afterRenderEffect, computed, inject, output, signal, untracked, viewChild } from '@angular/core';
import { ThemeService } from '../../../shell/theme.service';
import { ButtonComponent, IconComponent } from '../../../ui';
import { SaveToFilesComponent, deliberate } from '../save-to-files.component';
import { BrowserSession } from './browser-session';
import type { DownloadReview } from './browser-wire';

@Component({
  selector: 'ex-phone-download',
  imports: [ButtonComponent, IconComponent, SaveToFilesComponent],
  templateUrl: './download.component.html',
  styleUrl: './download.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DownloadComponent {
  readonly tabs = output<void>();
  protected readonly browser = inject(BrowserSession);
  protected readonly item = this.browser.download()!;
  private readonly owner = inject(DestroyRef);
  private readonly epoch = this.browser.downloadEpoch();
  private readonly link = this.browser.link()!;
  private readonly heading = viewChild<ElementRef<HTMLElement>>('heading');
  private readonly trigger = viewChild('trigger', { read: ElementRef<HTMLButtonElement> });
  private readonly discardTrigger = viewChild<ElementRef<HTMLButtonElement>>('discardTrigger');
  protected readonly saving = viewChild(SaveToFilesComponent);
  protected readonly review = signal<DownloadReview | null>(null);
  protected readonly checking = signal(false);
  protected readonly discard = signal(false);
  protected readonly error = signal('');
  private readonly acknowledged = signal(false);
  protected readonly presented = computed(() => this.acknowledged() && this.item.tab.ready &&
    this.current() && this.browser.matches(this.item.tab));
  protected readonly current = () => !this.owner.destroyed && this.browser.session.current() &&
    this.browser.downloadEpoch() === this.epoch && this.browser.link() === this.link &&
    this.browser.session.hub.task()?.state === 'ready' && this.browser.download()?.request.id === this.item.request.id;
  protected readonly source = computed(() => ({
    reviewId: this.review()!.reviewId, link: this.link, current: this.current,
    started: () => this.browser.saveInterrupted.set(false),
    interrupted: () => this.browser.saveInterrupted.set(true),
  }));

  constructor() {
    this.owner.onDestroy(() => this.dismiss());
    let restore: 'discard' | 'review' | undefined;
    afterRenderEffect(() => {
      const heading = this.heading();
      if (!untracked(this.current)) return;
      if (heading) heading.nativeElement.focus();
      else if (restore === 'discard') this.discardTrigger()?.nativeElement.focus();
      else if (restore) this.trigger()?.nativeElement.focus();
      restore = heading ? this.discard() ? 'discard' : 'review' : undefined;
    });
    const { tab, supported, request, picking } = this.item;
    if (!supported || picking || tab.loading || tab.error || request.status !== 'ready' || !this.current()) return;
    // A viewer opened directly into a workflow has no canvas to publish
    // its initial panel layout. Wait for the acknowledged generation.
    const theme = inject(ThemeService);
    this.browser.onPanelVisible(() => {
      if (!this.current() || !this.browser.matches(tab)) return;
      void this.link.presentPanel(theme.theme()).then(() => {
        // Visibility can change during the acknowledgement. It gates the
        // control independently of the layout receipt for this panel.
        if (this.current()) this.acknowledged.set(true);
      }).catch(() => { if (this.current()) this.error.set('Couldn’t show this tab. Reopen it to try again.'); });
    });
  }

  protected async inspect(event: Event): Promise<void> {
    const { tab, request } = this.item;
    if (!deliberate(event) || !this.current() || !this.presented() || this.checking() || this.review() ||
        this.discard() || this.browser.busy() || !this.browser.matches(tab)) return;
    this.checking.set(true);
    this.error.set('');
    try {
      const result = await this.link.inspectDownload({ tabId: tab.id, requestId: request.id, generation: tab.generation }, request.name);
      if (this.current() && this.browser.matches(tab)) this.review.set(result);
      else this.link.dismissDownload(result.reviewId);
    } catch {
      if (this.current()) this.error.set('Couldn’t verify this download. Check the tab or use the desktop.');
    } finally { this.checking.set(false); }
  }

  protected dismiss(): void {
    const review = this.review();
    if (review) this.link.dismissDownload(review.reviewId);
    this.review.set(null);
    this.discard.set(false);
  }

  protected remove(event: Event): void {
    if (!deliberate(event) || !this.current() || !this.discard() || this.review()) return;
    const { tab, request } = this.item;
    this.discard.set(false);
    void this.browser.command({ kind: 'cancel-workflow', tabId: tab.id, requestId: request.id }, tab);
  }
}
