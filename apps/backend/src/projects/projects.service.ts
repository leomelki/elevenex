import { NavigationEventsService } from '../navigation/navigation-events.service.js';
import { isSqliteUniqueConstraintError } from '../database/sqlite-errors.js';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Optional,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { and, eq, isNotNull, isNull } from 'drizzle-orm';
import { DRIZZLE, type DrizzleDB } from '../database/database.provider.js';
import * as schema from '../database/schema/index.js';
import {
  DEFAULT_BROWSER_ISOLATION_MODE,
  DEFAULT_BROWSER_ISOLATION_SHARED_GLOBS,
} from '../browser-isolation/browser-isolation.defaults.js';
import { SessionsService } from '../sessions/sessions.service.js';
import { assertTaskHistoryCanBeDeleted } from '../tasks/task-deletion-guard.js';
import { removeManagedArtefactDirectory } from '../task-artefacts/task-artefact-directory.js';

export type ProjectListState = 'active' | 'archived' | 'all';

@Injectable()
export class ProjectsService {
  private readonly logger = new Logger(ProjectsService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly sessionsService: SessionsService,
    @Optional() private readonly navigationEvents?: NavigationEventsService,
  ) {}

  async findAll(state: ProjectListState = 'active') {
    const notHidden = eq(schema.projects.hidden, false);

    if (state === 'all') {
      return this.db.select().from(schema.projects).where(notHidden);
    }

    return this.db
      .select()
      .from(schema.projects)
      .where(
        and(
          notHidden,
          state === 'archived'
            ? isNotNull(schema.projects.archivedAt)
            : isNull(schema.projects.archivedAt),
        ),
      );
  }

  async findByName(name: string) {
    const rows = await this.db
      .select()
      .from(schema.projects)
      .where(eq(schema.projects.name, name));
    return rows[0] ?? null;
  }

  async setHidden(id: number, hidden: boolean) {
    await this.db
      .update(schema.projects)
      .set({ hidden, updatedAt: new Date().toISOString() })
      .where(eq(schema.projects.id, id));
  }

  async findOne(id: number) {
    const rows = await this.db
      .select()
      .from(schema.projects)
      .where(eq(schema.projects.id, id));

    if (rows.length === 0) {
      throw new NotFoundException(`Project with id ${id} not found`);
    }
    return rows[0];
  }

  async create(
    name: string,
    hidden = false,
    repositories: readonly {
      readonly name: string;
      readonly path: string;
    }[] = [],
  ) {
    try {
      const result = await Promise.resolve(
        this.db.transaction((tx) => {
          const rows = tx
            .insert(schema.projects)
            .values({ name, hidden })
            .returning()
            .all();
          const project = rows[0];

          tx.insert(schema.browserIsolationSettings)
            .values({
              projectId: project.id,
              mode: DEFAULT_BROWSER_ISOLATION_MODE,
              sharedGlobs: JSON.stringify(
                DEFAULT_BROWSER_ISOLATION_SHARED_GLOBS,
              ),
            })
            .run();

          // Prevalidated repository metadata is committed with its project so a failed create cannot leave a partial workspace.
          if (repositories.length)
            tx.insert(schema.repos)
              .values(
                repositories.map((repository) => ({
                  projectId: project.id,
                  name: repository.name,
                  path: repository.path,
                })),
              )
              .run();
          return project;
        }),
      );
      this.navigationEvents?.invalidate();
      return result;
    } catch (error: unknown) {
      if (isSqliteUniqueConstraintError(error)) {
        throw new ConflictException('Project name already exists');
      }
      throw error;
    }
  }

  async archive(id: number) {
    const project = await this.findOne(id);
    if (project.archivedAt) {
      return project;
    }

    const timestamp = new Date().toISOString();
    const rows = await this.db
      .update(schema.projects)
      .set({
        archivedAt: timestamp,
        updatedAt: timestamp,
      })
      .where(eq(schema.projects.id, id))
      .returning();

    void this.sessionsService.archiveAllByProject(id).catch((error) => {
      this.logger.error(
        `Failed to archive sessions for project ${id}`,
        error instanceof Error ? error.stack : String(error),
      );
    });

    this.navigationEvents?.invalidate();
    return rows[0];
  }

  async unarchive(id: number) {
    const project = await this.findOne(id);
    if (!project.archivedAt) {
      return project;
    }

    const timestamp = new Date().toISOString();
    const rows = await this.db
      .update(schema.projects)
      .set({
        archivedAt: null,
        updatedAt: timestamp,
      })
      .where(eq(schema.projects.id, id))
      .returning();

    this.navigationEvents?.invalidate();
    return rows[0];
  }

  async assertProjectIsActive(id: number) {
    const project = await this.findOne(id);
    if (project.archivedAt) {
      throw new ConflictException(
        'Archived projects are read-only. Restore the project before making changes.',
      );
    }
    return project;
  }

  parseListState(value: string | undefined): ProjectListState {
    if (value === undefined || value === '' || value === 'active') {
      return 'active';
    }
    if (value === 'archived' || value === 'all') {
      return value;
    }
    throw new BadRequestException(
      'Project state must be active, archived, or all',
    );
  }

  async updateAgentInstructions(id: number, instructions: string | null) {
    await this.findOne(id);
    const rows = await this.db
      .update(schema.projects)
      .set({
        agentInstructions: instructions,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(schema.projects.id, id))
      .returning();
    this.navigationEvents?.invalidate();
    return rows[0];
  }

  assertTaskHistoryCanBeDeleted(id: number) {
    assertTaskHistoryCanBeDeleted(this.db, { projectId: id });
  }

  async delete(id: number, options: { requireFinishedTasks?: boolean } = {}) {
    const rows = this.db.transaction((tx) => {
      if (options.requireFinishedTasks)
        assertTaskHistoryCanBeDeleted(tx, { projectId: id });
      return tx
        .delete(schema.projects)
        .where(eq(schema.projects.id, id))
        .returning()
        .all();
    });

    if (rows.length === 0) {
      throw new NotFoundException(`Project with id ${id} not found`);
    }
    this.navigationEvents?.invalidate();
    await removeManagedArtefactDirectory([id]);
    return rows[0];
  }
}
