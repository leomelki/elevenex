import {
  ChangeDetectionStrategy, Component, DestroyRef, ElementRef, afterRenderEffect, computed, effect, inject, input, signal, untracked, viewChild,
} from '@angular/core';
import { ReferenceChoiceComponent, ReferenceVisit } from '../context/reference-choice.component';
import { fileReference } from './code-reference';
import { IconComponent } from '../../ui';
import { PhonePageComponent } from '../navigation/phone-page.component';
import type { CodeRoute } from '../navigation/phone-route';
import { PhoneWorkspace } from '../phone-workspace';
import { checkout, parentPath, readCode, sensitive, type Checkout, type FileView } from './code-read';
import { currentCodeScope, injectCodeSession, uncertain } from './code-session';
import { EditorComponent } from './editor.component';
import { firstDifference, type SelectionRange } from './editor-commands';
import { EditorDocument } from './editor-document';
import { FileActionsComponent, type FileIntent } from './file-actions.component';
import { inspectOperation, performFileOperation } from './file-operations';
import { watchEditor } from './file-watch';
import { FolderComponent } from './folder.component';
import { SourceComponent } from './source.component';

@Component({
  selector: 'ex-phone-files',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ReferenceChoiceComponent, PhonePageComponent, IconComponent, FolderComponent, EditorComponent, FileActionsComponent, SourceComponent],
  templateUrl: './files.component.html',
  styleUrl: './code.component.css',
  host: { '(keydown)': 'escape($event)' },
})
export class FilesComponent {
  readonly route = input.required<Extract<CodeRoute, { screen: 'files' }>>();
  protected readonly hub = inject(PhoneWorkspace);
  private readonly owner = inject(DestroyRef);
  private readonly element = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly session = injectCodeSession();
  private readonly engine = this.hub.connection.engine;
  protected readonly writes = computed(() => this.session.operations(this.route().taskId));
  protected readonly path = computed(() => this.route().path ?? '');
  protected readonly name = computed(() => this.path().split('/').at(-1) || 'Files');
  protected readonly parent = parentPath;
  private readonly page = viewChild.required(PhonePageComponent);
  private readonly editor = viewChild(EditorComponent);
  private readonly reload = signal(0);
  private readonly visible = signal(!document.hidden);
  private readonly scope = computed(() => currentCodeScope(this.hub, this.route()));
  private readonly workspace = computed(() => {
    const task = this.hub.task();
    return task && { projectId: task.projectId, repoId: task.repoId, branchName: task.branchName };
  }, { equal: (a, b) => a?.projectId === b?.projectId && a?.repoId === b?.repoId && a?.branchName === b?.branchName });
  protected readonly revealed = signal<Checkout | null>(null);
  protected readonly target = signal<Checkout | null>(null);
  protected readonly cursors = signal<readonly string[]>([]);
  protected readonly data = signal<FileView | null>(null);
  protected readonly doc = signal<EditorDocument | null>(null);
  protected readonly busy = signal(false);
  protected readonly error = signal('');
  protected readonly actionError = signal('');
  protected readonly panel = signal<'main' | 'actions' | 'copy' | 'compare' | 'discard'>('main');
  protected readonly recovery = signal('');
  protected readonly inspecting = signal(false);
  protected readonly comparisonLine = computed(() => {
    const doc = this.doc(), disk = doc?.latest();
    return doc && disk ? firstDifference(doc.text(), disk.content) : undefined;
  });
  private readonly restore = signal('');
  private inspection?: AbortController;
  protected readonly aligned = computed(() => {
    const target = this.target();
    return !!target && this.current(target) && this.hub.task()?.state === 'ready' && !this.busy() &&
      (!this.doc() || !!this.doc()?.matches(target));
  });
  protected readonly canSave = computed(() => {
    const doc = this.doc();
    return !!doc && this.aligned() && !this.error() && !this.writes().blocked() && !doc.base().readOnly &&
      doc.dirty() && !doc.saving() && !doc.needsCheck() && !doc.latest() && !this.editor()?.composing();
  });
  protected readonly canManage = computed(() => this.aligned() && !this.writes().blocked());
  protected readonly references = new ReferenceVisit();
  private readonly readerSelection = signal<SelectionRange | undefined>(undefined);
  protected readonly reference = computed(() => {
    const doc = this.doc(), route = this.route();
    return this.panel() === 'actions' && this.canManage() && !this.error() && doc && doc.base().path === route.path
      ? fileReference(doc, route.line, route.column, this.readerSelection()) : null;
  });
  private readingTop = 0;

  protected ask(button: HTMLButtonElement): void {
    const reference = this.reference();
    if (reference) this.references.open(reference, button, { top: this.readingTop, focus: 'file-actions' });
  }

  protected readonly hasDraft = computed(() => this.session.unsaved().some(doc => doc.taskId === this.route().taskId &&
    (doc.base().path === this.path() || doc.base().path.startsWith(this.path() + '/'))));

