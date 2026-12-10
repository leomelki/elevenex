import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { and, asc, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { leadOperations, type LeadInput } from '@elevenex/shared';
import {
  orchestratorActivity,
  orchestratorMessages,
  orchestratorPlanEntries as entries,
  orchestratorDecisions as decisions,
  orchestratorLaunches as launches,
  sessionCompletionNotices as notices,
  sessions,
  repos,
  workspaces,
} from '../database/schema/index.js';
import { NavigationEventsService } from '../navigation/navigation-events.service.js';
import { OrchestratorBoard } from './board.service.js';
import { enqueue, once, touch } from './orchestrator-events.js';

@Injectable()
export class OrchestratorOwnership {
  constructor(
    private readonly board: OrchestratorBoard,
    private readonly navigation: NavigationEventsService,
  ) {}
  task(id: number, version: number, owner?: number) {
    const t = this.board.db
      .select()
      .from(workspaces)
      .where(
        and(
          eq(workspaces.id, id),
          eq(workspaces.role, 'task'),
          eq(workspaces.isDefault, false),
        ),
      )
      .get();
    if (!t) throw new NotFoundException('Task not found.');
    if (
      t.ownershipVersion !== version ||
      (owner !== undefined && t.ownerOrchestratorId !== owner)
    )
      throw new ConflictException('Task ownership changed. Refresh the board.');
    return t;
  }
  move(input: LeadInput<'leadsReleaseTask'>, to: number | null) {
    const db = this.board.db;
    const receipt = once(
      db,
      `ownership:${input.requestId}`,
      { ...input, to },
      leadOperations.leadsReleaseTask.result,
      () => {
        const t = this.task(input.taskId, input.expectedOwnershipVersion);
        if (
          t.ownerOrchestratorId === to ||
          (to !== null && t.ownerOrchestratorId !== null)
        )
          throw new ConflictException('Refresh the current task owner.');
        if (t.archivedAt || (t.taskState !== 'ready' && to !== null))
          throw new ConflictException('Choose a ready, open task.');
        let withdrawnDecisions = 0,
          droppedQueuedMessages = 0;
        if (to !== null) {
          const lead = this.board.active(to);
          const repo = db
            .select({ projectId: repos.projectId })
            .from(repos)
            .where(eq(repos.id, t.repoId))
            .get();
          if (repo?.projectId !== lead.projectId)
            throw new BadRequestException('Choose a lead in this project.');
          const rows = this.board.entries(to);
          const prior = rows.find(
            (r) => r.taskId === t.id && r.stage === 'released',
          );
          if (!prior && rows.length >= 40)
            throw new ConflictException('The lead plan is full.');
          const session = db
            .select()
            .from(sessions)
            .where(
              and(
                eq(sessions.workspaceId, t.id),
                eq(sessions.surface, 'session'),
                ne(sessions.status, 'archived'),
                isNull(sessions.parentSessionId),
              ),
            )
            .orderBy(asc(sessions.id))
            .limit(1)
            .get();
          const value = {
            agentSessionId: session?.id ?? null,
            stage:
              session?.status === 'running'
                ? ('working' as const)
                : ('reported' as const),
            queueReason: null,
          };
          if (prior)
            db.update(entries).set(value).where(eq(entries.id, prior.id)).run();
          else
            db.insert(entries)
              .values({
                ...value,
                orchestratorId: to,
                entryKey: `adopted-${t.id}`,
                position: (rows.at(-1)?.position ?? -1) + 1,
                title: t.name,
                brief: 'Task given to this lead.',
                doneWhen: 'Agreed with the task owner.',
                reportSpec: 'Report progress and blockers.',
                scope: [],
                after: [],
                base: 'default',
                taskId: t.id,
                origin: 'adopted',
              })
              .run();
          enqueue(db, lead, {
            kind: 'task_adopted',
            key: `adopt:${t.id}:${t.ownershipVersion + 1}`,
            summary: `You now own task #${t.id}, ${t.name}. Read lead_board before directing it.`,
          });
          touch(db, to);
          if (session)
            this.navigation.emit('orchestrator-agent-adopted', {
              sessionId: session.id,
            });
        } else if (t.ownerOrchestratorId !== null) {
          const lead = this.board.row(t.ownerOrchestratorId);
          droppedQueuedMessages = db
            .update(orchestratorMessages)
            .set({ state: 'dropped' })
            .where(
              and(
                eq(orchestratorMessages.taskId, t.id),
                eq(orchestratorMessages.state, 'pending'),
              ),
            )
            .run().changes;
          const matching = db
            .select({ id: entries.id })
            .from(entries)
            .where(
              and(
                eq(entries.orchestratorId, lead.id),
                eq(entries.taskId, t.id),
              ),
            )
            .limit(40)
            .all()
            .map((row) => row.id);
          if (matching.length) {
            db.delete(orchestratorActivity)
              .where(inArray(orchestratorActivity.entryId, matching))
              .run();
            withdrawnDecisions = db
              .update(decisions)
              .set({
                state: 'withdrawn',
                withdrawReason: 'Task changed owner',
                version: sql`${decisions.version}+1`,
              })
              .where(
                and(
                  inArray(decisions.entryId, matching),
                  inArray(decisions.state, ['open', 'drafting']),
                ),
              )
              .run().changes;
            db.update(notices)
              .set({ state: 'consumed', processedAt: new Date().toISOString() })
              .where(
                and(
                  eq(notices.orchestratorId, lead.id),
                  inArray(notices.entryId, matching),
                  inArray(notices.state, ['waiting', 'ready']),
                ),
              )
              .run();
            db.update(launches)
              .set({ state: 'cancelled' })
              .where(
                and(
                  inArray(launches.entryId, matching),
                  eq(launches.state, 'preparing'),
                ),
              )
              .run();
            db.update(entries)
              .set({ stage: 'released', queueReason: null })
              .where(inArray(entries.id, matching))
              .run();
          }
          enqueue(db, lead, {
            kind: 'task_released',
            key: `release:${t.id}:${t.ownershipVersion + 1}`,
            summary: `Task #${t.id}, ${t.name}, now belongs to the user. Future reports and questions go to them.`,
          });
          touch(db, lead.id);
        }
        db.update(workspaces)
          .set({
            ownerOrchestratorId: to,
            ownershipVersion: t.ownershipVersion + 1,
          })
          .where(
            and(
              eq(workspaces.id, t.id),
              eq(workspaces.ownershipVersion, t.ownershipVersion),
            ),
          )
          .run();
        return {
          taskId: t.id,
          ownerOrchestratorId: to,
          ownershipVersion: t.ownershipVersion + 1,
          withdrawnDecisions,
          droppedQueuedMessages,
        };
      },
    );
    this.navigation.orchestratorChanged();
    return receipt;
  }
}
