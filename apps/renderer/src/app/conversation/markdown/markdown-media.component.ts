import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  input,
  output,
  signal,
} from "@angular/core";
import { ImageViewerComponent } from "./image-viewer.component";
import { MarkdownRecordingComponent } from "./markdown-recording.component";
import { safeMediaSource, type MarkdownAsset } from "./markdown-parser";
@Component({
  selector: "ex-markdown-media",
  imports: [ImageViewerComponent, MarkdownRecordingComponent],
  templateUrl: "./markdown-media.component.html",
  styleUrl: "./markdown-media.component.css",
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { "[class.compact]": "compact()" },
})
export class MarkdownMediaComponent {
  readonly path = input.required<string>();
  readonly caption = input("");
  readonly showCaption = input(true);
  readonly compact = input(false);
  readonly active = input(true);
  readonly asset = input<MarkdownAsset | null>();
  readonly openFile = output<string>();
  readonly openPage = output<string>();
  readonly viewerOpen = signal(false);
  readonly failedSource = signal<string | null>(null);
  // Retain the source and opener through the modal's exit, even if the asset updates.
  readonly viewer = signal<{ source: string; label: string; from: HTMLElement } | null>(null);
  readonly safeSource = computed(() => {
    const asset = this.asset();
    return asset && asset.kind !== "page"
      ? safeMediaSource(asset.src ?? "")
      : "";
  });
  readonly imageLoading = computed(() => { const asset = this.asset(); return asset?.kind === 'image' && !!asset.loading; });
  readonly pageTitle = computed(() => {
    const asset = this.asset();
    return (asset?.kind === 'page' ? asset.title : '') || this.caption() || this.path();
  });
  readonly imageSource = computed(() => {
    const asset = this.asset();
    const source = this.safeSource();
    return asset?.kind === 'image' && !asset.loading && !asset.error && source !== this.failedSource() ? source : '';
  });
  readonly imageSize = computed(() => {
    const asset = this.asset();
    return asset?.kind === 'image' && asset.w > 0 && asset.h > 0 ? asset : null;
  });
  readonly imageStatus = computed(() => {
    const asset = this.asset();
    if (asset?.kind === 'image' && asset.loading) return 'Loading image…';
    return asset?.kind === 'image' && asset.error ? asset.error : 'Image unavailable';
  });
  constructor() {
    effect(() => {
      if (!this.active()) this.viewerOpen.set(false);
    });
  }
  showViewer(from: HTMLElement): void {
    const source = this.imageSource();
    if (!this.active() || !source) return;
    this.viewer.set({ source, label: this.caption() || this.path(), from });
    this.viewerOpen.set(true);
  }
}
