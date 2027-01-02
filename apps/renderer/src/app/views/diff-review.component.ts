import { A11yModule } from '@angular/cdk/a11y';
import type { ListRange } from '@angular/cdk/collections';
import { OverlayModule } from '@angular/cdk/overlay';
import { afterRenderEffect, ChangeDetectionStrategy, Component, computed, ElementRef, input, linkedSignal, output, signal, untracked, viewChild, viewChildren } from '@angular/core';
import { ButtonComponent, FoldComponent, IconComponent, IconButtonComponent, KeysPipe, SkeletonComponent } from '../ui';
import { ChangeListComponent } from './change-list.component';
import { DiffFileComponent, type DiffFileBookmark } from './diff-file.component';
import { DiffStreamLayout, ESTIMATED_DIFF_HEIGHT } from './diff-stream-layout';
import { ChangeFile, DiffReviewViewport, DiffComment, DiffContextRequest, DiffFileContent, DiffFileRequest, DiffGapRequest, ReviewMode, fileName } from './view.models';

/** The navigator column's CSS width; its divider is an inset shadow. */
const NAVIGATOR_WIDTH = 264;

interface ReadingAnchor {
  readonly index: number;
  readonly fileId?: string;
  readonly lineId?: string;
  readonly offset: number;
  readonly change?: { readonly id: string; readonly offset: number };
}
interface GapAnchor {
  readonly request: DiffGapRequest;
  readonly remaining: number;
  readonly inset: number;
  readonly scrollTop: number;
}

