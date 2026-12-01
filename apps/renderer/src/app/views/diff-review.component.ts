import { A11yModule } from '@angular/cdk/a11y';
import { OverlayModule } from '@angular/cdk/overlay';
import { afterRenderEffect, ChangeDetectionStrategy, Component, computed, DestroyRef, ElementRef, inject, input, linkedSignal, output, signal, viewChild, viewChildren } from '@angular/core';
import { ButtonComponent, FoldComponent, IconComponent, IconButtonComponent } from '../ui';
import { ChangeListComponent } from './change-list.component';
import { DiffFileComponent } from './diff-file.component';
import { ChangeFile, DiffComment, DiffContextRequest, DiffFileContent, DiffFileRequest, DiffGapRequest, ReviewMode, fileName } from './view.models';

/** The navigator column's CSS width; its divider is an inset shadow. */
const NAVIGATOR_WIDTH = 264;

interface ReadingAnchor { readonly fileId: string; readonly lineId?: string; readonly offset: number }
interface GapAnchor {
  readonly request: DiffGapRequest;
  readonly remaining: number;
  readonly inset: number;
  readonly scrollTop: number;
}

@Component({
  selector: 'ex-diff-review',
  imports: [A11yModule, OverlayModule, ButtonComponent, FoldComponent, IconComponent, IconButtonComponent, ChangeListComponent, DiffFileComponent],
  templateUrl: './diff-review.component.html',
  styleUrl: './diff-review.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DiffReviewComponent {
  readonly files = input<readonly ChangeFile[]>([]);
  readonly fileOffset = input(0);
  readonly totalFiles = input<number>();
  readonly filePageRequested = output<-1 | 1>();
  protected readonly total = computed(() => this.totalFiles() ?? this.files().length);
  readonly contents = input<readonly DiffFileContent[]>([]);
  readonly activeFileId = input<string>();
  readonly mode = input<ReviewMode>('changes');
  readonly fullFilesAvailable = input(true);
  readonly wide = input(false);
  readonly showWideToggle = input(true);
  /** Set to false when the owner renders layout controls (split, wrap, wide) in its own header. */
  readonly layoutControls = input(true);
  /** Server-side file filter shown with the file list; null hides the field. */
  readonly filter = input<string | null>(null);
  readonly filterChange = output<string>();
  readonly wrap = input(true);
  readonly commentsEnabled = input(true);
  readonly openFilesAvailable = input(true);
  readonly largeAt = input(400);
  readonly splitAvailable = input(false);
  readonly split = input(false);
  readonly splitChange = output<boolean>();
  readonly showLint = input(true);
  readonly fileSelected = output<string>();
  readonly modeChange = output<ReviewMode>();
  readonly wrapChange = output<boolean>();
  readonly wideChange = output<boolean>();
  readonly viewedChange = output<{ fileId: string; rev?: string | number; viewed: boolean }>();
  readonly fileRequested = output<DiffFileRequest>();
  readonly contextRequested = output<DiffContextRequest>();
  readonly gapRequested = output<DiffGapRequest>();
  readonly commented = output<DiffComment>();
  readonly openFileRequested = output<string>();
  readonly exitRequested = output<void>();
  /**
   * The width this review comes to rest at while its host animates it, such as
   * an expanding side panel. Layout follows the destination, so the file
   * column, gutters and split open with the motion rather than partway through.
   */
  readonly settledWidth = input<number>();
  private readonly contentWidth = signal(0);
  private readonly reviewWidth = signal(Number.POSITIVE_INFINITY);
  private readonly scrollbarWidth = signal(0);
  private readonly layoutWidth = computed(() => this.settledWidth() ?? this.reviewWidth());
  /** The file navigator sidebar replaces the jump toolbar when the wide review has room for it. */
  protected readonly navigator = computed(() => this.wide() && this.layoutWidth() > 600);
  protected readonly roomy = computed(() => this.layoutWidth() >= 760);
  /**
   * Layout changes caused by entering or leaving wider review travel with the
   * panel; those from resizing the window or panel apply at once.
   */
  protected readonly layoutMotion = linkedSignal<{ wide: boolean; navigator: boolean; roomy: boolean }, boolean>({
    source: () => ({ wide: this.wide(), navigator: this.navigator(), roomy: this.roomy() }),
    computation: (next, previous) => previous !== undefined && previous.source.wide !== next.wide,
  });
  private readonly settledContentWidth = computed(() => {
    const settled = this.settledWidth();
    return settled === undefined ? this.contentWidth() : settled - (this.navigator() ? NAVIGATOR_WIDTH : 0) - this.scrollbarWidth();
  });
  /** Whether the diff column has, or is about to have, room for a side-by-side layout. */
  readonly canSplit = computed(() => this.splitAvailable() && !this.commentsEnabled() && this.settledContentWidth() >= 560);
  protected readonly sideBySide = computed(() => this.canSplit() && this.split());
  protected readonly names = fileName;
  protected readonly listOpen = linkedSignal({ source: this.navigator, computation: () => false });
  protected readonly stuckFileId = signal<string | undefined>(undefined);
  private readonly localSelected = signal<string | undefined>(undefined);
  protected readonly current = computed(() => this.files().find(file => file.id === (this.activeFileId() ?? this.localSelected())) ?? this.files()[0]);
  protected readonly selectedIndex = computed(() => Math.max(0, this.files().findIndex(file => file.id === this.current()?.id)));
  protected readonly pageStart = computed(() => Math.floor(this.selectedIndex() / 12) * 12);
  protected readonly visibleFiles = computed(() => this.files().slice(this.pageStart(), this.pageStart() + 12));
  protected readonly viewedCount = computed(() => this.files().filter(file => file.viewed && !file.changedSinceViewed).length);
  protected readonly contentMap = computed(() => {
    const mode = this.mode();
    const revisions = new Map(this.files().map(file => [file.id, file.rev]));
    const current = new Map<string, DiffFileContent>();
    for (const content of this.contents()) {
      if (content.mode === mode && revisions.has(content.fileId) && revisions.get(content.fileId) === content.rev) current.set(content.fileId, content);
    }
    return current;
  });
  protected readonly scroller = viewChild<ElementRef<HTMLElement>>('scroller');
  private readonly section = viewChild.required<ElementRef<HTMLElement>>('section');
  protected readonly fileElements = viewChildren<ElementRef<HTMLElement>>('fileCard');
  private readonly jumpButton = viewChild('filesOrigin', { read: ElementRef<HTMLButtonElement> });
  private readonly requested = new Map<string, string>();
  private observer?: IntersectionObserver;
  private observed: readonly HTMLElement[] = [];
  private targetId?: string;
  private scrollFrame?: number;
  private alignedScrollTop?: number;
  private anchor?: ReadingAnchor;
  private gapAnchor?: GapAnchor;
  private previousContents?: readonly DiffFileContent[];
  private previousMode?: ReviewMode;
  private previousWrap?: boolean;
  private previousSplit?: boolean;

  constructor() {
    inject(DestroyRef).onDestroy(() => this.observer?.disconnect());
    afterRenderEffect(onCleanup => {
      const root = this.scroller()?.nativeElement;
      if (!root) return;
      const schedule = () => this.scrolled();
      root.addEventListener('scroll', schedule, { passive: true });
      const section = this.section().nativeElement;
      const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(() => {
        this.contentWidth.set(root.clientWidth);
        this.reviewWidth.set(section.clientWidth);
        this.scrollbarWidth.set(root.offsetWidth - root.clientWidth);
        schedule();
      });
      observer?.observe(root);
      observer?.observe(section);
      const stream = root.querySelector('.stream');
      if (stream) observer?.observe(stream);
      onCleanup(() => {
        root.removeEventListener('scroll', schedule);
        observer?.disconnect();
        if (this.scrollFrame !== undefined) cancelAnimationFrame(this.scrollFrame);
        this.scrollFrame = undefined;
      });
    });
    afterRenderEffect(() => {
      const root = this.scroller()?.nativeElement;
      const elements = this.fileElements().map(reference => reference.nativeElement);
      const mode = this.mode();
      const visible = this.visibleFiles();
      const contents = this.contents();
      const wrap = this.wrap(), split = this.sideBySide();
      const ids = new Set(this.files().map(file => file.id));
      for (const id of this.requested.keys()) if (!ids.has(id) || this.contentMap().has(id)) this.requested.delete(id);
      if (!root) return;
      if (elements.length !== this.observed.length || elements.some((element, index) => element !== this.observed[index])) {
        this.observer?.disconnect();
        this.observed = elements;
        this.observer = new IntersectionObserver(entries => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const id = (entry.target as HTMLElement).dataset['fileId'];
            const file = this.files().find(item => item.id === id);
            if (file) this.requestVisible(file);
          }
        }, { root, rootMargin: '100% 0px' });
        elements.forEach(element => this.observer?.observe(element));
      }
      // Refresh visible requests on a revision or mode change without recreating the observer.
      const bounds = root.getBoundingClientRect();
      for (const element of elements) {
        const rectangle = element.getBoundingClientRect();
        if (rectangle.top < bounds.bottom + bounds.height && rectangle.bottom > bounds.top - bounds.height) {
          const file = visible.find(item => item.id === element.dataset['fileId']);
          if (file) this.requestVisible(file, mode);
        }
      }
      if (this.targetId) {
        const target = elements.find(element => element.dataset['fileId'] === this.targetId);
        if (target) this.align(target, { preserveSelection: true });
        this.targetId = undefined;
      } else if (this.previousContents !== contents || this.previousMode !== mode || this.previousWrap !== wrap || this.previousSplit !== split) {
        if (!this.restoreGapAnchor(root)) this.restoreAnchor();
      }
      this.previousContents = contents;
      this.previousMode = mode;
      this.previousWrap = wrap;
      this.previousSplit = split;
      this.updateStickyHeader(root);
      this.captureAnchor();
    });
  }

  /** Public navigation by stable identity, also usable by chips in the owning chat. */
  goTo(fileId: string, closeList = true): void {
    const file = this.files().find(item => item.id === fileId);
    if (!file) return;
    this.targetId = fileId;
    this.localSelected.set(fileId);
    this.fileSelected.emit(fileId);
    if (closeList) this.listOpen.set(false);
    this.requestVisible(file, this.mode(), 'selected');
    const existing = this.fileElements().find(element => element.nativeElement.dataset['fileId'] === fileId)?.nativeElement;
    if (existing) { this.align(existing, { preserveSelection: true }); this.targetId = undefined; }
  }

  protected step(direction: 1 | -1): void {
    const file = this.files()[this.selectedIndex() + direction];
    if (file) this.goTo(file.id);
    else if (this.hasAdjacentWindow(direction)) this.filePageRequested.emit(direction);
  }
  protected setPage(direction: 1 | -1): void {
    const file = this.files()[this.pageStart() + direction * 12];
    if (file) this.goTo(file.id);
    else if (this.hasAdjacentWindow(direction)) this.filePageRequested.emit(direction);
  }
  protected hasAdjacentWindow(direction: 1 | -1): boolean {
    return direction < 0 ? this.fileOffset() > 0 : this.fileOffset() + this.files().length < this.total();
  }
  protected clearFilter(): void {
    this.filterChange.emit('');
    this.jumpButton()?.nativeElement.focus();
  }
  protected menuFilterKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault();
      const file = this.files()[0];
      if (file) this.goTo(file.id);
    } else if (event.key === 'ArrowDown') {
      const list = (event.target as HTMLElement).closest('.file-menu')?.querySelector<HTMLElement>('[role="listbox"]');
      if (list) { event.preventDefault(); list.focus(); }
    }
  }
  protected setMode(mode: ReviewMode): void { if (mode !== this.mode()) { this.captureAnchor(); this.modeChange.emit(mode); } }
  protected toggleWrap(): void { this.captureAnchor(); this.wrapChange.emit(!this.wrap()); }
  protected requestGap(request: DiffGapRequest): void {
    this.captureAnchor();
    const root = this.scroller()?.nativeElement;
    const gap = this.findGap(request);
    if (root && gap?.model && gap.marker) {
      this.gapAnchor = { request, remaining: gap.model.remaining, scrollTop: root.scrollTop,
        inset: gap.marker.getBoundingClientRect().top - root.getBoundingClientRect().top };
    }
    this.gapRequested.emit(request);
  }

  private findGap({ fileId, row, rev }: DiffGapRequest) {
    const content = this.contentMap().get(fileId);
    if (content?.rev !== rev) return;
    const model = content?.hunks?.find(hunk => hunk.gap?.row === row)?.gap;
    const file = this.fileElements().find(ref => ref.nativeElement.dataset['fileId'] === fileId)?.nativeElement;
    const marker = file?.querySelector<HTMLElement>('[data-gap-row="' + row + '"]');
    return { model, marker };
  }

  private restoreGapAnchor(root: HTMLElement): boolean {
    const anchor = this.gapAnchor;
    if (!anchor) return false;
    const gap = this.findGap(anchor.request);
    if (!gap?.model || !gap.marker || gap.model.error) { this.gapAnchor = undefined; return false; }
    if (gap.model.remaining === anchor.remaining) return false;
    this.gapAnchor = undefined;
    // Keep the control and the newly revealed edge in view, even when the
    // browser would otherwise anchor to the old first changed line.
    const bottom = root.clientHeight - gap.marker.offsetHeight - 8;
    const viewportTop = root.getBoundingClientRect().top;
    const top = this.readingTop(viewportTop) - viewportTop;
    const inset = anchor.request.action === 'start' ? bottom
      : Math.min(anchor.inset, anchor.request.action === 'end' ? bottom - 80 : bottom);
    this.align(gap.marker, { inset: Math.max(top, inset), preserveSelection: true });
    return true;
  }
  protected requestContext(request: DiffContextRequest): void { this.captureAnchor(); this.contextRequested.emit(request); }
  protected viewFile(event: { fileId: string; rev?: string | number; viewed: boolean }): void {
    if (event.viewed) this.prepareCollapse(event.fileId);
    else this.captureAnchor();
    this.viewedChange.emit(event);
  }
  protected prepareCollapse(fileId: string): void {
    const element = this.fileElements().find(reference => reference.nativeElement.dataset['fileId'] === fileId)?.nativeElement;
    const root = this.scroller()?.nativeElement;
    // Collapse and Viewed share the same alignment while the sticky header is
    // still in place, so the disappearing body cannot pull earlier files down.
    if (element && root && element.getBoundingClientRect().top < root.getBoundingClientRect().top) this.align(element, { preserveSelection: true });
    this.captureAnchor();
  }
  private align(element: HTMLElement, options: { inset?: number; preserveSelection?: boolean } = {}): void {
    const root = this.scroller()?.nativeElement;
    if (root) {
      root.scrollTop += element.getBoundingClientRect().top - root.getBoundingClientRect().top - (options.inset ?? 0);
      // A short last file cannot reach the top. Its clamped scroll must not
      // replace the explicit selection with an earlier file still in view.
      this.alignedScrollTop = options.preserveSelection ? root.scrollTop : undefined;
    }
  }
  private captureAnchor(): string | undefined {
    const root = this.scroller()?.nativeElement;
    if (!root) return;
    const top = root.getBoundingClientRect().top;
    const readingTop = this.readingTop(top);
    const file = this.fileElements().find(reference => reference.nativeElement.getBoundingClientRect().bottom > readingTop)?.nativeElement;
    const fileId = file?.dataset['fileId'];
    if (!file || !fileId) return;
    // Unified rows have a live collection, so scrolling needs no new snapshot.
    const lines = this.sideBySide()
      ? file.querySelectorAll('[data-line-id]')
      : file.getElementsByClassName('line');
    let low = 0, high = lines.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (lines[mid]!.getBoundingClientRect().bottom <= readingTop) low = mid + 1;
      else high = mid;
    }
    const line = lines.item(low);
    this.anchor = { fileId, lineId: line?.getAttribute('data-line-id') ?? undefined, offset: (line ?? file).getBoundingClientRect().top - top };
    return fileId;
  }
  private restoreAnchor(): void {
    const anchor = this.anchor;
    const root = this.scroller()?.nativeElement;
    if (!root || !anchor) return;
    const file = this.fileElements().find(reference => reference.nativeElement.dataset['fileId'] === anchor.fileId)?.nativeElement;
    if (!file) return;
    const line = anchor.lineId ? file.querySelector<HTMLElement>(`[data-line-id="${CSS.escape(anchor.lineId)}"]`) : undefined;
    if (anchor.lineId && !line) return;
    const element = line ?? file;
    root.scrollTop += element.getBoundingClientRect().top - root.getBoundingClientRect().top - anchor.offset;
    if (this.alignedScrollTop !== undefined) this.alignedScrollTop = root.scrollTop;
  }
  private scrolled(): void {
    if (this.scrollFrame !== undefined) return;
    this.scrollFrame = requestAnimationFrame(() => {
      this.scrollFrame = undefined;
      const root = this.scroller()?.nativeElement;
      if (!root) return;
      this.updateStickyHeader(root);
      const id = this.captureAnchor();
      if (this.alignedScrollTop !== undefined && Math.abs(root.scrollTop - this.alignedScrollTop) < 1) return;
      this.alignedScrollTop = undefined;
      if (this.gapAnchor && Math.abs(root.scrollTop - this.gapAnchor.scrollTop) > 1) this.gapAnchor = undefined;
      if (id && id !== this.current()?.id) { this.localSelected.set(id); this.fileSelected.emit(id); }
    });
  }
  private nextChange(backwards: boolean): void {
    const root = this.scroller()?.nativeElement;
    if (!root) return;
    const viewportTop = root.getBoundingClientRect().top;
    const top = this.readingTop(viewportTop);
    const lines = Array.from(root.querySelectorAll<HTMLElement>('[data-kind="add"], [data-kind="del"]'));
    const line = backwards ? lines.reverse().find(element => element.getBoundingClientRect().top < top - 2) : lines.find(element => element.getBoundingClientRect().top > top + 2);
    if (line) this.align(line, { inset: top - viewportTop });
  }

  private readingTop(viewportTop: number): number {
    const header = this.fileElements()[0]?.nativeElement.querySelector('header');
    return viewportTop + (header?.getBoundingClientRect().height ?? 0);
  }

  private updateStickyHeader(root: HTMLElement): void {
    const top = root.getBoundingClientRect().top;
    const pinned = this.fileElements().find(reference => {
      const element = reference.nativeElement;
      const bounds = element.getBoundingClientRect();
      return bounds.top < top - .5 && bounds.bottom > top && !!element.querySelector('.file.open');
    });
    this.stuckFileId.set(pinned?.nativeElement.dataset['fileId']);
  }
  protected keydown(event: KeyboardEvent): void {
    if ((event.target as HTMLElement).matches('input, textarea, select, [contenteditable="true"]')) return;
    if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) { event.preventDefault(); this.step(event.key === 'ArrowDown' ? 1 : -1); }
    if (event.key.toLowerCase() === 'v' && !event.metaKey && !event.ctrlKey && !event.altKey) {
      const file = this.current();
      if (file) { event.preventDefault(); this.viewFile({ fileId: file.id, rev: file.rev, viewed: !(file.viewed && !file.changedSinceViewed) }); }
    }
    if (event.key === 'Escape') { event.preventDefault(); if (this.listOpen()) this.listOpen.set(false); else this.exitRequested.emit(); }
    if (event.key === 'F7') { event.preventDefault(); this.nextChange(event.shiftKey); }
    if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'r') { event.preventDefault(); this.wideChange.emit(!this.wide()); }
  }

  private requestVisible(file: ChangeFile, mode = this.mode(), reason: 'visible' | 'selected' = 'visible'): void {
    if (file.binary || file.large || file.status === 'D' || (file.viewed && !file.changedSinceViewed) || file.add + file.del > this.largeAt()) return;
    const content = this.contentMap().get(file.id);
    if (content && content.mode === mode && content.rev === file.rev) return;
    const key = JSON.stringify([file.rev, mode]);
    if (this.requested.get(file.id) === key) return;
    this.requested.set(file.id, key);
    this.fileRequested.emit({ fileId: file.id, rev: file.rev, mode, reason });
  }
}
