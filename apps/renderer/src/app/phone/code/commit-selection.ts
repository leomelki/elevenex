import { computed, signal } from '@angular/core';
import type { BackendApi, WorkspaceCommitFile, WorkspaceCommitPreview, WorkspaceCommitQuery, WorkspaceCommitSelection } from '@elevenex/shared';
import type { PhoneTarget } from '../host/phone-engine';

const defaults: WorkspaceCommitSelection = { includeUnstaged: true, excluded: [], includedSecrets: [] };

function selected(file: WorkspaceCommitFile, choice: WorkspaceCommitSelection): boolean {
  return (file.staged || choice.includeUnstaged) && !choice.excluded.includes(file.path) &&
    (!file.flag || choice.includedSecrets.includes(file.path));
}

export interface CommitDraft {
  readonly scopeId: string;
  readonly branch: string;
  readonly revision?: string;
  readonly selection: WorkspaceCommitSelection;
  readonly query: string;
  readonly cursor?: string;
  readonly previous: readonly (string | undefined)[];
}

export function checkedPreview(value: WorkspaceCommitPreview, request: WorkspaceCommitQuery): boolean {
  const offset = Number(request.cursor ?? 0), end = offset + value.items.length, totals = value.selected;
  const chosen = value.items.filter(file => selected(file, request));
  if (!Number.isSafeInteger(offset) || offset < 0 || value.taskId !== request.taskId ||
      value.matches > value.total || end > value.matches ||
      new Set(value.items.map(row => row.path)).size !== value.items.length ||
      totals.files !== totals.staged + totals.unstaged || totals.files > value.total ||
      chosen.length > totals.files || value.items.length - chosen.length > value.total - totals.files ||
      chosen.filter(file => file.staged).length > totals.staged ||
      chosen.filter(file => !file.staged).length > totals.unstaged ||
      (!request.includeUnstaged && totals.unstaged !== 0) || value.unstaged > value.total ||
      (value.runningCount ?? value.running.length) < value.running.length) return false;
  return end === value.matches ? value.nextCursor === null : end > offset && value.nextCursor === String(end);
}

function toggle(paths: readonly string[], path: string): readonly string[] | null {
  if (paths.includes(path)) return paths.filter(value => value !== path);
  const added = [...paths, path];
  return added.length <= 1000 && new TextEncoder().encode(added.join('')).length <= 65_536 ? added : null;
}

/** One bounded page and server-wide exceptions. A later preview must still name the same checkout snapshot. */
export class CommitSelection {
  readonly query = signal('');
  readonly selection = signal(defaults);
  readonly preview = signal<WorkspaceCommitPreview | null>(null);
  readonly error = signal('');
  readonly pending = signal(false);
  readonly stale = signal(false);
  readonly previous = signal<readonly (string | undefined)[]>([]);
  readonly cursor = signal<string | undefined>(undefined);
  readonly ready = computed(() => !this.stale() && !this.pending() && !this.error() && !!this.preview()?.selected.files);
  private ticket = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private revision?: string;

  constructor(private readonly api: Pick<BackendApi, 'workspaceCommitPreview'>, private readonly target: PhoneTarget) {}

  snapshot(branch: string): CommitDraft {
    return { branch, scopeId: this.target.scopeId, revision: this.revision, selection: this.selection(),
      query: this.query(), cursor: this.cursor(), previous: this.previous() };
  }

  resume(draft: CommitDraft): void {
    this.revision = draft.revision;
    this.selection.set(draft.scopeId === this.target.scopeId ? draft.selection : { ...draft.selection, includedSecrets: [] });
    this.query.set(draft.query);
    this.cursor.set(draft.cursor);
    this.previous.set(draft.previous);
    this.refresh();
  }

  stop(): void {
    this.ticket++;
    clearTimeout(this.timer);
    this.pending.set(false);
  }

  reset(): void {
    this.revision = undefined;
    this.selection.set(defaults);
    this.stale.set(false);
    this.preview.set(null);
    this.query.set('');
    this.first();
  }

  invalidate(): void {
    this.stop();
    this.stale.set(true);
    this.error.set('The checkout changed. Review the current files and choose again.');
    // Never carry an exception for sensitive contents over to another revision.
    this.selection.set(defaults);
    this.preview.set(null);
  }

  filter(value: string): void {
    this.query.set(value);
    this.first(value ? 240 : 0);
  }

  scope(includeUnstaged: boolean): void {
    if (this.pending() || this.stale()) return;
    this.selection.update(selection => ({ ...selection, includeUnstaged, includedSecrets: [] }));
    this.first();
  }

  private first(delay = 0): void {
    this.previous.set([]);
    this.cursor.set(undefined);
    this.refresh(delay);
  }

  move(next: boolean): void {
    if (this.pending() || this.stale()) return;
    if (next) {
      const cursor = this.preview()?.nextCursor;
      if (!cursor) return;
      this.previous.update(stack => [...stack.slice(-63), this.cursor()]);
      this.cursor.set(cursor);
    } else {
      const stack = this.previous();
      if (!stack.length) return;
      this.cursor.set(stack.at(-1));
      this.previous.set(stack.slice(0, -1));
    }
    this.refresh();
  }

  picked(file: WorkspaceCommitFile): boolean {
    return selected(file, this.selection());
  }

  change(file: WorkspaceCommitFile): void {
    if (this.pending() || this.stale() || !this.preview()?.items.includes(file) ||
        !file.staged && !this.selection().includeUnstaged) return;
    const key = file.flag ? 'includedSecrets' : 'excluded';
    const paths = toggle(this.selection()[key], file.path);
    if (!paths) { this.error.set('Too many individual exceptions. Use staged files or reduce your selection.'); return; }
    this.selection.update(selection => ({ ...selection, [key]: paths }));
    this.refresh();
  }

  refresh(delay = 0): void {
    if (this.stale()) return;
    this.stop();
    this.error.set('');
    this.pending.set(true);
    const ticket = this.ticket;
    if (delay) this.timer = setTimeout(() => void this.read(ticket), delay);
    else void this.read(ticket);
  }

  private async read(ticket: number): Promise<void> {
    const request = { ...this.selection(), taskId: this.target.taskId, query: this.query(), cursor: this.cursor() };
    try {
      const result = await this.api.workspaceCommitPreview(this.target.scopeId, request);
      if (ticket !== this.ticket) return;
      if (!result.ok) {
        if (result.error.status === 409) this.invalidate();
        else this.error.set(result.error.message);
      } else if (this.revision && result.value.revision !== this.revision) this.invalidate();
      else if (!checkedPreview(result.value, request)) this.error.set('The commit preview is incomplete. Check the files again.');
      else {
        this.revision = result.value.revision;
        this.preview.set(result.value);
      }
    } catch {
      if (ticket === this.ticket) this.error.set('Couldn’t load the commit preview. Refresh files to continue.');
    } finally { if (ticket === this.ticket) this.pending.set(false); }
  }
}
