import { Injectable, effect, inject, signal } from '@angular/core';
import type {
  BackendResult, WorkspaceAppearance, WorkspaceProject, WorkspaceRepositorySetup, WorkspaceStage, WorkspaceUpdateProject,
} from '@elevenex/shared';
import { sameBackendData } from '../../backend/same-backend-data';
import { PhoneNavigation } from '../navigation/phone-navigation';
import { parseRoute, type WorkRoute } from '../navigation/phone-route';
import { StartDraft } from './start-draft';
import { PhoneDevice } from '../host/phone-device';
import { BriefWriting } from './brief-writing';

/** A write belongs to one machine and resource, even while the screen is away.
 * An interrupted request stays blocked until that resource has been read again. */
export class WorkWrite {
  readonly busy = signal('');
  readonly error = signal('');
  readonly uncertain = signal('');

  async run<T>(label: string, operation: () => Promise<BackendResult<T>>, validScope: () => boolean,
    before?: () => Promise<void>): Promise<T | null> {
    if (this.busy() || this.uncertain() || !validScope()) return null;
    this.busy.set(label);
    this.error.set('');
    let dispatched = false;
    try {
      if (before) await before();
      if (!validScope()) return null;
      dispatched = true;
      const result = await operation();
      if (validScope()) {
        if (result.ok) return result.value;
        if (result.error.code === 'http') {
          this.error.set(result.error.message);
          return null;
        }
      }
    } catch (issue) {
      if (!dispatched) {
        if (validScope()) this.error.set(issue instanceof Error ? issue.message : 'Review this action again.');
        return null;
      }
    }
    finally { this.busy.set(''); }
    this.uncertain.set(label);
    return null;
  }
}

export interface ProjectFolder extends WorkspaceRepositorySetup { readonly name: string }

export class ProjectDraft {
  readonly name = signal('');
  readonly appearance = signal<WorkspaceAppearance>({});
  readonly instructions = signal('');
  readonly original = signal<WorkspaceProject | null>(null);
  readonly folders = signal<readonly ProjectFolder[]>([]);
  readonly query = signal('~/');
  readonly browsing = signal(false);
  readonly details = signal(false);
  readonly writing = new WorkWrite();

  setOriginal(project: WorkspaceProject): void {
    this.name.set(project.name);
    this.appearance.set(project.appearance ?? {});
    this.instructions.set(project.agentInstructions ?? '');
    this.original.set(project);
  }

  changes(project: WorkspaceProject): WorkspaceUpdateProject {
    const name = this.name().trim();
    return {
      projectId: project.id,
      ...(name === project.name ? {} : { name }),
      ...(this.instructions() === (project.agentInstructions ?? '') ? {} : { agentInstructions: this.instructions() }),
      ...(sameBackendData(project.appearance ?? {}, this.appearance()) ? {} : { appearance: this.appearance() }),
    };
  }

  hasWork(): boolean {
    const project = this.original();
    return !!(this.writing.busy() || this.writing.uncertain() || this.folders().length ||
      project && Object.keys(this.changes(project)).length > 1);
  }
}

export class TaskDraft {
  readonly editing = signal<'task' | 'session' | null>(null);
  readonly taskName = signal<string | null>(null);
  readonly stage = signal<WorkspaceStage | null>(null);
  readonly original = signal<{ name: string; stage: WorkspaceStage } | null>(null);
  readonly sessionName = signal('');
  readonly archive = signal(false);
  readonly anchor = signal<number | undefined>(undefined);
  readonly expanded = signal<readonly number[]>([]);
  readonly folded = signal<ReadonlySet<number>>(new Set());
  readonly writing = new WorkWrite();

  hasWork(): boolean {
    return !!(this.writing.busy() || this.writing.uncertain() || this.taskName() !== null || this.stage() || this.sessionName());
  }
}

export interface WorkPage { readonly scopeId: string; readonly cursor: string }
export interface SavedBrief { readonly path: string; readonly draft: StartDraft }

/** The machine owns these drafts. Tab switches destroy views, never the writing
 * or a request identity. No credentials or prompts are added to navigation. */
