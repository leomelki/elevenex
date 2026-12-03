import { ConflictException, Inject, Injectable } from '@nestjs/common';
import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  notInArray,
  or,
  sql,
} from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { supervisorBoot } from '../../task-apps/supervisor-identity.js';
import type { AgentTerminalState } from '@elevenex/shared';
import { DRIZZLE, type DrizzleDB } from '../../database/database.provider.js';
import {
  terminalReceipts as receipts,
  userTerminals as tabs,
} from '../../database/schema/index.js';

export interface TerminalActor {
  taskId: number;
  sessionId: number;
}
export type TerminalReceipt = typeof receipts.$inferSelect;
const active = ['pending_approval', 'starting', 'running'] as const;
const retention = 30 * 24 * 60 * 60 * 1000;

@Injectable()
export class TerminalJournal {
  readonly owner = randomUUID();
  private bootRead?: Promise<string>;
  private boot(): Promise<string> {
    return (this.bootRead ??= supervisorBoot().catch((error) => {
      this.bootRead = undefined;
      throw error;
    }));
  }
  /** Commit the host boot before granting a spawn. A crash can lose output
   * and the direct PTY; it cannot silently release an unverified checkout. */
  async authorizeSpawn(runId: string): Promise<void> {
    const boot = await this.boot();
    this.db
      .update(receipts)
      .set({ executionBoot: boot })
      .where(eq(receipts.runId, runId))
      .run();
  }
  async unconfirmed(taskId: number): Promise<number> {
    const condition = and(
      eq(receipts.taskId, taskId),
      eq(receipts.state, 'outcome_unknown'),
      isNotNull(receipts.executionBoot),
    );
    if (
      !this.db
        .select({ id: receipts.runId })
        .from(receipts)
        .where(condition)
        .limit(1)
        .get()
    )
      return 0;
    const boot = await this.boot();
    this.db
      .update(receipts)
      .set({ executionBoot: null })
      .where(and(condition, ne(receipts.executionBoot, boot)))
      .run();
    return (
      this.db
        .select({ total: sql<number>`count(*)` })
        .from(receipts)
        .where(condition)
        .get()?.total ?? 0
    );
  }
  constructor(@Inject(DRIZZLE) private readonly db: DrizzleDB) {}

  onModuleInit(): void {
    this.db
      .update(receipts)
      .set({ state: 'stopped' })
      .where(eq(receipts.state, 'pending_approval'))
      .run();
    this.db
      .update(receipts)
      .set({ state: 'outcome_unknown' })
      .where(inArray(receipts.state, ['starting', 'running']))
      .run();
  }

  byRequest(actor: TerminalActor, key: string) {
    return this.db
      .select()
      .from(receipts)
      .where(
        and(
          eq(receipts.taskId, actor.taskId),
          eq(receipts.sessionId, actor.sessionId),
          eq(receipts.requestId, key),
        ),
      )
      .get();
  }
  byId(actor: TerminalActor, id: string) {
    return this.db
      .select()
      .from(receipts)
      .where(
        and(
          eq(receipts.runId, id),
          eq(receipts.taskId, actor.taskId),
          eq(receipts.sessionId, actor.sessionId),
        ),
      )
      .get();
  }
  recent(actor: TerminalActor, before?: { at: number; id: string }) {
    return this.db
      .select()
      .from(receipts)
      .where(
        and(
          eq(receipts.taskId, actor.taskId),
          eq(receipts.sessionId, actor.sessionId),
          before === undefined
            ? undefined
            : or(
                lt(receipts.createdAt, before.at),
                and(
                  eq(receipts.createdAt, before.at),
                  lt(receipts.runId, before.id),
                ),
              ),
        ),
      )
      .orderBy(desc(receipts.createdAt), desc(receipts.runId))
      .limit(33)
      .all();
  }
  reserve(
    actor: TerminalActor,
    requestId: string,
    fingerprint: string,
    root: string,
    shell: string,
    title: string,
  ) {
    return this.db.transaction((tx) => {
      const previous = this.byRequest(actor, requestId);
      if (previous) {
        if (previous.fingerprint !== fingerprint)
          throw new ConflictException(
            'This requestId belongs to a different launch.',
          );
        return { receipt: previous };
      }
      const expired = tx
        .select({ id: receipts.runId })
        .from(receipts)
        .where(
          and(
            lt(receipts.createdAt, Date.now() - retention),
            notInArray(receipts.state, [...active]),
            isNull(receipts.executionBoot),
          ),
        )
        .limit(64)
        .all();
      if (expired.length)
        tx.delete(receipts)
          .where(
            inArray(
              receipts.runId,
              expired.map((row) => row.id),
            ),
          )
          .run();
      const taskTabs = tx
        .select({ id: tabs.id })
        .from(tabs)
        .where(
          and(eq(tabs.workspaceId, actor.taskId), isNotNull(tabs.desktopOwner)),
        )
        .limit(16)
        .all();
      if (taskTabs.length >= 16)
        throw new ConflictException(
          'Terminal limit reached. Close or dispose an ended tab before starting another.',
        );
      if (
        (tx
          .select({ total: sql<number>`count(*)` })
          .from(receipts)
          .get()?.total ?? 0) >= 16384
      )
        throw new ConflictException('Terminal receipt capacity reached.');
      const [receipt] = tx
        .insert(receipts)
        .values({
          ...actor,
          runId: randomUUID(),
          requestId,
          fingerprint,
          state: 'pending_approval',
          createdAt: Date.now(),
        })
        .returning()
        .all();
      const tab = tx
        .insert(tabs)
        .values({
          workspaceId: actor.taskId,
          worktreePath: root,
          shell,
          name: title,
          desktopOwner: this.owner,
          agentRunId: receipt.runId,
        })
        .returning({ id: tabs.id })
        .get();
      return { receipt, tabId: tab.id };
    });
  }
  finish(id: string, state: AgentTerminalState, exitCode: number | null): void {
    this.db
      .update(receipts)
      .set({
        state,
        exitCode,
        ...(['exited', 'stopped', 'failed_to_start'].includes(state)
          ? { executionBoot: null }
          : {}),
      })
      .where(eq(receipts.runId, id))
      .run();
  }
  removeTab(id: number, runId: string): void {
    this.db
      .delete(tabs)
      .where(and(eq(tabs.id, id), eq(tabs.agentRunId, runId)))
      .run();
  }
}
