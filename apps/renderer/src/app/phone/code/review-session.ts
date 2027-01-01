import { InjectionToken, computed, inject, signal } from '@angular/core';
import type { TaskReviewComparison, TaskReviewFile } from '@elevenex/shared';
import { ReviewFileWindows } from '../../task-review/review-file-windows';
import type { ReviewPage, ReviewReader, ReviewSource } from '../../task-review/review-reader';
import { ReviewViewedFiles } from '../../task-review/review-viewed-files';
import type { DiffFileRequest, DiffGapRequest } from '../../views';
import type { PhoneTarget } from '../host/phone-engine';
import type { CodeRoute } from '../navigation/phone-route';
import { PhoneWorkspace } from '../phone-workspace';
import { sensitive } from './code-read';

export type ChangesRoute = Extract<CodeRoute, { screen: 'changes' }>;
type Comparison = ReviewSource & { comparison: TaskReviewComparison; target: PhoneTarget };

interface Position {
  readonly page: ReviewPage;
  readonly query: string;
  readonly previous: readonly number[];
}

// A single paused, revision-pinned diff keeps its paging cursor and expanded
// context across a chat visit. It must not retain the outgoing page's callbacks.
class PatchWindow {
  readonly files: ReviewFileWindows;
  reveal?: () => void;

  constructor(reader: Pick<ReviewReader, 'file' | 'cancel'>) {
    this.files = new ReviewFileWindows(reader, () => this.reveal?.());
  }
}

export class ReviewHistory {
  paused?: { page: ReviewPage; path: string; patch: PatchWindow };
  readonly viewed = new ReviewViewedFiles();
  readonly wrap = signal(true);
  private readonly pages = new Map<string, Position>();

  private key(source: Comparison): string {
    return JSON.stringify([source.target.scopeId, source.target.taskId, source.comparison]);
  }

  get(source: Comparison): Position | undefined { return this.pages.get(this.key(source)); }

  remember(source: Comparison, position: Position): void {
    this.pages.delete(this.key(source));
    this.pages.set(this.key(source), position);
    if (this.pages.size > 12) this.pages.delete(this.pages.keys().next().value!);
  }
}

const reviews = new InjectionToken('Phone review history', {
  providedIn: 'root', factory: () => new WeakMap<PhoneWorkspace, ReviewHistory>(),
});

export function injectReviewHistory(): ReviewHistory {
  const hub = inject(PhoneWorkspace), history = inject(reviews);
  let item = history.get(hub);
  if (!item) history.set(hub, item = new ReviewHistory());
  return item;
}

export function caution(path: string, file?: TaskReviewFile): string {
  if (file?.binary) return 'This is a binary file. There are no text lines to review.';
  if (sensitive(path) || file?.oldPath && sensitive(file.oldPath)) return 'This change may contain secrets. Only show it if your screen is private.';
  if (!file) return 'This path is outside the current file list. Its size and previous name are unknown. Check your screen is private before opening.';
  if (file?.large) return 'This change is large. Load a page of lines to review it.';
  if (file?.status === 'D') return 'This file was deleted. Review its previous contents here.';
  return '';
}

/** One mounted comparison. File reads and context use the same revision-checked windows as desktop. */
export class ReviewSession {
  readonly page = signal<ReviewPage | null>(null);
  readonly path = signal('');
  readonly query = signal('');
  readonly loading = signal(false);
  readonly counting = signal(false);
  readonly countError = signal('');
  readonly error = signal('');
  readonly previous = signal<readonly number[]>([]);
  readonly viewed = signal<ReadonlyMap<string, string | undefined>>(new Map());
  readonly viewedCount = computed(() => {
    const filter = this.query().trim().toLowerCase();
    if (!filter) return this.viewed().size;
    let count = 0;
    for (const [path, from] of this.viewed()) if (path.toLowerCase().includes(filter) || from?.toLowerCase().includes(filter)) count++;
    return count;
  });
  readonly selected = computed(() => this.page()?.files.find(file => file.path === this.path()));
  readonly index = computed(() => this.page()?.files.findIndex(file => file.path === this.path()) ?? -1);
  readonly content = computed(() => {
    const page = this.page();
    return page ? this.windows.contents().find(file => file.fileId === this.path() &&
      file.mode === 'changes' && file.rev === page.revision) : undefined;
  });
  private patch: PatchWindow;
  private get windows(): ReviewFileWindows { return this.patch.files; }
  private source?: Comparison;
  private request?: string;
  private delayed?: ReturnType<typeof setTimeout>;
  private pin?: string;

  constructor(private readonly reader: Pick<ReviewReader, 'list' | 'file' | 'cancel'>, readonly history: ReviewHistory,
    private readonly open: (path: string, revision: string) => void, private readonly reveal: () => void) {
    this.patch = new PatchWindow(reader);
    this.patch.reveal = reveal;
  }

