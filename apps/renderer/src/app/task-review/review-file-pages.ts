import { computed, signal } from '@angular/core';
import type { ListRange } from '@angular/cdk/collections';
import type { ChangeFile } from '../views';
import type { ReviewPage, ReviewReader, ReviewSource } from './review-reader';
import type { ReviewViewedFiles } from './review-viewed-files';

const PAGE_SIZE = 100;
const CACHE_PAGES = 8;

/** Metadata for the two independently scrollable viewports of one comparison. */
export class ReviewFilePages {
  private readonly pages = signal(new Map<number, ReviewPage>());
  private readonly viewed = signal<ReadonlyMap<string, string | undefined>>(new Map());
  private viewedKey?: string;
  private readonly pending = new Map<number, string>();
  private wanted = new Set<number>();
  private readonly failures = signal(new Map<number, { message: string; refresh: boolean }>());
  readonly error = computed(() => this.failures().values().next().value);
  private source?: ReviewSource;
  private readonly first = signal<ReviewPage | undefined>(undefined);
  private readonly query = signal('');

  constructor(private readonly reader: Pick<ReviewReader, 'list' | 'cancel'>, private readonly memory?: ReviewViewedFiles | null) {}

  // Empty slots give CDK the full scrollbar from the first reply. Only cached
  // pages materialize file metadata. Diff contents have their own smaller cache.
  readonly files = computed<readonly (ChangeFile | undefined)[]>(() => {
    const pages = this.pages(), viewed = this.viewed();
    const files: (ChangeFile | undefined)[] = new Array(this.first()?.total ?? 0);
    for (const page of pages.values()) {
      page.files.forEach((file, index) => {
        files[page.offset + index] = { ...file, id: file.path, rev: page.revision, viewed: viewed.has(file.path) };
      });
    }
    return files;
  });
  readonly viewedCount = computed(() => {
    const query = this.query().toLowerCase(), viewed = this.viewed();
    if (!query) return viewed.size;
    let count = 0;
    for (const [path, oldPath] of viewed) {
      if (path.toLowerCase().includes(query) || oldPath?.toLowerCase().includes(query)) count++;
    }
    return count;
  });
  private readonly pageByPath = computed(() => {
    const byPath = new Map<string, ReviewPage>();
    for (const page of this.pages().values()) for (const file of page.files) byPath.set(file.path, page);
    return byPath;
  });
  pageFor(path: string): ReviewPage | undefined { return this.pageByPath().get(path); }

  mark(path: string, viewed: boolean): void {
    const file = this.pageFor(path)?.files.find(file => file.path === path);
    if (!file) return;
    this.viewed.update(previous => {
      const next = new Map(previous);
      if (viewed) next.set(path, file.oldPath);
      else next.delete(path);
      if (this.viewedKey) this.memory?.save(this.viewedKey, next);
      return next;
    });
  }
  clearViewed(): void { this.viewedKey = undefined; this.viewed.set(new Map()); }

  open(source: ReviewSource, first: ReviewPage, query: string): void {
    this.stop();
    this.source = source;
    if (this.memory) {
      const key = this.memory.key(source, first.revision);
      if (this.viewedKey !== key) { this.viewedKey = key; this.viewed.set(this.memory.read(key)); }
    }
    this.first.set(first);
    this.query.set(query);
    this.pages.set(new Map([[first.offset, first]]));
  }

  stop(): void {
    if (this.source) for (const id of this.pending.values()) this.reader.cancel(this.source, id);
    this.source = undefined;
    this.wanted.clear();
    this.pending.clear();
    this.failures.set(new Map());
  }

  reset(): void {
    this.stop();
    this.first.set(undefined);
    this.pages.set(new Map());
  }

  ranges(stream: ListRange, navigator?: ListRange): void {
    const first = this.first();
    if (!this.source || !first) return;
    const wanted = new Set<number>();
    const cached = [...this.pages().values()].sort((a, b) => b.offset - a.offset);
    for (const range of [stream, navigator]) {
      if (!range) continue;
      let index = range.start;
      while (index < Math.min(range.end, first.total)) {
        const page = cached.find(page => page.offset <= index);
        const end = page ? page.offset + page.files.length : 0;
        if (page && index < end) {
          wanted.add(page.offset);
          index = end;
        } else {
          // A server can return a short page. Continue from its cursor within
          // this block; a distant jump still goes straight to the target block.
          const offset = Math.max(Math.floor(index / PAGE_SIZE) * PAGE_SIZE, page?.nextOffset ?? 0);
          wanted.add(offset);
          index = offset + PAGE_SIZE;
        }
      }
    }
    this.wanted = wanted;
    for (const [offset, id] of this.pending) {
      if (wanted.has(offset)) continue;
      this.pending.delete(offset);
      this.reader.cancel(this.source, id);
    }
    const failures = this.failures();
    if ([...failures.keys()].some(offset => !wanted.has(offset))) this.failures.set(new Map([...failures].filter(([offset]) => wanted.has(offset))));
    for (const offset of wanted) this.fetch(offset);
  }

  retry(): void {
    this.failures.set(new Map());
    for (const offset of this.wanted) this.fetch(offset);
  }

  private async fetch(offset: number): Promise<void> {
    const source = this.source, first = this.first();
    if (!source || !first || this.pages().has(offset) || this.pending.has(offset) || this.failures().has(offset)) return;
    const id = crypto.randomUUID();
    this.pending.set(offset, id);
    const result = await this.reader.list(source, id, offset, this.query() || undefined, undefined, first.revision);
    if (this.pending.get(offset) !== id) return;
    this.pending.delete(offset);
    if (!result.ok || result.value.revision !== first.revision || result.value.offset !== offset ||
        result.value.total !== first.total || !result.value.files.length) {
      const refresh = result.ok || result.error.status === 409 || (source.comparison === 'turn' && result.error.status === 400);
      const message = refresh ? 'These changes moved. Refresh to see the latest files.' : result.error.message;
      this.failures.update(previous => new Map(previous).set(offset, { message, refresh }));
      return;
    }
    this.pages.update(previous => {
      const next = new Map(previous).set(offset, result.value);
      for (const key of next.keys()) {
        if (next.size <= CACHE_PAGES) break;
        if (!this.wanted.has(key)) next.delete(key);
      }
      return next;
    });
  }
}
