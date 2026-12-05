import { afterRenderEffect, ChangeDetectionStrategy, Component, computed, ElementRef, inject, input, linkedSignal, OnDestroy, OnInit, output, signal, viewChild } from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { TASK_REVIEW_CONTEXT_LINES } from '@elevenex/shared';
import { SplitDiffComponent } from './split-diff.component';
import { ButtonComponent, FoldComponent, IconComponent, IconButtonComponent, SkeletonComponent } from '../ui';
import { ChangeFile, DiffComment, DiffContextRequest, DiffFileContent, DiffFileRequest, DiffHunk, DiffContextGap, DiffGapRequest, MAX_EXPANDED_CONTEXT_LINES, DiffLine, ReviewMode, CHANGE_STATUS_LABEL, fileName, folderName } from './view.models';

interface LineDraft { readonly identity: string; readonly line: DiffLine }
interface LineNote { readonly identity: string; readonly lineId: string; readonly text: string }
export interface DiffFileBookmark {
  readonly collapsed: boolean;
  readonly expanded: boolean;
  readonly allowed: boolean;
  readonly page: number;
  readonly draft: LineDraft | null;
  readonly text: string;
  readonly notes: readonly LineNote[];
}

@Component({
  selector: 'ex-diff-file',
  imports: [NgTemplateOutlet, SplitDiffComponent, ButtonComponent, FoldComponent, IconComponent, IconButtonComponent, SkeletonComponent],
  templateUrl: './diff-file.component.html',
  styleUrls: ['./diff-file.component.css', './diff-text.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DiffFileComponent implements OnInit, OnDestroy {
  readonly file = input.required<ChangeFile>();
  readonly content = input<DiffFileContent>();
  readonly mode = input<ReviewMode>('changes');
  readonly wrap = input(true);
  readonly wide = input(false);
  readonly stuck = input(false);
  readonly commentsEnabled = input(true);
  readonly openFilesAvailable = input(true);
  readonly largeAt = input(400);
  /** Shared by the mounted cards of one virtual stream; only user edits are retained. */
  readonly bookmarks = input<Map<string, DiffFileBookmark>>();
  readonly loadVisible = input(false);
  readonly split = input(false);
  readonly showLint = input(true);
  readonly viewedChange = output<{ fileId: string; rev?: string | number; viewed: boolean }>();
  readonly fileRequested = output<DiffFileRequest>();
  readonly contextRequested = output<DiffContextRequest>();
  readonly gapRequested = output<DiffGapRequest>();
  readonly commented = output<DiffComment>();
  readonly openRequested = output<string>();
  readonly collapsing = output<void>();
  protected readonly names = fileName;
  protected readonly folders = folderName;
  protected readonly statusLabels = CHANGE_STATUS_LABEL;
  private readonly collapsedIdentity = signal<string | null>(null);
  private readonly expandedIdentity = linkedSignal<boolean, string | null>({ source: () => this.viewed(), computation: () => null });
  private readonly allowedIdentity = signal<string | null>(null);
  private readonly pageSelection = signal({ identity: '', index: 0 });
  protected readonly draft = signal<LineDraft | null>(null);
  protected readonly draftText = signal('');
  protected readonly notes = signal<readonly LineNote[]>([]);
  protected readonly identity = computed(() => JSON.stringify([this.file().id, this.file().rev, this.mode()]));
  protected readonly viewed = computed(() => !!this.file().viewed && !this.file().changedSinceViewed);
  protected readonly open = computed(() => this.collapsedIdentity() !== this.identity() && (!this.viewed() || this.expandedIdentity() === this.identity()));
  // Keep the outgoing rows only while the fold still needs their height.
  protected readonly bodyPresent = linkedSignal<boolean, boolean>({
    source: this.open, computation: (open, previous) => open || previous?.value === true,
  });
  private readonly bodyFold = viewChild.required<FoldComponent, ElementRef<HTMLElement>>('bodyFold', { read: ElementRef });
  protected readonly allowed = computed(() => (this.file().status !== 'D' && !this.file().large && this.file().add + this.file().del <= this.largeAt()) || this.allowedIdentity() === this.identity());
  protected readonly currentContent = computed(() => {
    const content = this.content();
    return content && content.fileId === this.file().id && content.rev === this.file().rev && content.mode === this.mode() ? content : undefined;
  });
  protected readonly totalLines = computed(() => this.currentContent()?.hunks?.reduce((sum, hunk) => sum + hunk.lines.length, 0) ?? 0);
  protected readonly lintCount = computed(() => this.hunks().reduce((sum, hunk) => sum + hunk.lines.filter(line => line.lint).length, 0));
  protected readonly contextBudget = computed(() => MAX_EXPANDED_CONTEXT_LINES - (this.currentContent()?.hunks?.reduce((sum, hunk) =>
    sum + (hunk.gap ? hunk.gap.start.length + hunk.gap.end.length : 0), 0) ?? 0));
  protected readonly linePages = computed(() => Math.max(1, Math.ceil(this.totalLines() / 400)));
  protected readonly page = computed(() => this.pageSelection().identity === this.identity() ? Math.min(this.pageSelection().index, this.linePages() - 1) : 0);
  protected readonly hunks = computed<readonly DiffHunk[]>(() => {
    let skipped = 0;
    const start = Math.min(this.page(), this.linePages() - 1) * 400;
    const end = start + 400;
    return (this.currentContent()?.hunks ?? []).flatMap(hunk => {
      if (hunk.gap) {
        const last = this.page() === this.linePages() - 1;
        return skipped >= start && (skipped < end || (last && skipped === end)) ? [hunk] : [];
      }
      const from = Math.max(0, start - skipped);
      const until = Math.min(hunk.lines.length, end - skipped);
      skipped += hunk.lines.length;
      return until > from ? [{ ...hunk, lines: hunk.lines.slice(from, until) }] : [];
    });
  });
  protected readonly lineNumberWidth = computed(() => {
    let largest = 0;
    for (const hunk of this.hunks()) {
      const lines = hunk.gap ? [...hunk.gap.start, ...hunk.gap.end] : hunk.lines;
      for (const line of lines) largest = Math.max(largest, line.oldNumber ?? 0, line.newNumber ?? 0);
    }
    return `calc(${String(largest).length}ch + var(--space-2))`;
  });
  protected readonly currentDraft = computed(() => this.draft()?.identity === this.identity() ? this.draft() : null);
  protected readonly currentNotes = computed(() => this.notes().filter(note => note.identity === this.identity()));
  protected readonly skeletonRows = computed(() => Math.max(3, Math.min(12, this.file().add + this.file().del)));
  private readonly root = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private gapTrigger?: { row: number; button: HTMLElement };
  private readonly commentInput = viewChild<ElementRef<HTMLTextAreaElement>>('commentText');
  private focusedComment?: HTMLTextAreaElement;
  private returnFocus?: HTMLElement;
  private focusDraft = false;
  private requested?: string;

  constructor() {
    afterRenderEffect(cleanup => {
      if (this.open() || !this.bodyPresent()) return;
      const animations = this.bodyFold().nativeElement.getAnimations?.() ?? [];
      if (!animations.length) { this.bodyPresent.set(false); return; }
      let closing = true;
      void Promise.allSettled(animations.map(animation => animation.finished)).then(() => {
        if (closing && !this.open()) this.bodyPresent.set(false);
      });
      cleanup(() => { closing = false; });
    });
    afterRenderEffect(() => {
      if (!this.loadVisible()) return;
      if (this.currentContent()) { this.requested = undefined; return; }
      if (this.open() && this.allowed() && !this.file().binary && this.requested !== this.identity()) this.request('visible');
    });
    afterRenderEffect(() => {
      if (!this.bodyPresent()) { this.gapTrigger = undefined; return; }
      const hunks = this.hunks();
      const trigger = this.gapTrigger;
      if (trigger && !trigger.button.isConnected) {
        if (document.activeElement === document.body && hunks.some(hunk => hunk.gap?.row === trigger.row))
          this.root.querySelector<HTMLButtonElement>('[data-gap-row="' + trigger.row + '"] button')?.focus({ preventScroll: true });
        this.gapTrigger = undefined;
      }
    });
    afterRenderEffect(() => {
      const input = this.commentInput()?.nativeElement;
      if (input && input !== this.focusedComment && this.focusDraft) {
        this.focusDraft = false;
        if (document.activeElement instanceof HTMLElement) this.returnFocus = document.activeElement;
        input.focus({ preventScroll: true });
      } else if (!input && this.focusedComment && this.returnFocus?.isConnected) {
        this.returnFocus.focus({ preventScroll: true });
        this.returnFocus = undefined;
      }
      this.focusedComment = input;
    });
  }

  ngOnInit(): void {
    const identity = this.identity();
    const saved = this.bookmarks()?.get(identity);
    if (!saved) return;
    this.collapsedIdentity.set(saved.collapsed ? identity : null);
    this.expandedIdentity.set(saved.expanded && this.viewed() ? identity : null);
    this.allowedIdentity.set(saved.allowed ? identity : null);
    this.pageSelection.set({ identity, index: saved.page });
    this.draft.set(saved.draft);
    this.draftText.set(saved.text);
    this.notes.set(saved.notes);
  }

  ngOnDestroy(): void {
    const bookmarks = this.bookmarks();
    if (!bookmarks) return;
    const identity = this.identity(), collapsed = this.collapsedIdentity() === identity, expanded = this.expandedIdentity() === identity;
    const allowed = this.allowedIdentity() === identity, page = this.pageSelection(), draft = this.currentDraft(), notes = this.currentNotes();
    const index = page.identity === identity ? page.index : 0;
    if (collapsed || expanded || allowed || index || draft || notes.length) {
      bookmarks.set(identity, { collapsed, expanded, allowed, page: index, draft, text: draft ? this.draftText() : '', notes });
    } else bookmarks.delete(identity);
  }

  protected stepLines(direction: 1 | -1): void {
    this.pageSelection.set({ identity: this.identity(), index: Math.max(0, Math.min(this.linePages() - 1, this.page() + direction)) });
  }

  protected toggle(): void {
    if (this.open()) { this.collapsing.emit(); this.collapsedIdentity.set(this.identity()); }
    else {
      this.collapsedIdentity.set(null);
      this.expandedIdentity.set(this.identity());
      if (!this.currentContent() && this.allowed()) this.request('selected');
    }
  }
  protected markViewed(): void {
    this.viewedChange.emit({ fileId: this.file().id, rev: this.file().rev, viewed: !this.viewed() });
  }
  protected request(reason: DiffFileRequest['reason']): void {
    this.requested = this.identity();
    if (reason === 'large' || reason === 'deleted') this.allowedIdentity.set(this.identity());
    this.fileRequested.emit({ fileId: this.file().id, rev: this.file().rev, mode: this.mode(), reason });
  }
  protected gapCount(gap: DiffContextGap): number {
    return Math.min(gap.remaining, TASK_REVIEW_CONTEXT_LINES, Math.max(0, this.contextBudget()));
  }
  protected activateGap(gap: DiffContextGap, action: DiffGapRequest['action'], event: MouseEvent): void {
    if (gap.pending || (action !== 'hide' && !this.gapCount(gap))) return;
    if (event.currentTarget instanceof HTMLElement) this.gapTrigger = { row: gap.row, button: event.currentTarget };
    this.gapRequested.emit({ fileId: this.file().id, rev: this.file().rev, row: gap.row, action });
  }
  protected context(hunkId: string, direction: 'before' | 'after', remaining: number): void {
    this.contextRequested.emit({ fileId: this.file().id, rev: this.file().rev, mode: this.mode(), hunkId, direction, count: Math.min(20, remaining) });
  }
  protected startComment(line: DiffLine): void {
    this.focusDraft = true;
    this.draft.set({ identity: this.identity(), line });
    this.draftText.set('');
  }
  protected sendComment(): void {
    const draft = this.currentDraft();
    const text = this.draftText().trim();
    if (!draft || !text) return;
    const side = draft.line.kind === 'del' ? 'old' : 'new';
    const line = side === 'old' ? draft.line.oldNumber : draft.line.newNumber;
    if (line === undefined) return;
    this.commented.emit({ fileId: this.file().id, path: this.file().path, rev: this.file().rev, line, side, text });
    this.notes.update(notes => [...notes.slice(-99), { identity: this.identity(), lineId: draft.line.id, text }]);
    this.draft.set(null);
  }
  protected commentKeydown(event: KeyboardEvent): void {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && !event.isComposing) { event.preventDefault(); this.sendComment(); }
    if (event.key === 'Escape') { event.stopPropagation(); this.draft.set(null); }
  }
}
