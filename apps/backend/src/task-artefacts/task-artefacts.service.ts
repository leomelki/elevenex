import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, desc, eq, lt, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import {
  TASK_ARTEFACT_PAGE_SIZE,
  TASK_ARTEFACT_BUNDLE_BYTES,
  isTaskArtefactFilePath,
  type TaskArtefact,
  type TaskArtefactAddress,
  type TaskArtefactBundle,
  type TaskArtefactPage,
  type TaskArtefactPart,
} from '@elevenex/shared';
import { DRIZZLE, type DrizzleDB } from '../database/database.provider.js';
import { taskArtefacts, sessions, workspaces } from '../database/schema/index.js';
import { codeWrite, publicFileError } from '../code-workspace/code-files.js';
import { NavigationEventsService } from '../navigation/navigation-events.service.js';
import { artefactContent, type ArtefactSource } from './task-artefact-content.js';
import { artefactDocument } from './artefact-document.js';
import { inspectArtefactHtml } from './artefact-html-inspection.js';
import { createArtefactFileParents, managedArtefactDirectory, removeManagedArtefactDirectory } from './task-artefact-directory.js';
import { activeArtefactTarget, sameArtefactTarget, type ArtefactTarget } from './task-artefact-target.js';

interface ArtefactFileWrite {
  readonly path: string;
  readonly content: string;
  readonly encoding?: 'utf8' | 'base64';
  readonly expectedFileRevision?: string;
}

const { current, content, fingerprint } = taskArtefacts;
const metadata = {
  taskId: taskArtefacts.taskId, id: taskArtefacts.id, revision: taskArtefacts.revision,
  title: taskArtefacts.title, folder: taskArtefacts.folder, entry: taskArtefacts.entry,
  format: taskArtefacts.format, publishedAt: taskArtefacts.publishedAt, bytes: taskArtefacts.bytes,
  parts: taskArtefacts.parts, sessionId: taskArtefacts.sessionId,
  version: taskArtefacts.version, versionLabel: taskArtefacts.versionLabel,
};
function publicMetadata({ versionLabel, ...row }: Omit<TaskArtefact, 'versionLabel'> & { readonly versionLabel: string | null }): TaskArtefact {
  return { ...row, ...(versionLabel === null ? {} : { versionLabel }) };
}
const isCurrent = sql`${current} = 1`;
const byId = (taskId: number, id: string) => and(eq(taskArtefacts.taskId, taskId), eq(taskArtefacts.id, id));

export interface ArtefactPublication extends ArtefactSource {
  readonly body?: string;
  readonly id: string;
  readonly title: string;
  readonly folder: readonly string[];
  readonly entry: boolean;
  readonly parts: readonly TaskArtefactPart[];
  readonly expectedRevision?: number;
  readonly versionLabel?: string;
}

