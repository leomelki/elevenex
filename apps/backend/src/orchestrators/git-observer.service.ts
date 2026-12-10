import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { and, asc, eq, gt, inArray, ne } from 'drizzle-orm';
import {
  orchestratorPlanEntries as entries,
  orchestrators as leads,
  workspaces,
  repos,
} from '../database/schema/index.js';
import { OrchestratorBoard } from './board.service.js';
import { TaskGitService } from '../tasks/task-git.service.js';
import { worktreeSimpleGit } from '../config/system-paths.js';
import { GhCommandRunnerService } from '../github/gh-command-runner.service.js';
import { RepoContextResolverService } from '../github/repo-context-resolver.service.js';
import { NavigationEventsService } from '../navigation/navigation-events.service.js';
import type { LeadPlanEntry } from '@elevenex/shared';
import { enqueue, fingerprint, touch } from './orchestrator-events.js';

type Observation = {
  head?: string;
  stage: 'merged' | 'ready' | 'closed';
  summary: string;
  pr?: LeadPlanEntry['pr'];
};
function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
/** One scheduler for the machine. Git reads take only named branches. GitHub
 * receives one bounded query per repository window, independent of task count. */
@Injectable()
export class OrchestratorGitObserver
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private running = false;
  private readonly log = new Logger(OrchestratorGitObserver.name);
  constructor(
    private readonly board: OrchestratorBoard,
    private readonly git: TaskGitService,
    private readonly gh: GhCommandRunnerService,
    private readonly resolver: RepoContextResolverService,
    private readonly nav: NavigationEventsService,
  ) {}
  onApplicationBootstrap() {
    this.nav.on('orchestrator-changed', this.schedule);
    this.nav.on('orchestrator-task-closed', this.closed);
    this.schedule();
  }
  onModuleDestroy() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.nav.off('orchestrator-changed', this.schedule);
    this.nav.off('orchestrator-task-closed', this.closed);
  }
  private readonly closed = (taskId: number) => {
    const task = this.board.db
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, taskId))
      .get();
    if (!task?.ownerOrchestratorId) return;
    const entry = this.board
      .entries(task.ownerOrchestratorId)
      .find(
        (e) =>
          e.taskId === taskId &&
          !['released', 'merged', 'closed'].includes(e.stage),
      );
    if (entry)
      this.apply(entry.id, task.ownerOrchestratorId, {
        stage: 'closed',
        summary: 'Task closed by its owner.',
      });
  };
  private readonly schedule = () => {
    if (this.stopped || this.running || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.refresh().catch((e) => this.log.warn(e));
    }, 1500);
    this.timer.unref();
  };
  private async refresh() {
    this.running = true;
    let any = false;
    try {
      let after = 0;
      for (;;) {
        if (this.stopped) break;
        const batch = this.board.db
          .select({
            id: entries.id,
            leadId: leads.id,
            repoId: workspaces.repoId,
            path: repos.path,
            branch: workspaces.taskBranch,
            base: workspaces.startingCommit,
            closed: workspaces.archivedAt,
          })
          .from(entries)
          .innerJoin(
            leads,
            and(
              eq(leads.id, entries.orchestratorId),
              ne(leads.state, 'closed'),
            ),
          )
          .innerJoin(
            workspaces,
            and(
              eq(workspaces.id, entries.taskId),
              eq(workspaces.ownerOrchestratorId, leads.id),
            ),
          )
          .innerJoin(repos, eq(repos.id, workspaces.repoId))
          .where(
            and(
              gt(entries.id, after),
              inArray(entries.stage, ['reported', 'ready', 'failed']),
            ),
          )
          .orderBy(asc(entries.id))
          .limit(64)
          .all();
        if (!batch.length) break;
        any = true;
        after = batch[batch.length - 1].id;
        const byRepo = new Map<number, typeof batch>();
        for (const row of batch) {
          if (row.closed) {
            this.apply(row.id, row.leadId, {
              stage: 'closed',
              summary: 'Task closed by its owner.',
            });
            continue;
          }
          const group = byRepo.get(row.repoId) ?? [];
          group.push(row);
          byRepo.set(row.repoId, group);
        }
        for (const group of byRepo.values()) {
          if (this.stopped) break;
          const path = group[0].path,
            branches = [
              ...new Set(
                group.map((row) => row.branch).filter((b): b is string => !!b),
              ),
            ];
          if (!branches.length) continue;
          try {
            const git = worktreeSimpleGit(path, { readOnly: true }),
              base = await this.git.defaultBase(path);
            if (!base) continue;
            const refs = branches.map((b) => 'refs/heads/' + b);
            const [heads, merged] = await Promise.all([
              git.raw([
                'for-each-ref',
                '--format=%(refname)%09%(objectname)',
                ...refs,
              ]),
              git.raw([
                'for-each-ref',
                '--merged',
                base,
                '--format=%(refname)',
                ...refs,
              ]),
            ]);
            const local = new Map(
                heads
                  .trim()
                  .split('\n')
                  .map((line) => {
                    const [ref, oid] = line.trim().split('\t');
                    return [ref, oid] as const;
                  }),
              ),
              included = new Set(merged.trim().split(/\r?\n/));
            const prs = await this.pullRequests(path, branches).catch(
              () => new Map<string, Observation>(),
            );
            if (this.stopped) return;
            for (const row of group) {
              const ref = 'refs/heads/' + row.branch,
                candidate = prs.get(row.branch ?? '');
              const pr =
                candidate?.head === local.get(ref) ? candidate : undefined;
              const meaningfulMerge =
                !!row.base &&
                !!local.get(ref) &&
                local.get(ref) !== row.base &&
                included.has(ref);
              if (pr?.stage === 'merged' || meaningfulMerge)
                this.apply(row.id, row.leadId, {
                  ...pr,
                  stage: 'merged',
                  summary:
                    pr?.summary ?? 'Branch merged into the default branch.',
                });
              else if (pr) this.apply(row.id, row.leadId, pr);
              else if (!local.has(ref))
                this.apply(row.id, row.leadId, {
                  stage: 'closed',
                  summary: 'The task branch was deleted.',
                });
            }
          } catch {
            /* Temporary local or remote failures retain the last confirmed state. */
          }
        }
        if (batch.length < 64) break;
      }
    } finally {
      this.running = false;
      if (any && !this.stopped) {
        this.timer = setTimeout(() => {
          this.timer = undefined;
          this.schedule();
        }, 120000);
        this.timer.unref();
      }
    }
  }
  private async pullRequests(
    path: string,
    branches: string[],
  ): Promise<Map<string, Observation>> {
    const found = new Map<string, Observation>();
    const ctx = await this.resolver.resolve(path);
    if (!ctx.host || !ctx.owner || !ctx.repo || ctx.host !== 'github.com')
      return found;
    const fields = branches
      .map(
        (_, i) =>
          `b${i}:pullRequests(first:1,headRefName:$b${i},orderBy:{field:UPDATED_AT,direction:DESC}){nodes{number url state headRefOid baseRefName isCrossRepository reviewDecision commits(last:1){nodes{commit{statusCheckRollup{state}}}}}}`,
      )
      .join(' ');
    const vars = branches.map((_, i) => `$b${i}:String!`).join(',');
    const query = `query($owner:String!,$repo:String!,${vars}){repository(owner:$owner,name:$repo){defaultBranchRef{name} ${fields}}}`;
    const result: unknown = JSON.parse(
      await this.gh.run(
        [
          'api',
          'graphql',
          '--hostname',
          ctx.host,
          '-f',
          'query=' + query,
          '-f',
          'owner=' + ctx.owner,
          '-f',
          'repo=' + ctx.repo,
          ...branches.flatMap((b, i) => ['-f', `b${i}=${b}`]),
        ],
        path,
      ),
    );
    const r = object(object(object(result).data).repository),
      defaultBranch = object(r.defaultBranchRef).name;
    branches.forEach((b, i) => {
      const nodes = object(r['b' + i]).nodes,
        p = Array.isArray(nodes) ? object(nodes[0]) : {};
      if (
        p.isCrossRepository !== false ||
        p.baseRefName !== defaultBranch ||
        typeof p.number !== 'number' ||
        typeof p.url !== 'string' ||
        p.url.length > 1500 ||
        !['OPEN', 'MERGED', 'CLOSED'].includes(String(p.state))
      )
        return;
      const stage =
        p.state === 'MERGED'
          ? 'merged'
          : p.state === 'CLOSED'
            ? 'closed'
            : 'ready';
      const commits = object(p.commits).nodes;
      const check = Array.isArray(commits)
        ? object(object(object(commits[0]).commit).statusCheckRollup).state
        : undefined;
      const checks =
        check === 'SUCCESS'
          ? 'passed'
          : check === 'FAILURE' || check === 'ERROR'
            ? 'failed'
            : check === 'PENDING' || check === 'EXPECTED'
              ? 'pending'
              : undefined;
      found.set(b, {
        stage,
        head: typeof p.headRefOid === 'string' ? p.headRefOid : undefined,
        summary: `Pull request #${p.number} ${stage === 'ready' ? 'ready for review' : stage}.`,
        pr: {
          number: p.number,
          url: p.url,
          state: String(p.state),
          ...(checks ? { checks } : {}),
          ...(typeof p.reviewDecision === 'string'
            ? { review: p.reviewDecision.slice(0, 40) }
            : {}),
        },
      });
    });
    return found;
  }
  private apply(id: number, leadId: number, next: Observation) {
    const row = this.board.db
      .select()
      .from(entries)
      .where(and(eq(entries.id, id), eq(entries.orchestratorId, leadId)))
      .get();
    if (
      !row ||
      row.stage === 'released' ||
      row.stage === 'merged' ||
      row.stage === 'closed' ||
      (row.stage === next.stage &&
        JSON.stringify(row.pr) === JSON.stringify(next.pr ?? null))
    )
      return;
    this.board.db.transaction((tx) => {
      tx.update(entries)
        .set({
          stage: next.stage,
          pr: next.pr ?? null,
          updatedAt: new Date().toISOString(),
        })
        .where(eq(entries.id, id))
        .run();
      enqueue(tx, this.board.row(leadId), {
        kind: 'git',
        key: `git:${id}:${fingerprint([row.updatedAt, next.stage, next.pr])}`,
        entryId: id,
        summary: next.summary,
      });
      touch(tx, leadId);
    });
    this.nav.orchestratorChanged(leadId);
  }
}
