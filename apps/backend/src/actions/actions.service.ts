import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import {
  and,
  asc,
  count,
  getTableColumns,
  gt,
  isNull,
  or,
  eq,
} from 'drizzle-orm';
import { currentWorkspaceForPath } from '../workspaces/workspace-ownership.js';
import { DRIZZLE, type DrizzleDB } from '../database/database.provider.js';
import * as schema from '../database/schema/index.js';
import { ActionPtyManager } from './action-pty-manager.service.js';

type ActionStatus = 'idle' | 'running' | 'success' | 'failed' | 'stopped';

/** Read and drain saved commands created by earlier releases. */
@Injectable()
export class ActionsService implements OnModuleInit {
  private readonly logger = new Logger('ActionsService');

  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly ptyManager: ActionPtyManager,
  ) {
    this.ptyManager.registerPersistence({
      flushCurrentOutput: (actionId, output) =>
        this.flushCurrentOutput(actionId, output),
      finalizeRun: (actionId, payload) => this.finalizeRun(actionId, payload),
    });
  }

  async onModuleInit(): Promise<void> {
    let after = 0;
    for (;;) {
      const rows = await this.db
        .select({
          id: schema.actions.id,
          name: schema.actions.name,
          worktreePath: schema.actions.worktreePath,
        })
        .from(schema.actions)
        .where(
          and(
            eq(schema.actions.status, 'running'),
            gt(schema.actions.id, after),
          ),
        )
        .orderBy(schema.actions.id)
        .limit(64);
      if (!rows.length) return;
      for (const action of rows) {
        after = action.id;
        const survives = await this.ptyManager
          .hasTmuxSessionForAction(action.id)
          .catch(() => undefined);
        if (survives === undefined) {
          this.logger.warn(
            'Could not verify the old Action ' +
              action.id +
              '. Its checkout remains reserved.',
          );
          continue;
        }
        if (survives) {
          this.logger.log(
            `Action ${action.id} ("${action.name}") has surviving tmux session, reattaching...`,
          );
          const reattached = await this.ptyManager.reattach(
            action.id,
            action.worktreePath,
          );
          if (reattached) {
            this.logger.log(`Successfully reattached to action ${action.id}`);
            continue;
          }
          this.logger.warn(
            'Keeping the checkout reserved for surviving Action ' + action.id,
          );
          continue;
        }

        const now = new Date().toISOString();
        await this.db
          .update(schema.actions)
          .set({
            status: 'stopped',
            updatedAt: now,
            lastFinishedAt: now,
          })
          .where(eq(schema.actions.id, action.id));
      }
    }
  }

  async listByWorktree(worktreePath: string, runningOnly = false) {
    const workspace = await currentWorkspaceForPath(this.db, worktreePath);
    const rows = await this.db
      .select(
        runningOnly
          ? { id: schema.actions.id, status: schema.actions.status }
          : getTableColumns(schema.actions),
      )
      .from(schema.actions)
      .where(
        and(
          eq(schema.actions.worktreePath, worktreePath),
          runningOnly ? eq(schema.actions.status, 'running') : undefined,
          workspace
            ? or(
                eq(schema.actions.workspaceId, workspace.id),
                isNull(schema.actions.workspaceId),
              )
            : isNull(schema.actions.workspaceId),
        ),
      )
      .orderBy(asc(schema.actions.createdAt));
    return rows;
  }

  async getRunningCount(worktreePath: string) {
    const rows = await this.db
      .select({ total: count() })
      .from(schema.actions)
      .where(
        and(
          eq(schema.actions.worktreePath, worktreePath),
          eq(schema.actions.status, 'running'),
        ),
      );

    return { count: rows[0]?.total ?? 0 };
  }

  async findOne(id: number) {
    const rows = await this.db
      .select()
      .from(schema.actions)
      .where(eq(schema.actions.id, id));

    if (rows.length === 0) {
      throw new NotFoundException(`Action ${id} not found`);
    }

    return rows[0];
  }

  async stop(id: number, requireStopped = false) {
    const action = await this.findOne(id);
    if (action.status !== 'running') return { success: true };
    const stopped = await this.ptyManager.stop(id, requireStopped);
    if (!stopped && requireStopped)
      await this.db
        .update(schema.actions)
        .set({ status: 'stopped', lastFinishedAt: new Date().toISOString() })
        .where(
          and(eq(schema.actions.id, id), eq(schema.actions.status, 'running')),
        );
    if (!stopped && !requireStopped) {
      throw new BadRequestException('Action is not running');
    }

    return { success: true };
  }

  async flushCurrentOutput(actionId: number, output: string): Promise<void> {
    await this.db
      .update(schema.actions)
      .set({
        currentOutput: output,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(schema.actions.id, actionId));
  }

  async finalizeRun(
    actionId: number,
    payload: {
      status: ActionStatus;
      currentOutput: string;
      lastOutput: string;
      lastExitCode: number | null;
      lastFinishedAt: string;
      updatedAt: string;
    },
  ): Promise<void> {
    await this.db
      .update(schema.actions)
      .set(payload)
      .where(eq(schema.actions.id, actionId));
  }
}