@Component({
  selector: 'ex-diff-review',
  imports: [A11yModule, OverlayModule, ButtonComponent, FoldComponent, IconComponent, IconButtonComponent, KeysPipe, ChangeListComponent, DiffFileComponent, SkeletonComponent],
  templateUrl: './diff-review.component.html',
  styleUrl: './diff-review.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DiffReviewComponent {
  readonly files = input<readonly (ChangeFile | undefined)[]>([]);
  /** A new comparison or filtered result starts a fresh stream. */
  readonly comparisonKey = input<object | string>();
  readonly paged = input(false);
  readonly viewedTotal = input<number>();
  readonly viewportChange = output<DiffReviewViewport>();
  protected readonly total = computed(() => this.files().length);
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
  private readonly indexById = computed(() => {
    const indices = new Map<string, number>();
    this.files().forEach((file, index) => { if (file) indices.set(file.id, index); });
    return indices;
  });
  private readonly activeIndex = computed(() => this.indexById().get(this.activeFileId() ?? ''));
  protected readonly selectedIndex = linkedSignal(() => this.activeIndex() ?? 0);
  protected readonly current = computed(() => this.files()[this.selectedIndex()]);
  private readonly layout = computed(() => {
    this.comparisonKey();
    return new DiffStreamLayout(this.total());
  });
  protected readonly bookmarks = computed(() => {
    this.comparisonKey();
    return new Map<string, DiffFileBookmark>();
  });
  protected readonly window = linkedSignal({
    source: this.layout,
    computation: layout => layout.window(layout.offset(untracked(this.selectedIndex), 8), 600, 8),
    equal: (a, b) => a.start === b.start && a.end === b.end && a.before === b.before && a.after === b.after,
  });
  protected readonly visibleFiles = computed(() => {
    const { start, end } = this.window(), files = this.files();
    return Array.from({ length: end - start }, (_, offset) => ({ index: start + offset, file: files[start + offset] }));
  });
  protected readonly navigatorRange = signal<ListRange | undefined>(undefined);
  protected readonly placeholderHeight = ESTIMATED_DIFF_HEIGHT;
  protected readonly viewedCount = computed(() => this.viewedTotal() ?? this.files().reduce((n, file) =>
    n + (file?.viewed && !file.changedSinceViewed ? 1 : 0), 0));
  protected readonly contentMap = computed(() => {
    const files = this.files(), mode = this.mode(), indices = this.indexById();
    const current = new Map<string, DiffFileContent>();
    for (const content of this.contents()) {
      const index = indices.get(content.fileId);
      if (content.mode === mode && index !== undefined && files[index]?.rev === content.rev) current.set(content.fileId, content);
    }
    return current;
  });
  protected readonly scroller = viewChild<ElementRef<HTMLElement>>('scroller');
  private readonly section = viewChild.required<ElementRef<HTMLElement>>('section');
  protected readonly fileElements = viewChildren<ElementRef<HTMLElement>>('fileCard');
  private readonly jumpButton = viewChild('filesOrigin', { read: ElementRef<HTMLButtonElement> });
  private readonly stream = viewChild.required<ElementRef<HTMLElement>>('stream');
  private targetIndex?: number;
  private alignedIndex?: number;
  private selectAfterRender = false;
  private waitingSelection?: number;
  private gap = 8;
  private inset = 8;
  private lastLayout?: DiffStreamLayout;
  private anchorScrollTop?: number;
  private scrollFrame?: number;
  private measurementsDirty = false;
  private alignedScrollTop?: number;
  private anchor?: ReadingAnchor;
  private gapAnchor?: GapAnchor;

  constructor() {
    afterRenderEffect(() => {
      // A placeholder can become a file without changing either viewport range.
      this.visibleFiles();
      const stream = this.window();
      const navigator = (this.navigator() || this.listOpen()) && this.paged() ? this.navigatorRange() : undefined;
      untracked(() => this.viewportChange.emit({ stream, navigator }));
    });
    afterRenderEffect(onCleanup => {
      const root = this.scroller()?.nativeElement;
      if (!root) return;
      const schedule = () => this.scrolled();
      root.addEventListener('scroll', schedule, { passive: true });
      const section = this.section().nativeElement;
      const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(() => {
        this.measurementsDirty = true;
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
      const elements = this.fileElements();
      const layout = this.layout();
      // These can reflow lines inside a card without changing its identity.
      this.contents(); this.mode(); this.wrap(); this.sideBySide();
      this.visibleFiles();
      if (!root) return;
      untracked(() => {
        if (layout !== this.lastLayout) {
          this.lastLayout = layout;
          this.anchor = undefined;
          this.gapAnchor = undefined;
          this.waitingSelection = undefined;
          this.alignedIndex = undefined;
          this.alignedScrollTop = undefined;
          this.targetIndex = this.selectedIndex();
          root.scrollTop = layout.offset(this.targetIndex, this.gap);
        }
        // An explicit jump owns the file header until the user actually
        // scrolls. Alternating between its header and a measured line while
        // neighboring placeholders mount can oscillate the virtual range.
        const index = this.targetIndex ?? (this.keepsAlignment(root) ? this.alignedIndex : undefined);
        const target = elements.find(ref => Number(ref.nativeElement.dataset['index']) === index);
        if (target) {
          if (index !== 0 || root.scrollTop) this.align(target.nativeElement, { preserveSelection: true });
          this.targetIndex = undefined;
        } else if (this.atScrollTop(root, this.anchorScrollTop)) {
          if (!this.restoreGapAnchor(root)) this.restoreAnchor();
        }
        if (this.waitingSelection !== undefined && this.files()[this.waitingSelection]) this.selectIndex(this.waitingSelection);
        this.measureCards();
        this.updateWindow(root);
        this.updateStickyHeader(root);
        const reading = this.captureAnchor();
        if (reading !== undefined && this.selectAfterRender && !this.keepsAlignment(root)) this.selectIndex(reading);
        this.selectAfterRender = false;
      });
    });
  }

  /** Public navigation by stable identity, also usable by chips in the owning chat. */
  goTo(fileId: string, closeList = true): void {
    const index = this.indexById().get(fileId);
    if (index !== undefined) this.goToIndex(index, closeList);
  }

  protected goToIndex(index: number, closeList = true): void {
    if (index < 0 || index >= this.total()) return;
    this.selectIndex(index, true);
    this.alignedIndex = index;
    this.selectAfterRender = false;
    if (closeList) this.listOpen.set(false);
    const root = this.scroller()?.nativeElement;
    if (!root) return;
    const existing = this.fileElements().find(ref => Number(ref.nativeElement.dataset['index']) === index);
    if (existing) {
      this.align(existing.nativeElement, { preserveSelection: true });
    } else {
      this.targetIndex = index;
      root.scrollTop = this.inset + this.layout().offset(index, this.gap);
      this.alignedScrollTop = root.scrollTop;
      this.updateWindow(root);
    }
  }

  private selectIndex(index: number, explicit = false): void {
    const file = this.files()[index], changed = this.selectedIndex() !== index;
    this.selectedIndex.set(index);
    if (file && (explicit || changed || this.waitingSelection === index)) this.fileSelected.emit(file.id);
    this.waitingSelection = file ? undefined : index;
  }

  protected step(direction: 1 | -1): void { this.goToIndex(this.selectedIndex() + direction); }

  private measureCards(): void {
    this.measurementsDirty = false;
    const layout = this.layout();
    const style = getComputedStyle(this.stream().nativeElement);
    this.gap = parseFloat(style.rowGap) || 0;
    this.inset = parseFloat(style.paddingInlineStart) || 0;
    for (const { nativeElement } of this.fileElements()) {
      layout.measure(Number(nativeElement.dataset['index']), nativeElement.getBoundingClientRect().height);
    }
  }
  private updateWindow(root: HTMLElement): void {
    const next = this.layout().window(root.scrollTop - this.inset, root.clientHeight, this.gap);
    const focused = document.activeElement?.closest<HTMLElement>('[data-index]');
    if (focused && root.contains(focused)) {
      const index = Number(focused.dataset['index']);
      if (index < next.start || index >= next.end) root.focus({ preventScroll: true });
    }
    this.window.set(next);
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
  protected setMode(mode: ReviewMode): void { if (mode !== this.mode()) { this.captureAnchor(true); this.modeChange.emit(mode); } }
  protected toggleWrap(): void { this.captureAnchor(); this.wrapChange.emit(!this.wrap()); }
  protected requestGap(request: DiffGapRequest): void {
    this.alignedIndex = undefined;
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
    this.alignedIndex = undefined;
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
  private atScrollTop(root: HTMLElement, top?: number): boolean {
    if (top === undefined) return false;
    const limit = Math.max(0, root.scrollHeight - root.clientHeight);
    return Math.abs(root.scrollTop - Math.min(limit, top)) < 1;
  }
  private keepsAlignment(root: HTMLElement): boolean { return this.atScrollTop(root, this.alignedScrollTop); }
  private captureAnchor(changingMode = false): number | undefined {
    const root = this.scroller()?.nativeElement;
    if (!root) return;
    const top = root.getBoundingClientRect().top;
    const readingTop = this.readingTop(top);
    const file = this.fileElements().find(reference => reference.nativeElement.getBoundingClientRect().bottom > readingTop)?.nativeElement;
    const fileId = file?.dataset['fileId'];
    if (!file || (root.clientHeight && file.getBoundingClientRect().top >= top + root.clientHeight)) {
      this.anchor = undefined;
      return;
    }
    this.anchorScrollTop = root.scrollTop;
    const index = Number(file.dataset['index']);
    if (!fileId) {
      this.anchor = { index, offset: file.getBoundingClientRect().top - top };
      return index;
    }
    // Both layouts expose a live collection in reading order. Scrolling does
    // not need a selector snapshot of every syntax-highlighted row.
    const lines = file.getElementsByClassName(this.sideBySide() ? 'anchor-cell' : 'line');
    let low = 0, high = lines.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (lines[mid]!.getBoundingClientRect().bottom <= readingTop) low = mid + 1;
      else high = mid;
    }
    const line = lines.item(low);
    // Full-file context can disappear on a switch back to Changes. Keep a
    // surviving changed line at its reading position in that case.
    const changes = changingMode ? Array.from(file.querySelectorAll<HTMLElement>('[data-kind="add"][data-line-id], [data-kind="del"][data-line-id]')) : [];
    const change = changes.find(row => row.getBoundingClientRect().bottom > readingTop) ?? changes.at(-1);
    this.anchor = { index, fileId, lineId: line?.getAttribute('data-line-id') ?? undefined, offset: (line ?? file).getBoundingClientRect().top - top,
      change: change && { id: change.dataset['lineId']!, offset: change.getBoundingClientRect().top - top } };
    return index;
  }
  private restoreAnchor(): void {
    const anchor = this.anchor;
    const root = this.scroller()?.nativeElement;
    if (!root || !anchor) return;
    const file = this.fileElements().find(({ nativeElement }) => anchor.fileId ? nativeElement.dataset['fileId'] === anchor.fileId
      : Number(nativeElement.dataset['index']) === anchor.index)?.nativeElement;
    if (!file) return;
    let line = anchor.lineId ? file.querySelector<HTMLElement>(`[data-line-id="${CSS.escape(anchor.lineId)}"]`) : undefined;
    let inset = anchor.offset;
    if (!line && anchor.change) {
      line = file.querySelector<HTMLElement>(`[data-line-id="${CSS.escape(anchor.change.id)}"]`);
      inset = anchor.change.offset;
    }
    if (anchor.lineId && !line) return;
    const element = line ?? file;
    root.scrollTop += element.getBoundingClientRect().top - root.getBoundingClientRect().top - inset;
    if (this.alignedScrollTop !== undefined) this.alignedScrollTop = root.scrollTop;
  }
  private scrolled(): void {
    if (this.scrollFrame !== undefined) return;
    this.scrollFrame = requestAnimationFrame(() => {
      this.scrollFrame = undefined;
      const root = this.scroller()?.nativeElement;
      if (!root) return;
      if (this.measurementsDirty) this.measureCards();
      this.updateWindow(root);
      this.updateStickyHeader(root);
      const index = this.captureAnchor();
      if (this.keepsAlignment(root)) return;
      this.alignedScrollTop = undefined;
      this.alignedIndex = undefined;
      if (this.gapAnchor && Math.abs(root.scrollTop - this.gapAnchor.scrollTop) > 1) this.gapAnchor = undefined;
      if (index !== undefined) this.selectIndex(index);
      else this.selectAfterRender = true;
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


}
