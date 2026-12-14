import { ConflictException, Inject, Injectable, Module } from '@nestjs/common';
import { and, eq, isNull } from 'drizzle-orm';
import { worktreeSimpleGit } from '../config/system-paths.js';
import { DRIZZLE, type DrizzleDB } from '../database/database.provider.js';
import {
  orchestrators as leads,
  workspaces,
  repos,
} from '../database/schema/index.js';
import { TaskGitModule } from '../tasks/task-git.module.js';
import { TaskGitService } from '../tasks/task-git.service.js';
import { isLeadDirectory } from '../workspaces/lead-directory.js';
import { coordinatorFor } from './parallel-identity.js';

@Injectable()
export class OrchestratorCheckout {
  private readonly fetched = new Map<string, number>();
  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly git: TaskGitService,
  ) {}
  /** Only called as the host starts a new turn, before the harness receives its cwd. */
  async refresh(sessionId: number, signal: AbortSignal) {
    if (coordinatorFor(this.db, sessionId)) return 'parallel' as const;
    const row = this.db
      .select({ lead: leads, workspace: workspaces, repo: repos })
      .from(leads)
      .innerJoin(workspaces, eq(workspaces.id, leads.checkoutWorkspaceId))
      .innerJoin(repos, eq(repos.id, leads.repoId))
      .where(eq(leads.sessionId, sessionId))
      .get();
    if (
      !row ||
      row.lead.state !== 'active' ||
      row.workspace.role !== 'lead_checkout' ||
      row.workspace.linkStatus !== 'linked' ||
      row.workspace.taskState !== 'ready' ||
      row.workspace.archivedAt
    )
      throw new ConflictException('This lead is not active.');
    // Current hosts have a private data directory. Refresh Git only for a
    // pre-upgrade lead that still owns its original snapshot.
    if (isLeadDirectory(row.workspace)) return;
    if (row.workspace.checkoutMode !== 'snapshot' || row.workspace.poolWorktreeId === null)
      throw new ConflictException('The lead checkout changed.');
    if (
      row.lead.checkoutRefreshedAt &&
      Date.now() - Date.parse(row.lead.checkoutRefreshedAt) < 120000
    )
      return;
    const ref = await this.git.defaultBase(row.repo.path);
    if (!ref) throw new ConflictException('No default branch to refresh.');
    const key = await this.git.repositoryKey(row.repo.path),
      cacheKey = key + '\n' + ref;
    if (Date.now() - (this.fetched.get(cacheKey) ?? 0) >= 120000) {
      await this.git.refresh(row.repo.path, ref);
      this.fetched.delete(cacheKey);
      this.fetched.set(cacheKey, Date.now());
      if (this.fetched.size > 64) {
        const oldest = this.fetched.keys().next();
        if (!oldest.done) this.fetched.delete(oldest.value);
      }
    }
    await this.git.exclusive(key, async () => {
      signal.throwIfAborted();
      const current = this.db
        .select()
        .from(workspaces)
        .where(
          and(
            eq(workspaces.id, row.workspace.id),
            eq(workspaces.role, 'lead_checkout'),
            isNull(workspaces.archivedAt),
          ),
        )
        .get();
      if (
        !current ||
        !current.path ||
        current.path !== row.workspace.path ||
        current.poolWorktreeId === null ||
        current.taskState !== 'ready' ||
        current.linkStatus !== 'linked'
      )
        throw new ConflictException('The lead checkout changed.');
      const [status, head] = await Promise.all([
        this.git.status(current.path),
        this.git.resolve(row.repo.path, ref),
      ]);
      signal.throwIfAborted();
      // A person can use the Terminal on this checkout. Never discard their edits.
      if (status.dirty || status.branch)
        throw new ConflictException(
          'The lead snapshot contains local changes. Preserve them and restore a clean detached checkout before retrying.',
        );
      if (status.head !== head)
        await worktreeSimpleGit(current.path).raw([
          'checkout',
          '--detach',
          head,
        ]);
      this.db
        .update(leads)
        .set({
          checkoutRef: ref,
          checkoutCommit: head,
          checkoutRefreshedAt: new Date().toISOString(),
        })
        .where(eq(leads.id, row.lead.id))
        .run();
    });
  }
}
@Module({
  imports: [TaskGitModule],
  providers: [OrchestratorCheckout],
  exports: [OrchestratorCheckout],
})
export class OrchestratorCheckoutModule {}
