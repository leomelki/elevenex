import {
  Inject,
  ConflictException,
  Injectable,
  NotFoundException,
  forwardRef,
  Logger,
} from '@nestjs/common';
import { and, eq, isNull, isNotNull, or } from 'drizzle-orm';
import {
  currentWorkspaceForPath,
  assertWorkspaceCanExecute,
} from '../workspaces/workspace-ownership.js';
import { DRIZZLE, type DrizzleDB } from '../database/database.provider.js';
import * as schema from '../database/schema/index.js';
import { UserPtyManager } from './user-pty-manager.service.js';
import { getDefaultUserShellAsync } from '../config/system-paths.js';
import { promises as fs } from 'fs';
import * as path from 'path';

@Injectable()
export class UserTerminalService {
  private readonly logger = new Logger('UserTerminalService');
  private readonly startInFlight = new Map<
    number,
    Promise<{ success: boolean; error?: string }>
  >();

  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    @Inject(forwardRef(() => UserPtyManager))
    private readonly ptyManager: UserPtyManager,
  ) {}

  async create(dto: {
    worktreePath: string;
    name?: string;
    desktopOwner?: string;
    shell?: string;
  }) {
    const workspace = await currentWorkspaceForPath(this.db, dto.worktreePath);
    if (workspace) await assertWorkspaceCanExecute(this.db, workspace.id);
    const shell = dto.shell ?? (await getDefaultUserShellAsync());
    const name = dto.name || path.basename(shell);

    // Desktop and MCP admission share the same atomic task tab limit.
    return this.db.transaction(tx => {
      if (dto.desktopOwner && workspace && tx.select({ id: schema.userTerminals.id }).from(schema.userTerminals)
        .where(and(eq(schema.userTerminals.workspaceId, workspace.id), isNotNull(schema.userTerminals.desktopOwner))).limit(16).all().length === 16)
        throw new ConflictException('Close a terminal before opening another.');
      return tx.insert(schema.userTerminals).values({
        worktreePath: dto.worktreePath, workspaceId: workspace?.id ?? null, name, shell,
        desktopOwner: dto.desktopOwner ?? null,
      }).returning().get();
    });
  }

  async listByWorktree(worktreePath: string) {
    const workspace = await currentWorkspaceForPath(this.db, worktreePath);
    return this.db
      .select()
      .from(schema.userTerminals)
      .where(
        and(
          eq(schema.userTerminals.worktreePath, worktreePath),
          isNull(schema.userTerminals.agentRunId),
          workspace
            ? or(
                eq(schema.userTerminals.workspaceId, workspace.id),
                isNull(schema.userTerminals.workspaceId),
              )
            : isNull(schema.userTerminals.workspaceId),
        ),
      )
      .orderBy(schema.userTerminals.createdAt);
  }

  async findOne(id: number, agentAccess = false) {
    const rows = await this.db
      .select()
      .from(schema.userTerminals)
      .where(eq(schema.userTerminals.id, id));

    if (rows.length === 0 || (!agentAccess && (rows[0].agentRunId || this.ptyManager.desktopStream?.(id)?.agentOutput))) {
      throw new NotFoundException(`User terminal ${id} not found`);
    }
    return rows[0];
  }

  async rename(id: number, name: string) {
    const existing = await this.findOne(id);
    await this.db
      .update(schema.userTerminals)
      .set({ name })
      .where(eq(schema.userTerminals.id, id));
    return { ...existing, name };
  }

  async remove(id: number) {
    await this.findOne(id); // Throws if not found
    await this.ptyManager.destroy(id);
    await this.db
      .delete(schema.userTerminals)
      .where(eq(schema.userTerminals.id, id));
    return { success: true };
  }

  async startTerminal(
    terminalId: number,
  ): Promise<{ success: boolean; error?: string }> {
    const inFlight = this.startInFlight.get(terminalId);
    if (inFlight) {
      return inFlight;
    }

    const promise = this.startTerminalInternal(terminalId).finally(() => {
      if (this.startInFlight.get(terminalId) === promise) {
        this.startInFlight.delete(terminalId);
      }
    });
    this.startInFlight.set(terminalId, promise);
    return promise;
  }

  private async startTerminalInternal(
    terminalId: number,
  ): Promise<{ success: boolean; error?: string }> {
    const generation = this.ptyManager.getGeneration(terminalId);
    const terminal = await this.findOne(terminalId);
    await assertWorkspaceCanExecute(this.db, terminal.workspaceId);

    // A live shell can still be used if its original directory was moved or
    // removed. Avoid a filesystem round trip on every reattachment.
    if (this.ptyManager.isAlive(terminalId)) {
      return { success: true };
    }

    // Verify worktree path exists
    try {
      await fs.access(terminal.worktreePath);
    } catch {
      return {
        success: false,
        error: `Worktree path does not exist: ${terminal.worktreePath}`,
      };
    }

    // Spawn (handles both fresh create and tmux reattach internally)
    try {
      const spawned = await this.ptyManager.spawn(
        terminalId,
        terminal.worktreePath,
        terminal.shell,
        generation,
      );
      if (spawned === null) {
        return { success: false, error: 'Terminal start was cancelled' };
      }
      return { success: true };
    } catch (error) {
      this.logger.error(
        `Failed to spawn PTY for terminal ${terminalId}: ${error}`,
      );
      return { success: false, error: String(error) };
    }
  }
}
