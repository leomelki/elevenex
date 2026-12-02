import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { DomSanitizer } from '@angular/platform-browser';
import { ThemeService } from '../shell/theme.service';
import { ARTEFACT_PREVIEW_DOMAIN } from './preview-domain';
import { readArtefactFrameMessage, safeArtefactFrameUrl, type ArtefactReference } from './artefact-model';

export type ArtefactFrameStatus = 'opening' | 'ready' | 'failed';

/** After `load`, the trusted script must answer within this grace period. */
export const ARTEFACT_FRAME_READY_GRACE_MS = 2500;
/** A lease that never even loads fails after this long. */
export const ARTEFACT_FRAME_OPEN_TIMEOUT_MS = 15000;

/**
 * Hosts one sandboxed HTML artefact on an isolated origin. Messages from the
 * page are untrusted and can update only preview state.
 * Only that script's `ready` reveals the page: `load` alone may be a Chromium
 * error page, so a page that loads without answering is reported as failed.
 */
@Component({
  selector: 'ex-artefact-frame',
  template: `@if (source(); as src) {
      <iframe
        #frame
        [src]="src"
        [title]="title()"
        sandbox="allow-scripts allow-same-origin"
        referrerpolicy="no-referrer"
        [class.ready]="status() === 'ready'"
        (load)="loaded()"
      ></iframe>
    }`,
  styles: `
    :host { display: flex; flex: 1; min-width: 0; min-height: 0; }
    iframe {
      flex: 1;
      width: 100%;
      height: 100%;
      min-width: 0;
      border: 0;
      background: var(--surface);
      opacity: 0;
      transition: opacity var(--dur-fast) var(--ease-out);
    }
    iframe.ready { opacity: 1; }
    @media (prefers-reduced-motion: reduce) { iframe { transition: none; } }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '[attr.aria-busy]': "status() === 'opening'" },
})
export class ArtefactFrameComponent {
  readonly url = input.required<string>();
  readonly title = input.required<string>();
  /** 1 fits the page at its default responsive width; 0.5–2. */
  readonly zoom = input(1);
  readonly part = input<string | null>(null);
  readonly statusChange = output<ArtefactFrameStatus>();
  readonly selectionChange = output<ArtefactReference | null>();

  private readonly sanitizer = inject(DomSanitizer);
  private readonly theme = inject(ThemeService).theme;
  private readonly frame = viewChild<ElementRef<HTMLIFrameElement>>('frame');
  /** The lease URL whose script has reported ready. A new URL is a new document. */
  private readonly readyUrl = signal<string | null>(null);
  private readonly failedUrl = signal<string | null>(null);
  private lastPart: string | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;

  private readonly previewDomain = inject(ARTEFACT_PREVIEW_DOMAIN);
  readonly safeUrl = computed(() => safeArtefactFrameUrl(this.url(), this.previewDomain));
  protected readonly source = computed(() => {
    const url = this.safeUrl();
    return url ? this.sanitizer.bypassSecurityTrustResourceUrl(url) : null;
  });
  readonly status = computed<ArtefactFrameStatus>(() => this.readyUrl() === this.url() ? 'ready'
    : this.failedUrl() === this.url() ? 'failed' : 'opening');

  constructor() {
    const receive = (event: MessageEvent) => {
      const target = this.frame()?.nativeElement.contentWindow;
      const url = this.safeUrl();
      if (!url || !target || event.source !== target || event.origin !== new URL(url).origin) return;
      const message = readArtefactFrameMessage(event.data);
      if (message?.type === 'ready') {
        // A slow script that answers after the grace period still recovers the page.
        clearTimeout(this.timer);
        const initial = this.readyUrl() !== this.url();
        this.readyUrl.set(this.url());
        this.selectionChange.emit(message.page ? { page: message.page } : null);
        this.post(initial);
      } else if (message?.type === 'selection') {
        this.selectionChange.emit(message.quote || message.page
          ? { ...(message.part ? { part: message.part } : {}), ...(message.page ? { page: message.page } : {}),
              ...(message.quote ? { quote: message.quote } : {}) }
          : null);
      }
    };
    window.addEventListener('message', receive);
    inject(DestroyRef).onDestroy(() => {
      window.removeEventListener('message', receive);
      clearTimeout(this.timer);
    });

    effect(() => {
      this.url();
      untracked(() => this.expect(ARTEFACT_FRAME_OPEN_TIMEOUT_MS));
    });
    effect(() => this.statusChange.emit(this.status()));
    effect(() => {
      // Track every display input; send only after this document's script is listening.
      this.zoom();
      this.part();
      this.theme();
      if (this.readyUrl() === this.url()) this.post();
    });
  }

  protected loaded(): void {
    if (this.status() !== 'ready') this.expect(ARTEFACT_FRAME_READY_GRACE_MS);
  }

  /** Fail the current lease unless its script answers within `delay`. */
  private expect(delay: number): void {
    clearTimeout(this.timer);
    const url = this.url();
    if (this.readyUrl() === url) return;
    this.timer = setTimeout(() => {
      if (this.url() === url && this.readyUrl() !== url) this.failedUrl.set(url);
    }, delay);
  }

  private post(initial = false): void {
    const part = this.part();
    const partChanged = initial || part !== this.lastPart;
    this.lastPart = part;
    const url = this.safeUrl();
    if (!url) return;
    this.frame()?.nativeElement.contentWindow?.postMessage({
      type: 'elevenex-artefact:display',
      zoom: this.zoom(),
      ...(partChanged ? { part } : {}),
      theme: this.theme(),
    }, new URL(url).origin);
  }
}