  constructor() {
    effect(onCleanup => {
      const route = this.route(), scope = this.scope();
      const workspace = this.workspace();
      this.reload();
      this.writes().fileChanges();
      const reveal = this.revealed();
      const controller = new AbortController();
      onCleanup(() => controller.abort());
      untracked(() => {
        this.target.set(null);
        if (sensitive(this.path()) && (!reveal || reveal.scopeId !== scope || !this.current(reveal))) {
          this.doc.set(null);
          this.data.set(null);
        }
        this.busy.set(false);
        this.panel.set('main');
        if (!scope || !workspace || this.hub.nav.route() !== route) return;
        this.busy.set(true);
        this.error.set('');
        void this.read(scope, route.taskId, controller.signal, reveal).catch(() => {
          if (!controller.signal.aborted) this.error.set('Couldn’t open this location. Try again.');
        }).finally(() => { if (!controller.signal.aborted) this.busy.set(false); });
      });
    });
    effect(onCleanup => {
      const target = this.target(), doc = this.doc();
      if (!target || !doc?.editing() || !this.aligned() || this.error() || this.panel() !== 'main' ||
          !this.visible() || doc.latest() || doc.needsCheck()) return;
      const owner = new AbortController();
      onCleanup(() => owner.abort());
      untracked(() => watchEditor(this.engine, target, doc, owner.signal, () => this.current(target) &&
        !this.busy() && !this.writes().pending() && !this.editor()?.composing() && !document.hidden,
      message => { if (this.current(target)) this.error.set(message); }));
    });
    afterRenderEffect(() => {
      const focus = this.restore(), panel = this.panel();
      if (panel === 'compare' || panel === 'discard') {
        this.page().jumpToTop();
        this.element.nativeElement.querySelector<HTMLElement>('[data-confirm]')?.focus();
      } else if (panel === 'main' && focus && !this.busy()) {
        this.restore.set('');
        this.element.nativeElement.querySelector<HTMLElement>('[data-focus="' + focus + '"]')?.focus();
      }
    });
    // The host can replace a document lease while hidden. Recheck a retained editor on a short return too.
    const resume = () => {
      this.visible.set(!document.hidden);
      if (!document.hidden && this.doc() && this.aligned() && !this.writes().pending() && this.panel() === 'main') this.refresh();
    };
    document.addEventListener('visibilitychange', resume);
    this.owner.onDestroy(() => {
      document.removeEventListener('visibilitychange', resume);
      this.inspection?.abort();
    });
  }

  private current(target: Checkout): boolean {
    const task = this.hub.task(), ws = target.workspace;
    return !this.owner.destroyed && this.hub.scope() === target.scopeId && task?.id === target.taskId &&
      (!ws || task.branchName === ws.branchName && task.repoId === ws.repoId && task.projectId === ws.projectId) &&
      this.hub.nav.route() === this.route() && this.route().taskId === target.taskId;
  }

  private async read(scopeId: string, taskId: number, signal: AbortSignal, permission: Checkout | null): Promise<void> {
    const path = this.path(), start = await checkout(this.engine, { scopeId, taskId }, signal);
    if (signal.aborted) return;
    const workspace = this.workspace();
    if (!workspace || this.hub.scope() !== scopeId || this.hub.nav.route() !== this.route()) return;
    const previous = this.session.find(taskId, path);
    if (!start.ok || start.value.branch !== undefined && start.value.branch !== workspace.branchName) {
      if (previous?.unsaved() && !sensitive(path)) {
        this.doc.set(previous);
        this.data.set(previous.base());
      }
      this.error.set(start.ok ? 'The task branch changed. Check Git before editing.' : start.error.message);
      return;
    }
    const target = { ...start.value, workspace };
    if (!this.current(target)) return;
    const reveal = !!permission && permission.identity === target.identity && this.current(permission);
    const cursors = this.session.folder(target, path)?.cursors ?? [];
    const result = await readCode(this.engine, target, path, signal, cursors.at(-1), reveal);
    if (signal.aborted || !this.current(target)) return;
    this.target.set(target);
    this.cursors.set(cursors);
    if (!result.ok || result.value.kind !== 'file') {
      if (previous?.unsaved() && !reveal && sensitive(path)) {
        this.doc.set(null);
        this.data.set({ kind: 'sensitive', path, message: 'This draft may contain secrets. Only show it if your screen is private.' });
      } else if (previous?.unsaved()) {
        this.doc.set(previous);
        this.data.set(previous.base());
        this.error.set(!result.ok ? result.error.message : 'The original file can no longer be edited.');
      } else {
        this.doc.set(null);
        this.data.set(result.ok ? result.value : null);
        this.error.set(result.ok ? '' : result.error.message);
      }
      return;
    }
    const file = result.value;
    const doc = this.session.open(target, file);
    if (!doc) {
      this.error.set('Twelve files have unsaved drafts. Save or discard a draft before opening another file.');
      return;
    }
    this.doc.set(doc);
    this.data.set(file);
    if (!doc.matches(target)) this.error.set('The checkout or branch changed. Copy your earlier draft before discarding it.');
  }

  protected refresh(): void {
    this.reload.update(n => n + 1);
  }

