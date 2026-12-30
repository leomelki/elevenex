import { afterRenderEffect, ChangeDetectionStrategy, Component, computed, DestroyRef, effect, ElementRef,
  inject, input, output, signal, untracked, viewChild } from '@angular/core';
import { isTaskReviewComparison, type SessionChatChangeSource } from '@elevenex/shared';
import { OpensWhenBackComponent } from '../machines';
import { ButtonComponent, DropdownComponent, IconButtonComponent, IconComponent, SegmentedComponent, SkeletonComponent } from '../ui';
import { DiffReviewComponent, type DiffFileRequest, type DiffGapRequest, type DiffReviewViewport } from '../views';
import { ReviewFilePages } from '../task-review/review-file-pages';
import { ReviewViewedFiles } from '../task-review/review-viewed-files';
import { ReviewFileWindows } from '../task-review/review-file-windows';
import { ReviewReader, type ReviewComparison, type ReviewPage, type ReviewSource, type ReviewTarget } from '../task-review/review-reader';

export type { ChatReviewTarget } from '../task-review/review-reader';

const comparisons = [
  { id: 'uncommitted', label: 'Uncommitted changes' },
  { id: 'last-commit', label: 'Last commit' },
  { id: 'branch', label: 'Branch changes' },
] as const;

const layouts = [{ id: 'unified', label: 'Unified' }, { id: 'split', label: 'Split' }] as const;

