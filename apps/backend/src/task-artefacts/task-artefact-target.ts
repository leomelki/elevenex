import { and, eq, isNull, ne, or } from 'drizzle-orm';
import type { DrizzleDB } from '../database/database.provider.js';
import { repos, sessions, workspaces } from '../database/schema/index.js';
import { managedArtefactDirectory } from './task-artefact-directory.js';

export function activeArtefactTarget(db: Pick<DrizzleDB, 'select'>, sessionId: number, taskId: number) {
  return db.select({
    path: workspaces.path,
    createdAt: workspaces.createdAt,
    poolWorktreeId: workspaces.poolWorktreeId,
    repoId: repos.id,
    projectId: repos.projectId,
    repoPath: repos.path,
  }).from(workspaces)
    .innerJoin(repos, eq(repos.id, workspaces.repoId))
    .innerJoin(sessions, eq(sessions.workspaceId, workspaces.id))
    .where(and(
      eq(sessions.id, sessionId), eq(workspaces.id, taskId),
      or(eq(workspaces.isDefault, false), and(eq(sessions.surface, 'orchestrator'), eq(sessions.repoId, workspaces.repoId), eq(workspaces.path, repos.path))),
      eq(workspaces.taskState, 'ready'),
      eq(workspaces.linkStatus, 'linked'), isNull(workspaces.archivedAt),
      ne(sessions.status, 'archived'), ne(sessions.surface, 'agent'),
    )).get();
}

export type ArtefactTarget = NonNullable<ReturnType<typeof activeArtefactTarget>>;

export function sameArtefactTarget(before: ArtefactTarget, after: ArtefactTarget): boolean {
  return after.createdAt === before.createdAt && after.path === before.path &&
    after.poolWorktreeId === before.poolWorktreeId && after.repoPath === before.repoPath &&
    after.repoId === before.repoId && after.projectId === before.projectId;
}

export async function resolveNativeArtefactDirectory(
  db: DrizzleDB,
  sessionId: number,
  taskId: number,
  cwd: string,
): Promise<string | undefined> {
  const task = activeArtefactTarget(db, sessionId, taskId);
  if (!task || task.path !== cwd) return undefined;
  const directory = await managedArtefactDirectory(
    [task.projectId, task.repoId, taskId], [task.repoPath, cwd], true,
  );
  const current = activeArtefactTarget(db, sessionId, taskId);
  return current && sameArtefactTarget(task, current) ? directory : undefined;
}
