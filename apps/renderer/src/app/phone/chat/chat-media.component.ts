import { ChangeDetectionStrategy, Component, ElementRef, afterRenderEffect, computed, inject, input, signal, viewChild } from '@angular/core';
import { isTaskReviewPath } from '@elevenex/shared';
import { safeMediaSource, type MarkdownAsset } from '../../conversation';
import { IconComponent } from '../../ui';
import { ChatSession } from './chat-session';

/** Phone-owned touch target for a confined asset. The resolver, never the
 * supplied path, is the source of bytes. Playback exists only on its screen. */
@Component({
  selector: 'ex-phone-chat-media',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [IconComponent],
  templateUrl: './chat-media.component.html',
  styleUrl: './chat-media.component.css',
})
export class ChatMediaComponent {
  readonly asset = input<MarkdownAsset | null>();
  readonly path = input.required<string>();
  readonly caption = input('');
  readonly expanded = input(false);
  protected readonly session = inject(ChatSession);
  protected readonly label = computed(() => this.caption() || this.path());
  protected readonly zoomed = signal(false);
  private readonly failedSource = signal('');
  protected readonly failed = computed(() => !!this.source() && this.source() === this.failedSource());
  private readonly video = viewChild<ElementRef<HTMLVideoElement>>('video');
  protected readonly visual = computed(() => {
    const asset = this.asset();
    return asset && asset.kind !== 'page' ? asset : null;
  });
  protected readonly source = computed(() => {
    const media = this.visual();
    if (!media?.src || media.error || media.loading || !media.src.startsWith('data:' + media.kind + '/')) return '';
    return safeMediaSource(media.src);
  });
  protected readonly canOpen = computed(() => isTaskReviewPath(this.path()) && !/^[a-z][\w+.-]*:/i.test(this.path()));

  constructor() {
    afterRenderEffect(onCleanup => {
      const element = this.video()?.nativeElement;
      if (!element) return;
      onCleanup(() => {
        element.pause();
        element.removeAttribute('src');
        element.load();
      });
    });
  }

  protected fail(): void { this.failedSource.set(this.source()); }

  protected open(): void {
    const target = this.session.connected(), asset = this.visual();
    if (asset && target && this.source() && !this.failed()) {
      this.session.open({ kind: 'media', target, asset, path: this.path(), caption: this.label() });
    }
  }
}