@Injectable()
export class WorkPlaces {
  private readonly nav = inject(PhoneNavigation);
  readonly closed = signal<number | null>(null);
  readonly page = signal<(WorkPage & { readonly projectId: number }) | null>(null);
  readonly projectsPage = signal<WorkPage | null>(null);
  readonly projectQuery = signal('');
  readonly adding = signal<Extract<WorkRoute, {screen: 'new'}> | null>(null);
  readonly filter = signal<{ projectId: number; query: string } | null>(null);
  readonly creating = signal(new ProjectDraft());
  readonly archived = signal<readonly Pick<WorkspaceProject, 'id' | 'name'>[]>([]);
  readonly restore = new WorkWrite();
  readonly restoring = signal<number | null>(null);
  readonly saved = signal<readonly SavedBrief[]>([]);
  readonly recent = signal<readonly Pick<WorkspaceProject, 'id' | 'name'>[]>([]);
  private readonly briefs = new Map<string, StartDraft>();
  private readonly settings = new Map<number, ProjectDraft>();
  private readonly tasks = new Map<number, TaskDraft>();
  private readonly visits = signal(0);

  constructor() {
    const writing = inject(PhoneDevice).writing;
    if (!writing) return;
    const briefs = new BriefWriting(writing);
    for (const { path, draft, saved } of briefs.restore()) {
      if (saved || this.briefs.has(path)) this.saved.update(items => [...items, { path, draft }]);
      else this.briefs.set(path, draft);
    }
    effect(() => {
      this.visits();
      for (const [path, draft] of this.briefs) briefs.record({ path, draft }, false);
      for (const brief of this.saved()) briefs.record(brief, true);
    });
  }

  brief(path: string): StartDraft {
    const draft = this.remember(this.briefs, path, () => new StartDraft());
    this.visits.update(n => n + 1);
    return draft;
  }

  briefFor(taskId: number): SavedBrief | undefined {
    for (const [path, draft] of this.briefs) if (draft.pending()?.taskId === taskId) return { path, draft };
    return this.saved().find(item => item.draft.pending()?.taskId === taskId);
  }

  hasStart(path: string): boolean {
    return !!this.briefs.get(path)?.hasWork();
  }

  /** Keep the task receipt with its original draft. A new task on this exact
   * route must get a different identity, even after an interrupted start. */
  saveForLater(draft: StartDraft): boolean {
    const path = this.nav.key();
    if (this.briefs.get(path) !== draft || !draft.pending() || this.saved().length >= 12) return false;
    this.briefs.delete(path);
    this.saved.update(items => [{ path, draft }, ...items]);
    return true;
  }

  canResume(brief: SavedBrief): boolean {
    return !this.briefs.get(brief.path)?.busy() && !brief.draft.busy();
  }

  resume(brief: SavedBrief): void {
    const { path, draft } = brief, active = this.briefs.get(path), route = parseRoute(path);
    if (route?.screen !== 'new' || !this.canResume(brief)) return;
    if (active !== draft) {
      if (!this.saved().includes(brief)) return;
      this.saved.update(items => [
        ...(active?.hasWork() ? [{ path, draft: active }] : []),
        ...items.filter(item => item !== brief),
      ]);
      this.briefs.set(path, draft);
    }
    this.nav.open(route);
  }

  project(id: number): ProjectDraft {
    return this.remember(this.settings, id, () => new ProjectDraft());
  }

  task(id: number): TaskDraft {
    return this.remember(this.tasks, id, () => new TaskDraft());
  }

  visit(project: Pick<WorkspaceProject, 'id' | 'name'>): void {
    const { id, name } = project;
    this.recent.update(items => [{ id, name }, ...items.filter(item => item.id !== id)].slice(0, 5));
  }

  forgetProject(id: number): void {
    this.settings.delete(id);
    if (this.closed() === id) this.closed.set(null);
    if (this.filter()?.projectId === id) this.filter.set(null);
    if (this.page()?.projectId === id) this.page.set(null);
    for (const [path, draft] of this.briefs) {
      if (draft.project() === id && !draft.hasWork()) this.briefs.delete(path);
    }
    this.recent.update(items => items.filter(item => item.id !== id));
    this.projectsPage.set(null);
  }

  private remember<K, V extends { hasWork(): boolean }>(places: Map<K, V>, key: K, create: () => V): V {
    const draft = places.get(key) ?? create();
    places.delete(key);
    places.set(key, draft);
    // Retain a navigation stack of ordinary visits. Never evict unsent
    // writing or a request identity to make room for a different visit.
    if (places.size > 12) {
      for (const [id, place] of places) {
        if (id === key) break;
        if (place.hasWork()) continue;
        places.delete(id);
        break;
      }
    }
    return draft;
  }
}
