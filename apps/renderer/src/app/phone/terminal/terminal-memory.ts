import { Injectable, signal } from '@angular/core';
import { TASK_TERMINAL_INPUT_BYTES, type TaskTerminal, type TaskTerminalList } from '@elevenex/shared';
import type { PhoneWorkspace } from '../phone-workspace';

export class RunNotes {
  private readonly draft = signal('');
  readonly paste = this.draft.asReadonly();
  readonly inputIssue = signal('');

  constructor(private readonly hasRoom: () => boolean = () => true) {}

  save(text: string): string {
    if (text.length > TASK_TERMINAL_INPUT_BYTES) return 'Select a smaller block of text. The limit is 64 KiB.';
    if (text && !this.draft() && !this.hasRoom()) return 'Clear a paste draft in another terminal first. This phone holds 16 drafts.';
    this.draft.set(text);
    return '';
  }
}

/** The shell's machine lifetime outlasts route components, including during a document lease renewal.
 * Keep only unfinished reviews and uncertainty. Never persist output, clipboard text or sent keys. */
export class TaskNotes {
  readonly action = signal<'pending' | 'unknown' | null>(null);
  private readonly runs = new Map<string, { id: number; title: string; notes: RunNotes }>();

  constructor(private readonly hasRoom: () => boolean) {}

  forRun(row: TaskTerminal): RunNotes {
    const key = row.id + '/' + row.generation;
    const existing = this.runs.get(key);
    if (existing) return existing.notes;
    const notes = new RunNotes(this.hasRoom);
    this.runs.set(key, { id: row.id, title: row.title, notes });
    return notes;
  }

  hasDraft(row: TaskTerminal): boolean { return !!this.runs.get(row.id + '/' + row.generation)?.notes.paste(); }

  reconcile(list: TaskTerminalList): void {
    const current = new Set(list.terminals.map(row => row.id + '/' + row.generation));
    for (const [key, { notes }] of this.runs) {
      if (!current.has(key) && !notes.paste()) this.runs.delete(key);
    }
  }

  /** Output may expire or a script may replace this generation while a review is open.
   * Keep the text accessible without giving it any path into a replacement process. */
  endedDrafts(list: TaskTerminalList) {
    const live = new Set(list.terminals.filter(row => row.alive).map(row => row.id + '/' + row.generation));
    return [...this.runs].flatMap(([key, run]) => !live.has(key) && run.notes.paste() ? [{ key, ...run }] : []);
  }

  get draftCount(): number { return [...this.runs.values()].filter(run => !!run.notes.paste()).length; }

  get hasWork(): boolean {
    return !!this.action() || [...this.runs.values()].some(({ notes }) => !!notes.paste() || !!notes.inputIssue());
  }
}

@Injectable({ providedIn: 'root' })
export class TerminalMemory {
  private readonly workspaces = new WeakMap<PhoneWorkspace, Map<number, TaskNotes>>();

  task(hub: PhoneWorkspace, taskId: number): TaskNotes {
    let tasks = this.workspaces.get(hub);
    if (!tasks) this.workspaces.set(hub, tasks = new Map());
    for (const [id, notes] of tasks) if (id !== taskId && !notes.hasWork) tasks.delete(id);
    let notes = tasks.get(taskId);
    if (!notes) {
      const room = () => [...tasks.values()].reduce((sum, task) => sum + task.draftCount, 0) < 16;
      tasks.set(taskId, notes = new TaskNotes(room));
    }
    return notes;
  }
}