@Component({
  selector: 'ex-session-chat-review',
  providers: [ReviewReader],
  imports: [DiffReviewComponent, ButtonComponent, DropdownComponent, IconButtonComponent, IconComponent, SegmentedComponent, SkeletonComponent, OpensWhenBackComponent],
  templateUrl: './session-chat-review.component.html',
  styleUrl: './session-chat-review.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SessionChatReviewComponent {
  readonly target = input.required<ReviewTarget>();
  readonly repositoryAvailable = input(false);
  readonly taskName = input('');
  readonly initialComparison = input<ReviewComparison>();
  /** File selected from a bounded repository summary, in its first metadata page. */
  readonly initialPath = input<string>();
  readonly initialSource = input<SessionChatChangeSource>('net');
  readonly standalone = input(false);
  readonly wide = input(false);
  /** Where the containing panel's width comes to rest; see `DiffReviewComponent.settledWidth`. */
  readonly settledWidth = input<number>();
  readonly unreachable = input<string>();
  readonly reconnectRequested = output<void>();
  readonly wideChange = output<boolean>();
  readonly exitRequested = output<void>();
  readonly openFileRequested = output<string>();
  protected readonly comparison = signal<ReviewComparison>('turn');
  protected readonly source = signal<SessionChatChangeSource>('net');
  private readonly sources = signal<NonNullable<ReviewPage['sources']>>([]);
  protected readonly comparisons = computed(() => [
    ...(this.repositoryAvailable() ? comparisons : []),
    ...('turnId' in this.target() ? [{ id: 'turn', label: 'Turn changes' }] : []),
  ]);
  protected readonly sourceOptions = computed(() => [
    { id: 'net', label: 'Net changes' },
    ...this.sources().map(id => ({ id, label: 'Provider edits' })),
  ]);

  readonly page = signal<ReviewPage | null>(null);
  readonly activeFile = signal<string | undefined>(undefined);
  readonly busy = signal(false);
  readonly error = signal('');
  readonly wrap = signal(true);
  protected readonly split = signal(false);
  protected readonly layouts = layouts;
  protected readonly draft = signal('');
  protected readonly query = signal('');
  protected readonly opening = signal(false);
  protected readonly windowError = signal('');
  protected readonly summary = computed(() => {
    const page = this.page();
    if (!page || page.tooMany || !page.total) return null;
    // A total that is not complete yet would only jump.
    const lines = page.unsettled ? null : page.lineTotals ?? (page.total === page.files.length ? page.files.reduce((sum, file) =>
      ({ add: sum.add + file.add, del: sum.del + file.del }), { add: 0, del: 0 }) : null);
    const files = page.total + (page.total === 1 ? ' file changed' : ' files changed');
    return { files: page.total, lines, counting: page.unsettled, label: lines ? files + ', ' + lines.add + ' additions, ' + lines.del + ' deletions' : files };
  });
  private readonly reader = inject(ReviewReader);
  protected readonly metadata = new ReviewFilePages(this.reader, inject(ReviewViewedFiles, { optional: true }));
  readonly files = this.metadata.files;
  protected readonly detachable = !!this.reader.bridge?.taskReviewOpenWindow;
  private readonly root = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  protected readonly review = viewChild(DiffReviewComponent);
  private readonly focusPending = signal(false);
  private readonly linePending = signal<string | undefined>(undefined);
  private readonly windows = new ReviewFileWindows(this.reader, path => this.linePending.set(path));
  readonly contents = this.windows.contents.asReadonly();
  private generation = 0;
  private lastTarget?: ReviewTarget;
  private pending?: { source: ReviewSource; id: string };
  private filterTimer?: ReturnType<typeof setTimeout>;
  private viewedRevision?: string;

  constructor() {
    effect(() => {
      const target = this.target(), initial = this.initialComparison(), evidence = this.initialSource(), initialPath = this.initialPath();
      const offline = this.unreachable(), available = this.repositoryAvailable();
      untracked(() => {
        this.cancel();
        if (offline) {
          if (target !== this.lastTarget) this.clearPage();
          this.busy.set(false);
          return;
        }
        this.lastTarget = target;
        this.resetFilter();
        this.comparison.set(initial ?? ('turnId' in target ? 'turn' : 'uncommitted'));
        this.source.set(evidence);
        this.sources.set([]);
        this.metadata.clearViewed();
        this.windowError.set('');
        if (available || 'turnId' in target) {
          const path = this.comparison() === 'turn' && 'turnId' in target ? target.path : initialPath;
          void this.load(path, this.comparison() === 'turn' || !!path);
        } else { this.clearPage(); this.busy.set(false); }
      });
    });
    afterRenderEffect(() => {
      const fileId = this.linePending();
      if (fileId) { this.linePending.set(undefined); this.review()?.goTo(fileId); }
      if (!this.busy() && this.page() && this.focusPending()) {
        this.focusPending.set(false);
        const path = this.activeFile();
        if (path) this.review()?.goTo(path);
        this.root.querySelector<HTMLElement>('ex-diff-review .review')?.focus({ preventScroll: true });
      }
    });
    inject(DestroyRef).onDestroy(() => this.cancel());
  }

  private cancel(): void {
    this.generation++;
    clearTimeout(this.filterTimer);
    if (this.pending) this.reader.cancel(this.pending.source, this.pending.id);
    this.pending = undefined;
    this.metadata.stop();
    this.windows.stop();
  }

  private clearPage(): void {
    this.page.set(null);
    this.metadata.reset();
    this.activeFile.set(undefined);
    this.focusPending.set(false);
    this.linePending.set(undefined);
    this.windows.reset();
    this.error.set('');
  }

  protected selectComparison(value: string): void {
    if ((!isTaskReviewComparison(value) && value !== 'turn') || value === this.comparison() ||
        !this.comparisons().some(option => option.id === value)) return;
    this.comparison.set(value);
    this.metadata.clearViewed();
    this.resetFilter();
    this.sources.set([]);
    this.source.set('net');
    void this.load();
  }

  protected selectSource(source: string): void {
    if ((source !== 'provider' && source !== 'net') ||
        source === this.source() || !this.sourceOptions().some(option => option.id === source)) return;
    this.source.set(source);
    this.metadata.clearViewed();
    this.resetFilter();
    void this.load();
  }

  private resetFilter(): void { clearTimeout(this.filterTimer); this.draft.set(''); this.query.set(''); }

  protected filter(value: string): void {
    this.draft.set(value);
    clearTimeout(this.filterTimer);
    if (value.trim() === this.query()) return;
    const revision = this.page()?.revision;
    // Keep the current files and filter field mounted while the next page loads.
    this.filterTimer = setTimeout(() => { void this.load(undefined, false, revision, true); }, 180);
  }

  async load(path?: string, focus = false, revision?: string, keepVisible = false): Promise<void> {
    if (this.unreachable()) { this.reconnectRequested.emit(); return; }
    this.cancel();
    this.query.set(this.draft().trim());
    if (!keepVisible || !this.page()) this.clearPage();
    const generation = this.generation;
    const source: ReviewSource = { target: this.target(), comparison: this.comparison(), evidence: this.source() };
    const id = crypto.randomUUID();
    this.pending = { source, id };
    this.busy.set(true);
    const result = await this.reader.list(source, id, 0, this.query() || undefined, path, revision);
    if (generation !== this.generation) return;
    this.pending = undefined;
    this.busy.set(false);
    if (!result.ok) {
      this.clearPage();
      this.error.set(result.error.status === 409 ? 'These changes moved while you were reviewing. Refresh to see the latest files.' : result.error.message);
      return;
    }
    const page = result.value;
    this.page.set(page);
    this.sources.set(page.sources ?? []);
    if (page.revision !== this.viewedRevision) {
      this.metadata.clearViewed();
      this.viewedRevision = page.revision;
    }
    this.metadata.open(source, page, this.query());
    const stillListed = source.comparison === 'turn' || !path || page.files.some(file => file.path === path);
    this.activeFile.set(stillListed && path ? path : page.files[0]?.path);
    if (!stillListed) this.windowError.set('The file list changed. Showing the latest comparison.');
    this.windows.open(source, page, path => this.metadata.pageFor(path));
    this.focusPending.set(focus);
    if (page.unsettled) void this.settle(source, page.revision);
  }

  /** A list that came quickly is replaced by the whole one. Where the reader is stays. */
  private async settle(source: ReviewSource, quick: string): Promise<void> {
    const generation = this.generation, id = crypto.randomUUID();
    this.pending = { source, id };
    const result = await this.reader.list(source, id, 0, this.query() || undefined, undefined, quick, true);
    if (generation !== this.generation) return;
    this.pending = undefined;
    // What is shown remains true. Refresh asks again.
    if (!result.ok) return;
    const page = result.value, moved = page.revision !== quick;
    this.viewedRevision = page.revision;
    this.page.set(page);
    this.metadata.open(source, page, this.query());
    // The differences of the files are known by the revision of their list.
    if (moved) this.windows.open(source, page, path => this.metadata.pageFor(path));
  }

  protected viewportChanged({ stream, navigator }: DiffReviewViewport): void {
    if (this.busy() || this.unreachable()) return;
    this.windows.retain(this.files().slice(stream.start, stream.end).flatMap(file => file ? [file.id] : []));
    this.metadata.ranges(stream, navigator);
  }
  viewed(intent: { fileId: string; rev?: string | number; viewed: boolean }): void {
    if (intent.rev === this.page()?.revision) this.metadata.mark(intent.fileId, intent.viewed);
  }
  protected requestGap(request: DiffGapRequest): void {
    if (this.busy()) return;
    if (!this.unreachable()) this.windows.gap(request);
    else this.reconnectRequested.emit();
  }

  request(request: DiffFileRequest): void {
    if (this.busy()) return;
    if (!this.unreachable()) this.windows.request(request);
    else if (!['visible', 'selected'].includes(request.reason)) this.reconnectRequested.emit();
  }

  protected async openWindow(): Promise<void> {
    const open = this.reader.bridge?.taskReviewOpenWindow;
    if (!open || this.opening() || this.unreachable()) return;
    const target = this.target();
    this.opening.set(true);
    this.windowError.set('');
    try {
      await open(target.scopeId, { taskId: target.taskId, taskName: this.taskName(), comparison: this.comparison(),
        repositoryAvailable: this.repositoryAvailable(), ...('turnId' in target ? { turn: { sessionId: target.sessionId,
          turnId: target.turnId, source: this.source(), path: this.comparison() === 'turn' ? this.activeFile() : target.path } } : {}) });
    } catch { if (this.target() === target) this.windowError.set('Could not open the review window. Try again.'); }
    finally { this.opening.set(false); }
  }
}