  protected async copyDraft(doc: EditorDocument): Promise<void> {
    if (this.doc() !== doc || !this.error() || sensitive(this.path())) return;
    try {
      await navigator.clipboard.writeText(doc.text());
      this.recovery.set('Draft copied.');
    } catch { this.recovery.set('Select and copy the text in the editor.'); }
  }

  protected turn(): void {
    this.page().jumpToTop();
    this.data.set(null);
    this.restore.set('file-search');
    this.refresh();
  }

  protected manage(copy = false, selection?: SelectionRange): void {
    if (!this.canManage()) return;
    this.actionError.set('');
    this.readerSelection.set(selection);
    this.readingTop = this.element.nativeElement.querySelector('main')?.scrollTop ?? 0;
    this.panel.set(copy ? 'copy' : 'actions');
    this.page().jumpToTop();
  }

  protected close(): void {
    this.restore.set(this.panel() === 'compare' && this.doc()?.editing() ? 'editor' : this.doc() ? 'file-actions' : 'new');
    this.panel.set('main');
  }

  protected escape(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.isComposing || event.key !== 'Escape') return;
    if (this.panel() === 'compare' || this.panel() === 'discard') {
      event.preventDefault();
      this.close();
    }
  }

  protected open(path: string): void {
    this.hub.nav.open({ screen: 'files', taskId: this.route().taskId, path: path || undefined });
  }

  protected toggleEdit(): void {
    const doc = this.doc();
    if (!doc || doc.base().readOnly) return;
    this.panel.set('main');
    this.page().jumpToTop();
    doc.editing.update(value => !value);
    this.restore.set(doc.editing() ? 'editor' : 'edit');
  }

  protected discard(): void {
    const doc = this.doc();
    if (!doc || doc.saving()) return;
    this.session.forget(doc, true);
    this.doc.set(null);
    this.data.set(null);
    this.panel.set('main');
    this.refresh();
  }

  protected async save(): Promise<void> {
    const doc = this.doc(), target = this.target(), writes = this.writes();
    if (!doc || !target || !this.canSave() || !this.current(target)) return;
    writes.pending.set(true);
    // The engine rechecks the checkout identity (including branch and start
    // commit) and file revision on write. No repository status scan is needed.
    try { await doc.save(this.engine, target, () => this.hub.scope() === target.scopeId); }
    finally { writes.pending.set(false); }
    if (!this.current(target) || this.doc() !== doc) return;
    if (doc.needsCheck()) this.refresh();
    else this.data.set(doc.base());
  }

  protected async perform({ action, destination }: FileIntent): Promise<void> {
    const target = this.target(), data = this.data(), doc = this.doc(), writes = this.writes();
    const item = doc?.base() ?? data;
    if (!target || !item || item.kind !== 'folder' && item.kind !== 'file' || !this.aligned() || !this.current(target) ||
        writes.blocked() || !(this.panel() === 'actions' || this.panel() === 'copy') || item.path !== this.path()) return;
    if ((action === 'rename' || action === 'delete') && (this.hasDraft() || this.error() || !item.path)) return;
    if (action !== 'delete' && this.session.unsaved().some(draft => draft.taskId === target.taskId &&
      (draft.base().path === destination || draft.base().path.startsWith(destination + '/')))) {
      this.actionError.set('That location has an unsaved draft. Recover it first.');
      return;
    }
    this.actionError.set('');
    writes.pending.set(true);
    const result = await performFileOperation(this.engine, target, item, action, destination, doc?.text() ?? '').catch(() => null);
    writes.pending.set(false);
    if (!result || !result.ok && uncertain(result.error)) {
      writes.file.set({ action, identity: target.identity, path: action === 'delete' || action === 'rename' ? item.path : destination,
        target: action === 'rename' ? destination : undefined });
      if (this.current(target)) this.close();
      return;
    }
    if (result.ok && (action === 'rename' || action === 'delete') && doc) this.session.forget(doc);
    if (!this.current(target)) {
      if (result.ok) writes.fileChanges.update(value => value + 1);
      return;
    }
    if (!result.ok) { this.actionError.set(result.error.message); return; }
    if (action === 'create') this.session.editNext(target, destination);
    this.open(action === 'delete' ? parentPath(item.path) : destination);
  }

  protected async inspect(): Promise<void> {
    const target = this.target(), writes = this.writes(), operation = writes.file();
    if (!target || !operation || this.inspection || !this.current(target)) return;
    const controller = this.inspection = new AbortController();
    this.inspecting.set(true);
    try {
      const result = await inspectOperation(this.engine, target, operation, controller.signal);
      if (!this.current(target) || writes.file() !== operation) return;
      this.recovery.set(result.message);
      if (result.checked) {
        writes.file.set(null);
        this.refresh();
      }
    } finally {
      this.inspection = undefined;
      if (!this.owner.destroyed) this.inspecting.set(false);
    }
  }

  protected verifiedOnComputer(): void {
    const operation = this.writes().file(), target = this.target();
    if (!target || !operation || operation.identity === target.identity || !this.current(target)) return;
    this.writes().file.set(null);
    this.recovery.set('Earlier operation checked on the computer. Nothing was repeated.');
    this.refresh();
  }
}
