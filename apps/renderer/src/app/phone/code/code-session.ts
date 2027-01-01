import { InjectionToken, computed, inject, signal } from '@angular/core';
import type { BackendClientError, WorkspaceGitAction } from '@elevenex/shared';
import { PhoneWorkspace } from '../phone-workspace';
import type { CodeRoute } from '../navigation/phone-route';
import { EditorDocument } from './editor-document';
import { FileWriting } from './file-writing';
import type { NativeWriting } from '../host/native-writing';
import type { CommitDraft } from './commit-selection';
import type { Checkout, TextFile } from './code-read';

export interface DirectoryPosition {
  readonly cursors: readonly string[];
  readonly query: string;
  readonly mode: 'names' | 'text';
  readonly matchCase: boolean;
  readonly word: boolean;
}
export interface FileOperation {
  readonly identity: string;
  readonly action: 'create' | 'copy' | 'mkdir' | 'delete' | 'rename';
  readonly path: string;
  readonly target?: string;
}
export interface GitReceipt {
  readonly type: WorkspaceGitAction['type'];
  readonly branch: string;
  readonly changesRevision: string;
}

export function uncertain(error: BackendClientError): boolean {
  return !['unavailable', 'http'].includes(error.code) || error.reason === 'still-running' ||
    error.reason === 'git-timeout' || error.status === 408 || (error.status ?? 0) >= 500;
}

/** In-flight work belongs to its original task even when the screen leaves. */
export class TaskWrites {
  readonly pending = signal(false);
  readonly fileChanges = signal(0);
  readonly file = signal<FileOperation | null>(null);
  readonly git = signal<GitReceipt | null>(null);
  readonly blocked = computed(() => this.pending() || !!this.file() || !!this.git());
  readonly message = signal('');
  readonly commitMessage = signal('');
  readonly branchName = signal('');
  commitDraft?: CommitDraft;
}

/** One live machine shell, including lease renewals. No file data is stored in origin storage or history. */
export class CodeSession {
  private readonly files?: FileWriting;
  private readonly documents = signal<readonly EditorDocument[]>([]);
  readonly unsaved = computed(() => this.documents().filter(item => item.unsaved()));
  private readonly folders = new Map<string, DirectoryPosition>();
  private readonly writes = new Map<number, TaskWrites>();
  private editOnOpen?: { readonly taskId: number; readonly identity: string; readonly path: string };

  constructor(writing?: NativeWriting) {
    if (writing) {
      this.files = new FileWriting(writing, doc => this.documents().includes(doc));
      this.documents.set(this.files.restore());
    }
  }

  operations(taskId: number): TaskWrites {
    let task = this.writes.get(taskId);
    if (!task) {
      task = new TaskWrites();
      this.writes.set(taskId, task);
      if (this.writes.size > 48) {
        for (const [id, value] of this.writes) {
          if (id !== taskId && !value.blocked() && !value.commitMessage() && !value.branchName() && !value.commitDraft) {
            this.writes.delete(id);
            break;
          }
        }
      }
    }
    return task;
  }

  folder(target: Checkout, path: string): DirectoryPosition | undefined {
    return this.folders.get(JSON.stringify([target.taskId, target.identity, path]));
  }

  rememberFolder(target: Checkout, path: string, value: DirectoryPosition): void {
    const key = JSON.stringify([target.taskId, target.identity, path]);
    this.folders.delete(key);
    if (value.query || value.cursors.length || value.mode !== 'names' || value.matchCase || value.word) this.folders.set(key, value);
    if (this.folders.size > 24) this.folders.delete(this.folders.keys().next().value!);
  }

  editNext(target: Checkout, path: string): void {
    this.editOnOpen = { taskId: target.taskId, identity: target.identity, path };
  }

  find(taskId: number, path: string): EditorDocument | undefined {
    return this.documents().find(doc => doc.taskId === taskId && doc.base().path === path);
  }

  open(target: Checkout, file: TextFile, create?: (file: TextFile) => EditorDocument): EditorDocument | null {
    const previous = this.find(target.taskId, file.path);
    // A replacement checkout must never silently inherit a draft or its save revision.
    if (previous && !previous.matches(target) && previous.unsaved()) return previous;
    const existing = previous?.matches(target) ? previous : null;
    const list = this.documents().filter(doc => doc !== previous);
    if (list.length >= 12) {
      const oldest = list.findIndex(doc => !doc.unsaved());
      if (oldest < 0) return null;
      list.splice(oldest, 1);
    }
    const document = existing ?? create?.(file) ??
      new EditorDocument(target.taskId, target.identity, file, target.workspace, this.files?.record);
    if (existing) document.reconcile(file);
    const edit = this.editOnOpen;
    if (edit?.taskId === target.taskId && edit.identity === target.identity && edit.path === file.path) {
      this.editOnOpen = undefined;
      document.editing.set(!file.readOnly);
    }
    this.documents.set([...list, document]);
    return document;
  }

  forget(document: EditorDocument, discard = false): void {
    // Edits can arrive in a new view while an earlier rename or removal is pending.
    if (!document.saving() && (discard || !document.unsaved())) {
      if (discard) this.files?.record(document, true);
      this.documents.update(list => list.filter(doc => doc !== document));
    }
  }
}

// PhoneShell creates a new PhoneWorkspace per machine and drops it on sign-out.
// A weak key gives lazy tools the same lifetime without changing the shell providers.
const sessionsByMachine = new InjectionToken('Phone code sessions', {
  providedIn: 'root', factory: () => new WeakMap<PhoneWorkspace, CodeSession>(),
});

export function injectCodeSession(): CodeSession {
  const hub = inject(PhoneWorkspace), sessions = inject(sessionsByMachine);
  let state = sessions.get(hub);
  if (!state) sessions.set(hub, state = new CodeSession(hub.writing));
  return state;
}

export function currentCodeScope(hub: PhoneWorkspace, route: CodeRoute): string | undefined {
  return hub.nav.route() === route && hub.task()?.id === route.taskId ? hub.scope() ?? undefined : undefined;
}