@Injectable()
export class TaskArtefactsService {
  private readonly writing = new Set<string>();

  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly navigation: NavigationEventsService,
  ) {}

  /** Desktop catalogue access also covers a repository workspace with an orchestrator. */
  assertReadable(workspaceId: number): void {
    const row = this.db.select({ isDefault: workspaces.isDefault }).from(workspaces).where(eq(workspaces.id, workspaceId)).get();
    if (!row || (row.isDefault && !this.db.select({ id: sessions.id }).from(sessions)
      .where(and(eq(sessions.workspaceId, workspaceId), eq(sessions.surface, 'orchestrator'))).limit(1).get()))
      throw new NotFoundException('Artefact workspace not found.');
  }

  list(taskId: number, after?: number): TaskArtefactPage {
    const items = this.db.select(metadata).from(taskArtefacts).where(and(
      eq(taskArtefacts.taskId, taskId), isCurrent,
      after === undefined ? undefined : lt(taskArtefacts.revision, after),
    )).orderBy(desc(taskArtefacts.revision)).limit(TASK_ARTEFACT_PAGE_SIZE + 1).all();
    const page = items.slice(0, TASK_ARTEFACT_PAGE_SIZE).map(publicMetadata);
    return { taskId, items: page, next: items.length > page.length ? page.at(-1)!.revision : null };
  }

  versions(taskId: number, id: string, after?: number): TaskArtefactPage {
    const rows = this.db.select(metadata).from(taskArtefacts).where(and(
      byId(taskId, id), after === undefined ? undefined : lt(taskArtefacts.revision, after),
    )).orderBy(desc(taskArtefacts.revision)).limit(TASK_ARTEFACT_PAGE_SIZE + 1).all();
    const items = rows.slice(0, TASK_ARTEFACT_PAGE_SIZE).map(publicMetadata);
    return { taskId, items, next: rows.length > items.length ? items.at(-1)!.revision : null };
  }

  read(address: TaskArtefactAddress): { artefact: TaskArtefact; content: string; bundle?: TaskArtefactBundle } {
    const row = this.db.select({ artefact: metadata, content, bundle: taskArtefacts.bundle }).from(taskArtefacts).where(and(
      byId(address.taskId, address.id),
      address.revision === undefined ? isCurrent : eq(taskArtefacts.revision, address.revision),
    )).get();
    if (!row) throw new NotFoundException('This artefact revision was not found in this task.');
    return { artefact: publicMetadata(row.artefact), content: row.content, ...(row.bundle ? { bundle: row.bundle } : {}) };
  }

  async writeFile(taskId: number, sessionId: number, input: ArtefactFileWrite, signal: AbortSignal) {
    signal.throwIfAborted();
    const { path, content, encoding, expectedFileRevision } = input;
    if (!isTaskArtefactFilePath(path)) throw new BadRequestException('Use a relative artefact path with forward slashes.');
    if (encoding === 'base64' && (content.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(content))) {
      throw new BadRequestException('Provide valid base64 bytes.');
    }
    const bytes = Buffer.from(content, encoding ?? 'utf8');
    if (bytes.length > TASK_ARTEFACT_BUNDLE_BYTES) throw new BadRequestException('A managed artefact file must be at most 3 MiB.');
    const task = this.publicationTarget(taskId, sessionId);
    const key = `${taskId}:${path.toLowerCase()}`;
    if (this.writing.has(key)) throw new ConflictException('This artefact file is being saved by another session. Try again.');
    this.writing.add(key);
    try {
      const directory = await this.sourceDirectory(taskId, task, true);
      this.assertSameTarget(task, this.publicationTarget(taskId, sessionId));
      signal.throwIfAborted();
      await createArtefactFileParents(directory, path);
      const { revision } = await codeWrite({ root: directory }, {
        path: `/${path}`, content: bytes.toString('base64'), revision: expectedFileRevision ?? null,
      }, async () => {
        if (directory !== await this.sourceDirectory(taskId, task, false)) {
          throw new ConflictException('The managed artefact directory changed while saving.');
        }
        this.assertSameTarget(task, this.publicationTarget(taskId, sessionId));
      }, signal);
      this.assertSameTarget(task, this.publicationTarget(taskId, sessionId));
      return { directory, path, fileRevision: revision, bytes: bytes.length };
    } catch (error) {
      // A permanent deletion can race directory creation for a legacy workspace.
      if (!this.db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, taskId)).get()) {
        await removeManagedArtefactDirectory([task.projectId, task.repoId, taskId]);
      }
      publicFileError(error);
    } finally {
      this.writing.delete(key);
    }
  }

  private async prepare(taskId: number, sessionId: number, input: ArtefactPublication, signal: AbortSignal) {
    signal.throwIfAborted();
    if (new Set(input.parts.map(part => part.id)).size !== input.parts.length) {
      throw new BadRequestException('Artefact part IDs must be distinct.');
    }
    if (input.format !== 'html' && input.parts.length) throw new BadRequestException('Custom parts are supported for HTML. Markdown and charts supply their own parts.');
    const task = this.publicationTarget(taskId, sessionId);
    const root = input.source === 'managed' && input.path !== undefined
      ? await this.sourceDirectory(taskId, task, false).catch(publicFileError)
      : task.path;
    let source: ArtefactSource = input;
    if (input.body !== undefined) {
      if (input.format !== 'html' || !input.body.trim() || input.content !== undefined || input.path !== undefined ||
          input.chart !== undefined || input.bundleRoot !== undefined || input.files !== undefined) {
        throw new BadRequestException('Supply body alone with format "html" for a styled document fragment.');
      }
      source = { format: 'html', content: artefactDocument(input.title, input.body) };
    }
    const payload = await artefactContent(root, source, signal);
    signal.throwIfAborted();
    return { task, payload };
  }

  async check(taskId: number, sessionId: number, input: ArtefactPublication, signal: AbortSignal) {
    const { task, payload } = await this.prepare(taskId, sessionId, input, signal);
    const files = payload.bundle?.files ?? [];
    const inspection = input.format === 'html' ? await inspectArtefactHtml(payload.content, input.parts, payload.bundle, signal) : undefined;
    signal.throwIfAborted();
    this.assertSameTarget(task, this.publicationTarget(taskId, sessionId));
    return {
      bytes: payload.bytes + files.reduce((total, file) => total + Buffer.byteLength(file.base64, 'base64'), 0),
      files: 1 + files.length,
      ...inspection,
    };
  }

  async publish(taskId: number, sessionId: number, input: ArtefactPublication, signal: AbortSignal): Promise<TaskArtefact> {
    const { task, payload } = await this.prepare(taskId, sessionId, input, signal);
    const { id, title, folder, entry, format, expectedRevision, versionLabel } = input;
    const parts = payload.parts ?? input.parts;
    const hash = createHash('sha256').update(JSON.stringify([
      title, folder, entry, format, parts, payload.content,
      ...(payload.bundle || versionLabel ? [payload.bundle, versionLabel] : []),
    ])).digest('hex');
    const result = this.db.transaction(tx => {
      const latestTask = this.publicationTarget(taskId, sessionId, tx);
      this.assertSameTarget(task, latestTask);
      const latest = tx.select({ artefact: metadata, fingerprint }).from(taskArtefacts)
        .where(and(byId(taskId, id), isCurrent)).get();
      if (latest?.fingerprint === hash) return { artefact: latest.artefact, changed: false };
      if (latest?.artefact.revision !== expectedRevision) {
        throw new ConflictException({
          code: 'artefact_revision_conflict',
          message: 'The artefact changed. Read its current revision before publishing an update.',
          currentRevision: latest?.artefact.revision ?? null,
        });
      }
      if (latest) tx.update(taskArtefacts).set({ current: false })
        .where(eq(taskArtefacts.revision, latest.artefact.revision)).run();
      const artefact = tx.insert(taskArtefacts).values({
        taskId, id, title, folder, entry, format, parts, current: true, sessionId,
        publishedAt: new Date().toISOString(), fingerprint: hash, content: payload.content, bytes: payload.bytes,
        bundle: payload.bundle, version: (latest?.artefact.version ?? 0) + 1, versionLabel,
      }).returning(metadata).get();
      return { artefact, changed: true };
    }, { behavior: 'immediate' });
    if (result.changed) this.navigation.artefactChanged(taskId);
    return publicMetadata(result.artefact);
  }

  private sourceDirectory(taskId: number, task: ArtefactTarget, create: boolean) {
    return managedArtefactDirectory([task.projectId, task.repoId, taskId], [task.repoPath, task.path], create);
  }

  private assertSameTarget(before: ArtefactTarget, after: ArtefactTarget) {
    if (!sameArtefactTarget(before, after)) {
      throw new ConflictException('The task checkout changed during the artefact operation.');
    }
  }

  private publicationTarget(taskId: number, sessionId: number, db: Pick<DrizzleDB, 'select'> = this.db): ArtefactTarget {
    const row = activeArtefactTarget(db, sessionId, taskId);
    if (!row) throw new ConflictException('Publishing requires an active session in a ready coding task.');
    return row;
  }
}
