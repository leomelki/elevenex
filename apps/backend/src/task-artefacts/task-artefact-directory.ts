import { BadRequestException, Logger } from '@nestjs/common';
import { lstat, mkdir, realpath, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { confinedPath, isMissing } from '../code-workspace/code-files.js';
import { getElevenexDataRoot } from '../config/app-data-paths.js';

type ArtefactDirectoryScope =
  | readonly [projectId: number]
  | readonly [projectId: number, repoId: number]
  | readonly [projectId: number, repoId: number, taskId: number];

const logger = new Logger('TaskArtefactDirectory');

async function directoryChild(parent: string, name: string, create: boolean): Promise<string> {
  const path = join(parent, name);
  if (create) {
    try { await mkdir(path, { mode: 0o700 }); }
    catch (error) {
      if (!(error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST')) throw error;
    }
  }
  if (!(await lstat(path)).isDirectory()) {
    throw new BadRequestException('Managed artefact directories must be regular directories.');
  }
  return confinedPath({ root: parent }, `/${name}`);
}

function directorySegments(scope: ArtefactDirectoryScope): string[] {
  if (scope.some(id => !Number.isSafeInteger(id) || id < 1)) {
    throw new BadRequestException('Invalid artefact directory scope.');
  }
  return ['artefacts', ...scope.map(String)];
}

async function resolveDirectory(path: string): Promise<string> {
  try { return await realpath(path); }
  catch (error) {
    const parent = dirname(path);
    if (!isMissing(error) || parent === path) throw error;
    return join(await resolveDirectory(parent), basename(path));
  }
}

export async function managedArtefactDirectory(
  scope: readonly [projectId: number, repoId: number, taskId: number],
  checkoutRoots: readonly string[],
  create: boolean,
): Promise<string> {
  const segments = directorySegments(scope);
  let directory = await resolveDirectory(getElevenexDataRoot());
  const candidate = join(directory, ...segments);
  // Resolve aliases before creating directories so a linked data root cannot write into Git.
  const roots = await Promise.all([...new Set(checkoutRoots)].map(root => realpath(root)));
  if (roots.some(root => {
    const path = relative(root, candidate);
    return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
  })) throw new BadRequestException('The Elevenex artefact directory must be outside the repository and task checkout.');
  if (create) await mkdir(directory, { recursive: true, mode: 0o700 });
  for (const segment of segments) directory = await directoryChild(directory, segment, create);
  return directory;
}

export async function createArtefactFileParents(root: string, path: string): Promise<void> {
  let parent = root;
  for (const segment of path.split('/').slice(0, -1)) {
    parent = await directoryChild(parent, segment, true);
  }
}

/** Source files follow task history. Publication snapshots cascade in SQLite. */
export async function removeManagedArtefactDirectory(scope: ArtefactDirectoryScope): Promise<void> {
  try {
    let directory = await realpath(getElevenexDataRoot());
    for (const segment of directorySegments(scope)) directory = await directoryChild(directory, segment, false);
    await rm(directory, { recursive: true, force: true });
  } catch (error) {
    if (!isMissing(error)) logger.warn(`Could not remove managed artefact sources for ${scope.join('/')}: ${String(error)}`);
  }
}
