import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, desc, eq, gt, inArray, isNull, lt, ne, or, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { ORCHESTRATOR_PAGE_SIZE, type OrchestratorCreate, type OrchestratorListQuery, type OrchestratorSummary, type OrchestratorWorkQuery } from '@elevenex/shared';
import { DRIZZLE, type DrizzleDB } from '../database/database.provider.js';
import { orchestratorQuestions, projects, repos, sessionCompletionNotices, sessions, workspaces } from '../database/schema/index.js';
import { ProjectsService } from '../projects/projects.service.js';
import { ReposService } from '../repos/repos.service.js';
import { SessionsService } from '../sessions/sessions.service.js';
import { WorkspacesService } from '../workspaces/workspaces.service.js';
import { OrchestratorQuestionsService } from './orchestrator-questions.service.js';

const pending = sql<number>`(select count(*) from ${orchestratorQuestions} q where q.session_id = ${sessions.id} and q.answer is null)`;
const uncertain = sql<number>`exists(select 1 from ${sessionCompletionNotices} n where n.recipient_id = ${sessions.id} and n.state = 'unconfirmed')`;
const eligible = and(eq(workspaces.isDefault, true), eq(workspaces.repoId, sessions.repoId), eq(sessions.surface, 'orchestrator'),
  ne(sessions.status, 'archived'), eq(projects.hidden, false), isNull(projects.archivedAt));

@Injectable()
export class RepositoryOrchestratorsService {
  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly repositories: ReposService,
    private readonly projects: ProjectsService,
    private readonly workspaces: WorkspacesService,
    private readonly sessions: SessionsService,
    private readonly questions: OrchestratorQuestionsService,
  ) {}

  private rows() {
    return this.db.select({ session: sessions, workspaceId: workspaces.id, projectId: projects.id, repoName: repos.name, pendingQuestions: pending, unconfirmed: uncertain })
      .from(sessions).innerJoin(workspaces, eq(workspaces.id, sessions.workspaceId))
      .innerJoin(repos, eq(repos.id, sessions.repoId)).innerJoin(projects, eq(projects.id, repos.projectId));
  }

  get(sessionId: number) {
    const row = this.rows().where(and(eligible, eq(sessions.id, sessionId))).get();
    if (!row) throw new NotFoundException('Repository orchestrator not found.');
    return row;
  }

  summary(row: ReturnType<RepositoryOrchestratorsService['get']>, status: string): OrchestratorSummary {
    return { sessionId: row.session.id, workspaceId: row.workspaceId, repoId: row.session.repoId, name: row.session.name ?? 'Orchestrator',
      repoName: row.repoName, projectId: row.projectId, pendingQuestions: row.pendingQuestions, ...(row.unconfirmed ? { unconfirmedReturns: true } : {}),
      status: row.pendingQuestions || row.unconfirmed ? 'attention' : status };
  }

  list(query: OrchestratorListQuery, status: (row: typeof sessions.$inferSelect) => string, attention: readonly number[]) {
    const rows = this.rows().where(and(eligible,
      query.sessionId === undefined ? undefined : eq(sessions.id, query.sessionId),
      query.projectId === null ? undefined : eq(projects.id, query.projectId),
      query.after === undefined ? undefined : lt(sessions.id, query.after),
      query.needsYou ? or(gt(pending, 0), uncertain, attention.length ? inArray(sessions.id, attention) : undefined) : undefined,
    )).orderBy(desc(sessions.id)).limit(ORCHESTRATOR_PAGE_SIZE + 1).all();
    const items = rows.slice(0, ORCHESTRATOR_PAGE_SIZE).map(row => this.summary(row, status(row.session)));
    return { items, next: rows.length > items.length ? items.at(-1)!.sessionId : null };
  }

  async create(input: OrchestratorCreate) {
    const repo = await this.repositories.findOne(input.repoId);
    const project = await this.projects.assertProjectIsActive(repo.projectId);
    if (project.hidden) throw new BadRequestException('Choose a visible project repository.');
    const key = createHash('sha256').update(JSON.stringify(['repository-orchestrator', repo.id, input.requestId])).digest('hex');
    const launch = { key, fingerprint: JSON.stringify([input.name, input.provider]), hasPrompt: false };
    const prior = this.sessions.getSessionLaunch(launch);
    if (prior) return this.get(prior.sessionId);
    const workspace = await this.workspaces.ensureDefaultWorkspace(repo);
    if (workspace.path !== repo.path) throw new ConflictException('The repository checkout changed. Refresh its workspace before creating an orchestrator.');
    const provider = await this.sessions.resolveInitialAgentProvider(input.provider);
    if (provider === 'antigravity') throw new ConflictException({ code: 'orchestrator_harness', message: 'Antigravity needs a desktop send to start a turn. Choose a harness that can receive worker updates.' });
    const session = await this.sessions.create({ repoId: repo.id, workspaceId: workspace.id, name: input.name,
      surface: 'orchestrator', activeAgentProvider: provider, launch });
    return this.get(session.id);
  }

  work(query: OrchestratorWorkQuery) {
    const root = this.get(query.sessionId);
    const rows = this.db.select({ id: workspaces.id, name: workspaces.name,
      state: sql<string>`case when ${workspaces.archivedAt} is null then ${workspaces.taskState} else 'finished' end`,
      parentTaskId: sql<number | null>`case when json_valid(${workspaces.taskConfig}) then json_extract(${workspaces.taskConfig}, '$.parentTaskId') end`,
      sessionId: sql<number | null>`(select s.id from sessions s where s.workspace_id = workspaces.id and s.delegated_by_session_id = ${query.sessionId}
        and s.surface = 'session' and (s.status != 'archived' or workspaces.archived_at is not null) order by s.id desc limit 1)`,
    }).from(workspaces).where(and(eq(workspaces.taskCreatedBySessionId, query.sessionId), eq(workspaces.repoId, root.session.repoId),
      query.tasksAfter === undefined ? undefined : lt(workspaces.id, query.tasksAfter)))
      .orderBy(desc(workspaces.id)).limit(ORCHESTRATOR_PAGE_SIZE + 1).all();
    const items = rows.slice(0, ORCHESTRATOR_PAGE_SIZE);
    const unconfirmedReturns = root.unconfirmed ? this.sessions.delegationHandoffs.outbox.unconfirmedReturns(query.sessionId) : [];
    return { sessionId: query.sessionId, pendingQuestions: root.pendingQuestions, ...(unconfirmedReturns.length ? { unconfirmedReturns } : {}), tasks: { items, next: rows.length > items.length ? items.at(-1)!.id : null },
      questions: this.questions.page(query.sessionId, !!query.answered, query.questionsAfter) };
  }
}
