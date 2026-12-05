import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  input,
  output,
  signal,
} from "@angular/core";
import { IconButtonComponent } from "../../ui";
import { ImageViewerComponent } from "./image-viewer.component";
import { MarkdownMediaComponent } from "./markdown-media.component";
import {
  safeMediaSource,
  type MarkdownAssetResolver,
  type MarkdownEmbed,
  type MarkdownAsset,
} from "./markdown-parser";
interface GroupSlot extends MarkdownEmbed {
  readonly asset: MarkdownAsset | null | undefined;
  readonly image: GroupImage | null;
  readonly width: number | null;
  readonly ratio: number | null;
  readonly loading: boolean;
  readonly status: string;
}
interface GroupImage {
  readonly path: string;
  readonly caption: string;
  readonly src: string;
  readonly w: number;
  readonly h: number;
}
@Component({
  selector: "ex-markdown-media-group",
  imports: [IconButtonComponent, ImageViewerComponent, MarkdownMediaComponent],
  templateUrl: "./markdown-media-group.component.html",
  styleUrl: "./markdown-media-group.component.css",
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class MarkdownMediaGroupComponent {
  readonly items = input.required<readonly MarkdownEmbed[]>();
  readonly resolve = input<MarkdownAssetResolver>();
  readonly active = input(true);
  readonly openFile = output<string>();
  readonly openPage = output<string>();
  readonly viewer = signal<{ from: HTMLElement; image: GroupImage } | null>(null);
  private readonly viewerPath = signal('');
  private readonly failedSources = signal<ReadonlySet<string>>(new Set());
  readonly viewerOpen = signal(false);
  readonly wipe = signal(50);
  // The keyed slots exist before the confined resolver has any bytes.
  readonly slots = computed<readonly GroupSlot[]>(() => this.items().map(item => {
    const asset = this.resolve()?.(item.path);
    const source = asset?.kind === 'image' ? safeMediaSource(asset.src) : '';
    const loading = !!asset && asset.kind !== 'page' && !!asset.loading;
    const error = asset && asset.kind !== 'page' ? asset.error : undefined;
    const image = asset?.kind === 'image' && source && !loading && !error && !this.failedSources().has(source)
      ? { ...item, src: source, w: asset.w, h: asset.h } : null;
    const size = asset?.kind === 'image' && asset.w > 0 && asset.h > 0 ? asset : null;
    return {
      ...item, asset, image, width: size?.w ?? null, ratio: size ? size.w / size.h : null,
      loading, status: loading ? 'Loading image…' : error || 'Image unavailable',
    };
  }));
  readonly images = computed<readonly GroupImage[]>(() => this.slots().flatMap(slot => slot.image ? [slot.image] : []));
  readonly comparison = computed(() => {
    const slots = this.slots();
    return slots.length === 2 &&
      /^before\b/i.test(slots[0]?.caption ?? '') && /^after\b/i.test(slots[1]?.caption ?? '') &&
      slots.every(({ asset }) => !asset || asset.kind === 'image');
  });
  readonly comparisonReady = computed(() => this.images().length === 2);
  readonly comparisonRatio = computed(() => {
    const [before, after] = this.slots();
    return Math.max(before?.ratio ?? 0, after?.ratio ?? 0) || null;
  });
  readonly viewerIndex = computed(() => Math.max(0, this.images().findIndex(image => image.path === this.viewerPath())));
  readonly current = computed(() => this.images()[this.viewerIndex()] ?? this.viewer()?.image);
  constructor() {
    effect(() => {
      if (!this.active() || !this.images().length) this.viewerOpen.set(false);
    });
  }
  failed(source: string): void {
    this.failedSources.update(previous => new Set([...previous, source]));
  }
  open(path: string, from: HTMLElement): void {
    if (!this.active()) return;
    const image = this.images().find(image => image.path === path);
    if (!image) return;
    this.viewer.set({ from: from.querySelector('button') ?? from, image });
    this.viewerPath.set(path);
    this.viewerOpen.set(true);
  }
  openUnavailable(slot: GroupSlot): void {
    if (slot.asset?.kind === 'page') this.openPage.emit(slot.path);
    else this.openFile.emit(slot.path);
  }
  step(delta: number): void {
    const count = this.images().length;
    if (count)
      this.viewerPath.set(this.images()[(this.viewerIndex() + delta + count) % count]!.path);
  }
  changeWipe(event: Event): void {
    if (event.target instanceof HTMLInputElement)
      this.wipe.set(Number(event.target.value));
  }
}