  start(target: PhoneTarget, route: ChangesRoute, returning = false): void {
    this.stop();
    const source: Comparison = { target, comparison: route.comparison ?? 'uncommitted', evidence: 'net' };
    this.source = source;
    this.pin = route.revision;
    this.path.set(route.path ?? '');
    const last = this.history.get(source);
    const paused = this.history.paused;
    this.history.paused = undefined;
    if (returning && paused && last?.page === paused.page && route.path === paused.path &&
        (!route.revision || route.revision === paused.page.revision)) {
      this.query.set(last.query);
      this.patch = paused.patch;
      this.patch.reveal = this.reveal;
      this.apply(source, last, true);
      return;
    }
    if (route.path && last?.page.revision === route.revision && last?.page.files.some(file => file.path === route.path)) {
      this.query.set(last.query);
      this.apply(source, last);
      return;
    }
    const resume = !route.path && last && (!route.revision || route.revision === last.page.revision) ? last : undefined;
    this.query.set(resume?.query ?? '');
    void this.load(resume?.page.offset ?? 0, resume?.previous ?? [], route.revision ?? (resume?.page.offset ? resume.page.revision : undefined));
  }

  stop(keepPatch = false): void {
    this.cancel();
    const page = this.page(), content = this.content(), file = this.selected();
    if (keepPatch && page && file && !sensitive(file.path) && !(file.oldPath && sensitive(file.oldPath)) &&
        content?.state === 'ready' && !content.hunks?.some(hunk => hunk.gap?.pending)) {
      this.windows.stop();
      this.patch.reveal = undefined;
      this.history.paused = { page, path: file.path, patch: this.patch };
      this.patch = new PatchWindow(this.reader);
      this.patch.reveal = this.reveal;
    } else this.windows.reset();
    this.source = undefined;
    this.page.set(null);
    this.error.set('');
    this.countError.set('');
    this.viewed.set(new Map());
    this.previous.set([]);
  }

  private cancel(): void {
    clearTimeout(this.delayed);
    if (this.request && this.source) this.reader.cancel(this.source, this.request);
    this.request = undefined;
    this.loading.set(false);
    this.counting.set(false);
  }

  filter(query: string): void {
    this.cancel();
    this.query.set(query);
    this.error.set('');
    this.countError.set('');
    this.loading.set(true);
    const revision = this.page()?.revision ?? this.pin;
    this.delayed = setTimeout(() => void this.load(0, [], revision), query ? 220 : 0);
  }

  refresh(): void {
    this.pin = undefined;
    this.windows.reset();
    this.page.set(null);
    void this.load(0, []);
  }

  count(): void {
    const page = this.page();
    if (page && !this.loading() && !this.counting()) void this.load(page.offset, this.previous(), page.revision, true);
  }

  move(forward: boolean, openFile = false): void {
    const page = this.page(), prior = this.previous();
    if (this.loading() || !page) return;
    const index = this.index() + (forward ? 1 : -1);
    if (openFile && page.files[index]) {
      this.open(page.files[index]!.path, page.revision);
      return;
    }
    const offset = forward ? page.nextOffset : prior.at(-1);
    if (offset == null) return;
    void this.load(offset, forward ? [...prior, page.offset] : prior.slice(0, -1), page.revision, false,
      openFile ? forward ? 'first' : 'last' : undefined);
  }

  private async load(offset: number, previous: readonly number[], revision?: string, exact = false,
    neighbor?: 'first' | 'last'): Promise<void> {
    const source = this.source;
    if (!source) return;
    this.cancel();
    const id = this.request = crypto.randomUUID(), query = this.query();
    this.error.set('');
    this.countError.set('');
    if (exact) this.counting.set(true);
    else this.loading.set(true);
    const result = await this.reader.list(source, id, offset, query.trim() || undefined, undefined, revision, exact);
    if (this.source !== source || this.request !== id) return;
    this.request = undefined;
    this.loading.set(false);
    this.counting.set(false);
    if (!result.ok) {
      if (exact && result.error.status !== 409) this.countError.set(result.error.message);
      else this.error.set(result.error.message);
      return;
    }
    const page = result.value, position = { page, query, previous };
    if (neighbor) {
      const file = neighbor === 'first' ? page.files[0] : page.files.at(-1);
      if (!file) { this.error.set('These changes moved. Refresh the review.'); return; }
      this.history.remember(source, position);
      this.open(file.path, page.revision);
      return;
    }
    this.apply(source, position);
    if (!exact && !this.path() && !this.pin && page.unsettled && !page.tooMany) this.count();
  }

  private apply(source: Comparison, position: Position, resumed = false): void {
    const { page, previous } = position;
    this.page.set(page);
    this.previous.set(previous);
    const path = this.path();
    this.history.remember(source, position);
    this.viewed.set(this.history.viewed.read(this.history.viewed.key(source, page.revision)));
    if (!path || resumed) return;
    // For a direct link beyond this page we don't know the old name after a rename.
    // Wait for Show diff even when the new name looks safe.
    this.windows.open(source, page, id => id === path ? page : undefined);
    if (!caution(path, this.selected())) this.read('selected');
  }

  toggle(file: TaskReviewFile | undefined = this.selected()): void {
    const page = this.page(), path = file?.path ?? this.path(), source = this.source;
    if (!page || !path || !source || this.loading()) return;
    const next = new Map(this.viewed());
    if (next.has(path)) next.delete(path);
    else next.set(path, file?.oldPath);
    this.viewed.set(next);
    this.history.viewed.save(this.history.viewed.key(source, page.revision), next);
  }

  read(reason: DiffFileRequest['reason']): void {
    const rev = this.page()?.revision;
    if (rev && this.path() && !this.selected()?.binary) this.windows.request({ fileId: this.path(), rev, mode: 'changes', reason });
  }

  gap(request: DiffGapRequest): void { this.windows.gap(request); }
}
