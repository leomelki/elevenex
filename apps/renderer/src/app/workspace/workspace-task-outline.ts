import type { WorkspaceSession, WorkspaceTask } from '@elevenex/shared';
import type { ProjectMark, TaskOutline, TaskSession } from '../tasks';
import type { TaskConversations } from './workspace-outline';
import { workspaceAgentRow, workspaceTaskStage } from './workspace.models';
import { workspaceTaskSignal } from './workspace-task-progress';

/** Everything that a row of the sidebar is made of. */
export interface TaskOutlineParts {
  readonly task: WorkspaceTask;
  readonly known: TaskConversations | undefined;
  readonly project: ProjectMark;
  /** Durable ids of sessions that began as a local draft, and the ids they were mounted under. */
  readonly renderIds: ReadonlyMap<number, string>;
  readonly native: readonly TaskSession[];
  readonly starting: readonly TaskSession[];
  readonly scope: string | null;
}

/** Tasks that did not change keep their view model, so their rows are not drawn again. */
export class TaskOutlines {
  private last = new Map<number, { readonly parts: TaskOutlineParts; readonly outline: TaskOutline }>();

  of(all: readonly TaskOutlineParts[]): readonly TaskOutline[] {
    const next: typeof this.last = new Map();
    for (const parts of all) {
      const before = this.last.get(parts.task.id);
      const same = before && (Object.keys(parts) as (keyof TaskOutlineParts)[]).every(key => before.parts[key] === parts[key]);
      next.set(parts.task.id, same ? before : { parts, outline: taskOutline(parts) });
    }
    this.last = next;
    return [...next.values()].map(entry => entry.outline);
  }
}

function taskOutline({ task, known, project, renderIds, native, starting, scope }: TaskOutlineParts): TaskOutline {
  const stage = workspaceTaskStage(task), closed = stage === 'closed', archive = known?.archive;
  const row = (session: WorkspaceSession): TaskSession => ({
    ...workspaceAgentRow(session), id: String(session.id), title: session.name, status: session.status === 'archived' ? 'done' : session.status,
    canDelete: session.canDelete, mentionScope: scope ?? undefined,
  });
  const nested = (session: WorkspaceSession): Partial<TaskSession> => {
    const pages = known?.children.get(session.id);
    return {
      parentId: session.parentSessionId === undefined ? null : String(session.parentSessionId), childCount: session.childCount ?? 0,
      childrenLoading: pages?.loading ?? false, childrenError: pages?.error ?? null, moreChildren: !!pages?.next,
    };
  };
  return {
    id: String(task.id), title: task.name, stage, project, temporary: task.temporary,
    ...(closed ? {} : { workspace: workspaceTaskSignal(task) ?? undefined }),
    ...(task.projectRepositoryCount > 1 ? { repo: task.repoName } : {}),
    ...(archive?.exists && !closed && task.state === 'ready' ? { archive: {
      sessions: archive.rows.map(row), loaded: archive.loaded, loading: archive.loading, error: archive.error,
      // One that was opened by a link is shown before the list was read.
      more: archive.loaded ? !!archive.next : archive.rows.length > 0,
    } } : {}),
    ...(task.keptWorkspace ? { kept: task.keptWorkspace } : {}),
    moreSessions: !!known?.older.next, loadingOlderSessions: known?.older.loading ?? false,
    canAddSession: task.state === 'ready',
    sessions: [
      ...(known?.rows ?? []).map(session => ({
        ...row(session), ...nested(session), renderId: renderIds.get(session.id),
        ...(session.commandCount ? { commands: session.commandCount } : {}),
      })),
      ...native, ...starting,
    ],
  };
}
