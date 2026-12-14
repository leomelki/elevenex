import {
  BadRequestException,
  ConflictException,
  Injectable,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { and, asc, eq, gt, inArray } from 'drizzle-orm';
import { worktreeSimpleGit } from '../config/system-paths.js';
import { orchestratorGitJobs as jobs } from '../database/schema/index.js';
import { GhCommandRunnerService } from '../github/gh-command-runner.service.js';
import { RepoContextResolverService } from '../github/repo-context-resolver.service.js';
import { NavigationEventsService } from '../navigation/navigation-events.service.js';
import { TaskGitService } from '../tasks/task-git.service.js';
import { OrchestratorBoard } from './board.service.js';
import { latestLeadTurn } from './chat-records.js';
import { OrchestratorDecisions } from './decisions.service.js';
import { OrchestratorOwnership } from './ownership.service.js';
import { enqueue, fingerprint, touch } from './orchestrator-events.js';

type Job = typeof jobs.$inferSelect;
export function requiresGitApproval(
  action: Job['action'],
  autonomy: 'ask' | 'auto' | 'full',
): boolean {
  return autonomy !== 'full' || (action !== 'push' && action !== 'draft_pr');
}
const labels: Record<Job['action'], string> = {
  push: 'Push',
  draft_pr: 'Open draft pull request',
  merge: 'Merge pull request',
  force_push: 'Force-push',
  delete_branch: 'Delete remote branch',
};
type Proposal = {
  taskId: number;
  ownershipVersion: number;
  action: Job['action'];
  pr?: number;
  title?: string;
  body?: string;
  requestId: string;
};
@Injectable()
export class OrchestratorGitJobs
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly running = new Map<number, Promise<void>>();
  private stopped = false;
  constructor(
    private readonly board: OrchestratorBoard,
    private readonly ownership: OrchestratorOwnership,
    private readonly decisions: OrchestratorDecisions,
    private readonly git: TaskGitService,
    private readonly gh: GhCommandRunnerService,
    private readonly resolver: RepoContextResolverService,
    private readonly nav: NavigationEventsService,
  ) {}
  private get db() {
    return this.board.db;
  }
  onApplicationBootstrap() {
    this.db
      .update(jobs)
      .set({
        state: 'unconfirmed',
        error: 'Inspect the repository to confirm the previous operation.',
      })
      .where(eq(jobs.state, 'dispatching'))
      .run();
    void this.recover();
  }
  onModuleDestroy() {
    this.stopped = true;
  }
  private async recover() {
    let after = 0;
    for (;;) {
      const page = this.db
        .select()
        .from(jobs)
        .where(
          and(gt(jobs.id, after), inArray(jobs.state, ['approval', 'ready'])),
        )
        .orderBy(asc(jobs.id))
        .limit(16)
        .all();
      if (this.stopped || !page.length) return;
      after = page[page.length - 1].id;
      for (const row of page) {
        if (row.decisionId) await this.answer(row.decisionId);
        else await this.run(row.id);
      }
    }
  }
  private async target(
    leadId: number,
    input: Proposal,
  ): Promise<Job['target']> {
    const task = this.ownership.task(
      input.taskId,
      input.ownershipVersion,
      leadId,
    );
    if (
      task.taskState !== 'ready' ||
      task.archivedAt ||
      task.linkStatus !== 'linked' ||
      !task.taskBranch
    )
      throw new ConflictException('This task no longer has a ready branch.');
    const git = worktreeSimpleGit(task.path, { readOnly: true }),
      branch = task.taskBranch;
    const [status, urls] = await Promise.all([
      this.git.status(task.path),
      git.raw(['remote', 'get-url', '--push', '--all', 'origin']),
    ]);
    if (status.branch !== branch)
      throw new ConflictException('The checked-out branch changed.');
    const url = urls.trim();
    const repo = this.resolver.parseGitHubRemote(url);
    if (
      !repo ||
      /[\r\n]/.test(url) ||
      repo.host !== 'github.com' ||
      !/^[-.\w]+$/.test(repo.owner) ||
      !/^[-.\w]+$/.test(repo.repo)
    )
      throw new ConflictException(
        'This operation requires a single GitHub origin.',
      );
    const repository = repo.owner + '/' + repo.repo,
      base = (
        await this.gh.run(
          ['api', `repos/${repository}`, '--jq', '.default_branch'],
          task.path,
        )
      ).trim();
    if (base === branch || !base)
      throw new BadRequestException(
        'Select a task branch distinct from the default branch.',
      );
    const remote =
      (
        await git.raw([
          'ls-remote',
          '--heads',
          'origin',
          `refs/heads/${branch}`,
        ])
      )
        .trim()
        .split(/\s/)[0] || null;
    if (remote && !/^[a-f0-9]{40,64}$/.test(remote))
      throw new ConflictException('Could not verify the remote branch.');
    if (input.action === 'delete_branch' && !remote)
      throw new ConflictException('The remote branch does not exist.');
    if (
      (input.action === 'merge' || input.action === 'draft_pr') &&
      remote !== status.head
    )
      throw new ConflictException(
        'Push the exact task commit before opening or merging its pull request.',
      );
    const pr = input.pr ?? null;
    if (input.action === 'merge') {
      if (!pr)
        throw new BadRequestException('Specify the pull request number.');
      const data: unknown = JSON.parse(
        await this.gh.run(
          [
            'pr',
            'view',
            String(pr),
            '--repo',
            repository,
            '--json',
            'headRefName,headRefOid,baseRefName,isCrossRepository,state',
          ],
          task.path,
        ),
      );
      if (
        !data ||
        typeof data !== 'object' ||
        Reflect.get(data, 'headRefOid') !== status.head ||
        Reflect.get(data, 'headRefName') !== branch ||
        Reflect.get(data, 'isCrossRepository') !== false ||
        Reflect.get(data, 'baseRefName') !== base ||
        Reflect.get(data, 'state') !== 'OPEN'
      )
        throw new ConflictException(
          'The pull request no longer matches this task, commit and base.',
        );
    }
    return {
      repository,
      remoteHash: fingerprint(url),
      branch,
      base,
      commit: status.head,
      remoteCommit: remote,
      pr,
      title: input.title ?? task.name,
      body: input.body ?? '',
    };
  }
  async propose(leadId: number, input: Proposal) {
    const key = `git:${leadId}:${input.requestId}`,
      hash = fingerprint(input);
    const prior = this.db.select().from(jobs).where(eq(jobs.key, key)).get();
    if (prior) {
      if (prior.fingerprint !== hash)
        throw new ConflictException('Request ID already used.');
      return this.view(prior);
    }
    const host = this.board.active(leadId).sessionId;
    if (!host) throw new ConflictException('This lead has no active conversation.');
    const initiatingTurn = latestLeadTurn(this.db, host);
    const target = await this.target(leadId, input).catch((error: unknown) => {
      if (
        error instanceof ConflictException ||
        error instanceof BadRequestException
      )
        throw error;
      throw new ConflictException(
        'Could not verify the remote target. Check the task branch, origin and GitHub CLI access.',
      );
    });
    const row = this.db.transaction((tx) => {
      const lead = this.board.active(leadId);
      const current = latestLeadTurn(tx, host);
      if (host !== lead.sessionId || current?.id !== initiatingTurn?.id || current?.delivery?.completed)
        throw new ConflictException('The lead turn changed during target verification.');
      this.ownership.task(input.taskId, input.ownershipVersion, leadId);
      const approval = requiresGitApproval(input.action, lead.autonomy);
      const inserted = tx
        .insert(jobs)
        .values({
          key,
          fingerprint: hash,
          orchestratorId: leadId,
          taskId: input.taskId,
          ownershipVersion: input.ownershipVersion,
          action: input.action,
          target,
          state: approval ? 'approval' : 'ready',
        })
        .onConflictDoNothing()
        .returning()
        .get();
      if (!inserted) {
        const existing = tx.select().from(jobs).where(eq(jobs.key, key)).get()!;
        if (existing.fingerprint !== hash)
          throw new ConflictException('Request ID already used.');
        return existing;
      }
      if (!approval) return inserted;
      const label = labels[input.action],
        address =
          input.action === 'merge'
            ? `${target.repository}#${target.pr} into ${target.base}`
            : `${target.repository} · ${target.branch}`;
      const summary = `${label} · ${address} @ ${target.commit.slice(0, 12)}`;
      const entry = this.board
        .entries(leadId)
        .find((e) => e.taskId === input.taskId && e.stage !== 'released')!;
      const decision = this.decisions.raise(leadId, {
        entryId: entry.id,
        kind: 'approval',
        question: (summary + '?').slice(0, 300),
        options: [
          { label, detail: address.slice(0, 400) },
          { label: 'Decline' },
        ],
        approvalAction: {
          action: input.action,
          target: address.slice(0, 512),
          summary: summary.slice(0, 512),
        },
        brief: {
          title: label,
          summary: summary.slice(0, 1200),
          evidence: [
            { kind: 'metric', label: 'Exact commit', detail: target.commit },
          ],
        },
        pendingActionKey: `git:${inserted.id}`,
      });
      return tx
        .update(jobs)
        .set({ decisionId: decision.id })
        .where(eq(jobs.id, inserted.id))
        .returning()
        .get();
    });
    if (row.state === 'ready') void this.run(row.id);
    return this.view(row);
  }
  private view(row: Job) {
    return {
      jobId: row.id,
      state: row.state,
      decisionId: row.decisionId,
      branch: row.target.branch,
      commit: row.target.commit,
      error: row.error,
    };
  }
  async answer(id: number) {
    const job = this.db
      .select()
      .from(jobs)
      .where(eq(jobs.decisionId, id))
      .get();
    if (!job || !['ready', 'approval'].includes(job.state)) return;
    const d = this.decisions.get(id);
    if (
      d.state === 'withdrawn' ||
      (d.state === 'answered' && d.answer?.choice !== 'approve')
    ) {
      this.db
        .update(jobs)
        .set({ state: 'declined' })
        .where(eq(jobs.id, job.id))
        .run();
      return;
    }
    if (d.state !== 'answered') return;
    this.db
      .update(jobs)
      .set({ state: 'ready' })
      .where(eq(jobs.id, job.id))
      .run();
    await this.run(job.id);
  }
  private run(id: number): Promise<void> {
    const prior = this.running.get(id);
    if (prior) return prior;
    const op = this.execute(id).finally(() => this.running.delete(id));
    this.running.set(id, op);
    return op;
  }
  private async execute(id: number) {
    const job = this.db
      .select()
      .from(jobs)
      .where(and(eq(jobs.id, id), eq(jobs.state, 'ready')))
      .get();
    if (!job || this.stopped) return;
    let sent = false;
    try {
      const task = this.ownership.task(
          job.taskId,
          job.ownershipVersion,
          job.orchestratorId,
        ),
        key = await this.git.repositoryKey(task.path);
      await this.git.exclusive(key, async () => {
        const t = job.target;
        const fresh = await this.target(job.orchestratorId, {
          ...job,
          pr: t.pr ?? undefined,
          title: t.title,
          body: t.body,
          requestId: job.key,
        });
        const lead = this.board.active(job.orchestratorId);
        if (this.stopped || fingerprint(fresh) !== fingerprint(t))
          throw new ConflictException('The approved target changed.');
        if (requiresGitApproval(job.action, lead.autonomy)) {
          const d = job.decisionId ? this.decisions.get(job.decisionId) : null;
          if (
            !d ||
            d.state !== 'answered' ||
            d.answer?.choice !== 'approve' ||
            d.leadId !== lead.id ||
            d.kind !== 'approval'
          )
            throw new ConflictException('A current approval is required.');
        }
        this.ownership.task(
          job.taskId,
          job.ownershipVersion,
          job.orchestratorId,
        );
        sent = !!this.db
          .update(jobs)
          .set({ state: 'dispatching' })
          .where(and(eq(jobs.id, id), eq(jobs.state, 'ready')))
          .run().changes;
        if (!sent) return;
        if (job.action === 'merge')
          await this.gh.run(
            [
              'api',
              '--method',
              'PUT',
              `repos/${t.repository}/pulls/${t.pr}/merge`,
              '-f',
              'sha=' + t.commit,
              '-f',
              'merge_method=squash',
            ],
            task.path,
          );
        else if (job.action === 'draft_pr')
          await this.gh.run(
            [
              'pr',
              'create',
              '--repo',
              t.repository,
              '--draft',
              '--base',
              t.base,
              '--head',
              t.branch,
              '--title',
              t.title,
              '--body',
              t.body,
            ],
            task.path,
          );
        else {
          const ref = 'refs/heads/' + t.branch;
          const lease =
            job.action === 'push'
              ? []
              : [`--force-with-lease=${ref}:${t.remoteCommit ?? ''}`];
          await worktreeSimpleGit(task.path).raw([
            'push',
            ...lease,
            '--',
            'origin',
            (job.action === 'delete_branch' ? '' : t.commit) + ':' + ref,
          ]);
        }
        this.complete(
          job,
          'done',
          `${labels[job.action]} finished for ${t.repository} · ${t.branch}.`,
        );
      });
    } catch {
      this.complete(
        job,
        sent ? 'unconfirmed' : 'failed',
        sent
          ? 'The remote outcome is unknown. Inspect the exact branch or pull request before retrying.'
          : 'The task, authority or target changed, or the remote is unavailable. Reconcile from lead_board.',
      );
    }
  }
  private complete(
    job: Job,
    state: 'done' | 'failed' | 'unconfirmed',
    summary: string,
  ) {
    this.db.transaction((tx) => {
      tx.update(jobs)
        .set({ state, error: state === 'done' ? null : summary })
        .where(eq(jobs.id, job.id))
        .run();
      enqueue(tx, this.board.row(job.orchestratorId), {
        kind: 'git',
        key: `git-job:${job.id}`,
        summary,
      });
      touch(tx, job.orchestratorId);
    });
    this.nav.orchestratorChanged(job.orchestratorId);
  }
}
