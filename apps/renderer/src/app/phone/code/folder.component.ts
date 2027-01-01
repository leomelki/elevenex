import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, computed, inject, input, output, signal, viewChild, type OnInit } from '@angular/core';
import { IconComponent } from '../../ui';
import { PhoneWorkspace } from '../phone-workspace';
import { parentPath, safePath, sensitive, type Checkout, type Folder } from './code-read';
import { injectCodeSession, type DirectoryPosition } from './code-session';
import { matches } from './editor-commands';
import { FileSearch, type FileMatch } from './file-search';

@Component({
  selector: 'ex-phone-folder',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [IconComponent],
  templateUrl: './folder.component.html',
  styleUrls: ['./code.component.css', './folder.component.css'],
})
export class FolderComponent implements OnInit {
  readonly folder = input.required<Folder>();
  readonly target = input.required<Checkout>();
  readonly cursors = input.required<readonly string[]>();
  readonly canManage = input(false);
  readonly page = output<readonly string[]>();
  readonly manage = output<void>();
  readonly refresh = output<void>();
  private readonly hub = inject(PhoneWorkspace);
  private readonly memory = injectCodeSession();
  protected readonly drafts = computed(() => this.memory.unsaved().filter(doc => doc.taskId === this.target().taskId));
  protected readonly changed = computed(() => new Set(this.drafts().map(doc => doc.base().path)));
  protected readonly sensitive = sensitive;
  protected readonly safe = safePath;
  protected readonly parent = parentPath;
  protected readonly field = viewChild.required<ElementRef<HTMLInputElement>>('field');
  protected readonly settings = signal<DirectoryPosition>({ query: '', cursors: [], mode: 'names', matchCase: false, word: false });
  protected search!: FileSearch;
  protected composing = false;
  protected readonly hits = computed(() => {
    const { query, matchCase } = this.settings();
    return this.search.rows().map(hit => {
      const { path, line, column, snippet } = hit;
      const key = 'match-' + path + ':' + (line ?? '') + ':' + (column ?? '');
      if (!snippet) return { ...hit, key };
      // The gateway can return an excerpt from the middle of a long line.
      // Only highlight text present in that excerpt. Navigation uses the full column.
      const found = matches(snippet, query, matchCase);
      const start = column && found.includes(column - 1) ? column - 1 : found[0];
      if (start === undefined) return { ...hit, key };
      const left = Math.max(0, start - 12);
      return { ...hit, key, prefix: (left ? '…' : '') + snippet.slice(left, start),
        matched: snippet.slice(start, start + query.length), suffix: snippet.slice(start + query.length) };
    });
  });

  constructor() {
    inject(DestroyRef).onDestroy(() => this.search?.cancel());
  }

  ngOnInit(): void {
    const target = this.target(), folder = this.folder().path;
    this.search = new FileSearch(this.hub.connection.engine, target, folder);
    const saved = this.memory.folder(target, folder);
    if (saved) {
      this.settings.set(saved);
      if (saved.query) this.search.run(saved, 0);
    }
  }

  protected update(input: Partial<DirectoryPosition>, immediate = false): void {
    const next = { ...this.settings(), cursors: this.cursors(), ...input };
    if (!input.query && input.query !== undefined) this.field().nativeElement.focus();
    this.settings.set(next);
    this.memory.rememberFolder(this.target(), this.folder().path, next);
    this.search.run(next, immediate ? 0 : 250);
  }

  protected turn(cursors: readonly string[]): void {
    this.memory.rememberFolder(this.target(), this.folder().path, { ...this.settings(), cursors });
    this.page.emit(cursors);
  }

  protected next(cursor: string): void {
    this.turn([...this.cursors().slice(-63), cursor]);
  }

  protected open(item: FileMatch): void {
    if (item.path && !safePath(item.path)) return;
    this.hub.nav.open({ screen: 'files', taskId: this.target().taskId, path: item.path || undefined, line: item.line, column: item.column });
  }

}
