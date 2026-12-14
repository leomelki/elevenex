import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { leadOperations, type LeadInput } from '@elevenex/shared';
import {
  appSettings,
  orchestrators as leads,
  orchestratorDecisions as decisions,
  orchestratorPlanEntries as entries,
  orchestratorLaunches as launches,
  sessionCompletionNotices as notices,
  sessions,
  workspaces,
} from '../database/schema/index.js';
import { TasksService } from '../tasks/tasks.service.js';
import { NavigationEventsService } from '../navigation/navigation-events.service.js';
import { OrchestratorBoard } from './board.service.js';
import { workerAssignment } from './worker-assignment.js';
import {
  boardEvents,
  boardFollowUps,
  boardSessionStates,
  boardWorkers,
  type BoardWindow,
} from './board-updates.js';
import { setLeadProgress, setRequestProgress } from './lead-progress.js';
import { OrchestratorDecisions } from './decisions.service.js';
import { OrchestratorOwnership } from './ownership.service.js';
import { OrchestratorLaunches } from './launch.service.js';
import { OrchestratorActivity } from './activity.service.js';
import { OrchestratorAgentActions } from './agent-actions.service.js';
import { OrchestratorGitJobs } from './git-jobs.service.js';
import { OrchestratorBriefHelper } from './brief-helper.service.js';
import { OrchestratorPlan } from './plan.service.js';
import { OrchestratorTaskLifecycle } from './task-lifecycle.service.js';
import { OrchestratorConversations } from './conversation.service.js';
import { LeadDispatchService } from './lead-dispatch.service.js';
import type { AgentPost, AgentRead } from './lead-publications.service.js';
import { annotateTurn, latestLeadTurn } from './chat-records.js';
import { enqueue, expectVersion, once, touch } from './orchestrator-events.js';

@Injectable()
export class OrchestratorsService {
  private readonly closing = new Set<number>();
  constructor(
    readonly board: OrchestratorBoard,
    readonly decisions: OrchestratorDecisions,
    readonly ownership: OrchestratorOwnership,
    readonly launches: OrchestratorLaunches,
    readonly activity: OrchestratorActivity,
    readonly gitJobs: OrchestratorGitJobs,
    readonly briefs: OrchestratorBriefHelper,
    readonly agents: OrchestratorAgentActions,
    readonly plan: OrchestratorPlan,
    readonly taskLifecycle: OrchestratorTaskLifecycle,
    readonly conversations: OrchestratorConversations,
    private readonly tasks: TasksService,
    private readonly navigation: NavigationEventsService,
    readonly dispatch: LeadDispatchService,
  ) {}
  private get db() {
    return this.board.db;
  }
  sendLeadMessage(input: LeadInput<'leadSendMessage'>, autoParallel = true) {
    if (this.closing.has(input.leadId)) throw new ConflictException('This lead is closing.');
    return this.dispatch.send(input, autoParallel);
  }
  readLeadMessages(sessionId: number, input: AgentRead) {
    return this.dispatch.publications.read(sessionId, input);
  }
  postLeadMessage(sessionId: number, input: AgentPost) {
    const host = this.board.forSession(sessionId);
    if (this.closing.has(host.id)) throw new ConflictException('This lead is closing.');
    return this.dispatch.publications.post(sessionId, input);
  }
  setLeadProgress(sessionId: number, messageId: number, text: string): void {
    const host = this.board.forSession(sessionId);
    if (this.closing.has(host.id))
      throw new ConflictException('This lead is closing.');
    const leadId = setLeadProgress(this.board, sessionId, messageId, text);
    if (leadId !== undefined)
      this.navigation.orchestratorPreparationChanged(leadId);
  }
  setRequestProgress(
    sessionId: number,
    messageId: number,
    text: string,
    eventId?: number,
  ): void {
    const leadId = setRequestProgress(
      this.board,
      this.closing,
      sessionId,
      messageId,
      text,
      eventId,
    );
    if (leadId !== undefined)
      this.navigation.orchestratorPreparationChanged(leadId);
  }
  isCheckout(id: number) {
    return (
      this.db
        .select({ role: workspaces.role })
        .from(workspaces)
        .where(eq(workspaces.id, id))
        .get()?.role === 'lead_checkout'
    );
  }
  callerRole(id: number | null): 'lead' | 'agent' | 'session' {
    if (!id) return 'session';
    const w = this.db
      .select({ role: workspaces.role, owner: workspaces.ownerOrchestratorId })
      .from(sessions)
      .innerJoin(workspaces, eq(workspaces.id, sessions.workspaceId))
      .where(eq(sessions.id, id))
      .get();
    return w?.role === 'lead_checkout'
      ? 'lead'
      : w?.owner
        ? 'agent'
        : 'session';
  }
  update(input: LeadInput<'leadsUpdate'>) {
    return once(
      this.db,
      `edit:${input.requestId}`,
      input,
      leadOperations.leadsUpdate.result,
      () => {
        const row = this.board.row(input.leadId);
        expectVersion(row, input.expectedVersion);
        if (row.state === 'closed' || this.closing.has(row.id))
          throw new ConflictException('This lead is closing.');
        if (input.autonomy === 'ask' && row.autonomy !== 'ask') {
          const preparing = this.db
            .select({ id: entries.id })
            .from(entries)
            .where(
              and(
                eq(entries.orchestratorId, row.id),
                eq(entries.stage, 'starting'),
              ),
            )
            .limit(1)
            .get();
          if (preparing)
            throw new ConflictException(
              'Wait for the accepted assignment to start before changing its autonomy.',
            );
          this.db
            .update(entries)
            .set({
              stage: 'planned',
              approved: false,
              queueReason: 'needs_approval',
            })
            .where(
              and(
                eq(entries.orchestratorId, row.id),
                eq(entries.stage, 'queued'),
                eq(entries.approved, true),
              ),
            )
            .run();
        }
        this.db
          .update(leads)
          .set({
            title: input.title,
            taskLimit: input.taskLimit,
            autonomy: input.autonomy,
            budgetCents:
              input.budgetUsd === undefined
                ? undefined
                : input.budgetUsd === null
                  ? null
                  : Math.round(input.budgetUsd * 100),
            version: row.version + 1,
            updatedAt: new Date().toISOString(),
          })
          .where(eq(leads.id, row.id))
          .run();
        this.navigation.orchestratorChanged(row.id);
        return this.board.summary(row.id);
      },
    );
  }
  lifecycle(
    kind: 'pause' | 'resume' | 'retry',
    input: LeadInput<'leadsPause'>,
  ) {
    return once(
      this.db,
      `lifecycle:${input.requestId}`,
      { kind, ...input },
      leadOperations.leadsPause.result,
      () => {
        const lead = this.board.row(input.leadId);
        expectVersion(lead, input.expectedVersion);
        if (
          this.closing.has(lead.id) ||
          lead.state === 'closed' ||
          lead.state === 'done'
        )
          throw new ConflictException('This lead has finished.');
        if (kind === 'resume' && lead.state !== 'paused')
          throw new ConflictException('This lead is already active.');
        this.db
          .update(leads)
          .set({
            state: kind === 'pause' ? 'paused' : 'active',
            ...(kind !== 'pause' && { turnInterrupted: false }),
            ...(kind === 'retry' ? { health: 'ok' as const, error: null } : {}),
            updatedAt: new Date().toISOString(),
            version: lead.version + 1,
          })
          .where(eq(leads.id, lead.id))
          .run();
        if (kind === 'retry') this.launches.retryLead(lead.id);
        if (kind === 'resume') this.launches.resume(lead.id);
        if (kind !== 'pause') this.dispatch.resume(lead.id);
        if (kind === 'resume')
          enqueue(this.db, lead, {
            kind: 'resumed',
            key: `resume:${lead.version}`,
            summary: 'The user resumed your goal. Reconcile from lead_board.',
          });
        this.navigation.orchestratorChanged(lead.id);
        return this.board.summary(lead.id);
      },
    );
  }
  /** A new conversation never starts while the lead is closing. */
  newConversation(input: LeadInput<'leadsNewConversation'>) {
    return this.conversations.start(input, (id) => this.closing.has(id));
  }
  previewClose(leadId: number) {
    const summary = this.board.summary(leadId);
    const openTasks = this.db
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(
        and(
          eq(workspaces.ownerOrchestratorId, leadId),
          isNull(workspaces.archivedAt),
        ),
      )
      .limit(40)
      .all();
    return {
      leadId,
      version: summary.version,
      openTasks: openTasks.length,
      running: summary.working,
      openDecisions: summary.openDecisions,
    };
  }
  /** Non-archived conversations in a task, bounded like the task's session list. */
  private liveSessionIds(taskId: number): ReadonlySet<number> {
    return new Set(
      this.db
        .select({ id: sessions.id })
        .from(sessions)
        .where(
          and(
            eq(sessions.workspaceId, taskId),
            ne(sessions.status, 'archived'),
          ),
        )
        .limit(200)
        .all()
        .map((row) => row.id),
    );
  }
  async close(input: LeadInput<'leadsClose'>) {
    const lead = this.board.row(input.leadId);
    if (lead.state === 'closed') return this.board.summary(lead.id);
    expectVersion(lead, input.expectedVersion);
    if (this.closing.has(lead.id))
      throw new ConflictException('This lead is already closing.');
    if (
      this.db
        .select({ key: launches.key })
        .from(launches)
        .where(
          and(
            eq(launches.orchestratorId, lead.id),
            inArray(launches.state, ['dispatching', 'preparing']),
          ),
        )
        .limit(1)
        .get()
    )
      throw new ConflictException(
        'Wait for accepted task preparation before closing.',
      );
    this.closing.add(lead.id);
    let paused = false;
    try {
      const tasks = this.db
        .select()
        .from(workspaces)
        .where(eq(workspaces.ownerOrchestratorId, lead.id))
        .limit(40)
        .all();
      // The lead may stop the conversations in its own checkout and, when the
      // user chose Stop, in the tasks it owns. Hook activity can lag an
      // interrupt or keep reporting background work, so these never block:
      // finishing archives and stops them. Terminals, apps and actions keep the
      // ordinary task close confirmation.
      const finishes = [
        ...(input.openTasks === 'stop'
          ? tasks
              .filter((t) => !t.archivedAt)
              .map((t) => ({ taskId: t.id, leadCheckout: false }))
          : []),
        ...(lead.checkoutWorkspaceId
          ? [{ taskId: lead.checkoutWorkspaceId, leadCheckout: true }]
          : []),
      ].map((finish) => ({
        ...finish,
        stopSessionIds: this.liveSessionIds(finish.taskId),
      }));
      // Check before changing anything, so a refusal leaves the lead as it was.
      for (const finish of finishes) {
        const running = await this.tasks.finishPreview(
          finish.taskId,
          finish.stopSessionIds,
        );
        if (
          running.terminals ||
          running.actions ||
          running.apps ||
          running.agents
        )
          throw new ConflictException({
            code: 'running_work',
            message: finish.leadCheckout
              ? "Stop the terminals, apps or actions running in the lead's checkout before closing it."
              : 'A task still has running terminals, apps or actions. Stop them, or make the tasks yours and close.',
            ...running,
          });
      }
      this.db
        .update(leads)
        .set({ state: 'paused' })
        .where(eq(leads.id, lead.id))
        .run();
      paused = true;
      touch(this.db, lead.id);
      this.navigation.orchestratorChanged(lead.id);
      for (const finish of finishes)
        await this.tasks.finish(finish.taskId, false, undefined, {
          leadCheckout: finish.leadCheckout,
          stopSessionIds: finish.stopSessionIds,
        });
      this.db.transaction((tx) => {
        for (const t of tasks) {
          if (t.archivedAt || input.openTasks === 'stop') {
            tx.update(workspaces)
              .set({
                ownerOrchestratorId: null,
                ownershipVersion: sql`${workspaces.ownershipVersion}+1`,
              })
              .where(
                and(
                  eq(workspaces.id, t.id),
                  eq(workspaces.ownerOrchestratorId, lead.id),
                ),
              )
              .run();
            tx.update(entries)
              .set({ stage: 'closed' })
              .where(
                and(
                  eq(entries.taskId, t.id),
                  eq(entries.orchestratorId, lead.id),
                  ne(entries.stage, 'merged'),
                ),
              )
              .run();
          } else
            this.ownership.move(
              {
                taskId: t.id,
                expectedOwnershipVersion: t.ownershipVersion,
                requestId: `close-${lead.id}-${t.id}-${t.ownershipVersion}`,
              },
              null,
            );
        }
        tx.update(decisions)
          .set({
            state: 'withdrawn',
            withdrawReason: 'Lead closed',
            version: sql`${decisions.version}+1`,
          })
          .where(
            and(
              eq(decisions.orchestratorId, lead.id),
              inArray(decisions.state, ['open', 'drafting']),
            ),
          )
          .run();
        tx.update(entries)
          .set({ stage: 'cancelled' })
          .where(
            and(
              eq(entries.orchestratorId, lead.id),
              inArray(entries.stage, ['planned', 'queued']),
            ),
          )
          .run();
        tx.update(notices)
          .set({ state: 'consumed', processedAt: new Date().toISOString() })
          .where(
            and(
              eq(notices.orchestratorId, lead.id),
              ne(notices.state, 'consumed'),
            ),
          )
          .run();
        this.dispatch.close(lead.id);
        tx.update(leads)
          .set({ state: 'closed', closedAt: new Date().toISOString() })
          .where(eq(leads.id, lead.id))
          .run();
        touch(tx, lead.id);
      });
      return this.board.summary(lead.id);
    } catch (error) {
      // Tasks that already finished stay finished; a retry skips them. Restore
      // the lead's state so it is not left paused and can be closed again.
      if (paused) {
        this.db
          .update(leads)
          .set({ state: lead.state })
          .where(and(eq(leads.id, lead.id), eq(leads.state, 'paused')))
          .run();
        touch(this.db, lead.id);
        if (lead.state === 'active') this.dispatch.resume(lead.id);
      }
      throw error;
    } finally {
      this.closing.delete(lead.id);
      this.navigation.orchestratorChanged(lead.id, true, true);
    }
  }
  async answer(input: LeadInput<'decisionsAnswer'>) {
    const prior = this.db
      .select()
      .from(decisions)
      .where(eq(decisions.id, input.decisionId))
      .get();
    if (!prior) throw new NotFoundException('Decision not found.');
    const source =
      prior.entryId && prior.sourceSessionId && prior.pendingActionKey
        ? this.board.binding(prior.sourceSessionId)
        : undefined;
    if (
      prior.state === 'open' &&
      prior.pendingActionKey?.startsWith('session:')
    ) {
      const p = source && (await this.agents.pending(prior.sourceSessionId!));
      if (
        !p ||
        source?.lead.id !== prior.orchestratorId ||
        source.entry.id !== prior.entryId ||
        prior.pendingActionKey !== `session:${prior.sourceSessionId}:${p.id}`
      )
        this.decisions.withdraw(
          prior.orchestratorId,
          prior.id,
          'The source session stopped waiting.',
        );
    }
    const result = this.decisions.answer(input);
    if (result.status === 'answered' && prior.state === 'open') {
      if (prior.pendingActionKey?.startsWith('budget:') &&
          this.board.row(prior.orchestratorId).state === 'active')
        this.dispatch.resume(prior.orchestratorId);
      if (
        prior.kind === 'stuck' &&
        prior.pendingActionKey?.startsWith('health:')
      ) {
        this.db
          .update(leads)
          .set({ health: 'ok', error: null })
          .where(eq(leads.id, prior.orchestratorId))
          .run();
        this.launches.retryLead(prior.orchestratorId);
      }
    }
    if (result.status === 'answered') {
      await this.agents.resolveDecision(input.decisionId);
      await this.gitJobs.answer(input.decisionId);
    }
    return result;
  }
  readBoard(
    sessionId: number,
    since?: number,
    entryKey?: string,
    window: BoardWindow = {},
  ) {
    const lead = this.board.forSession(sessionId);
    if (entryKey) {
      const turnId = latestLeadTurn(this.db, sessionId)?.id;
      const entry = this.board
        .entries(lead.id)
        .find((e) => e.entryKey === entryKey);
      if (!entry) throw new NotFoundException('Plan entry not found.');
      return {
        version: lead.version,
        entry,
        ...(entry.taskId
          ? {
              checkout:
                this.taskLifecycle
                  .checkouts([entry.taskId])
                  .get(entry.taskId) ?? 'closed',
              conversations: this.taskLifecycle
                .conversations(entry.taskId)
                .map((row) => ({
                  ...row,
                  ...workerAssignment(
                    this.db,
                    lead.id,
                    entry,
                    entry.ownershipVersion,
                    row.sessionId,
                    turnId,
                  ),
                  working: this.activity.isWorking(row.sessionId),
                  observed:
                    row.status === 'stopped'
                      ? 'stopped'
                      : this.activity.workerState(
                          row.sessionId,
                          lead.id,
                          entry.ownershipVersion,
                        ),
                })),
              ...boardFollowUps(this.db, lead.id, [entry.taskId]),
            }
          : {}),
      };
    }
    const summary = this.board.summary(lead.id);
    const items = this.board.entries(lead.id),
      taskIds = items.flatMap((e) => (e.taskId ? [e.taskId] : [])),
      checkouts = this.taskLifecycle.checkouts(taskIds),
      conversations = this.taskLifecycle.sessionCounts(taskIds);
    const states = boardSessionStates(
      this.db,
      lead.id,
      taskIds,
      (id, version) => this.activity.workerState(id, lead.id, version),
    );
    return {
      version: lead.version,
      goal: lead.goal,
      defaultWorker: lead.taskPreset,
      autonomy: lead.autonomy,
      taskLimit: lead.taskLimit,
      checkout: {
        ref: lead.checkoutRef,
        commit: lead.checkoutCommit,
        refreshedAt: lead.checkoutRefreshedAt,
      },
      // Each task is one branch and checkout; its conversations share it.
      openCheckouts: [...checkouts.values()].filter((c) => c !== 'closed')
        .length,
      entries: items.map((e) => ({
        entryKey: e.entryKey,
        title: e.title,
        stage: e.stage,
        taskId: e.taskId,
        sessionId: e.agentSessionId,
        ...(e.taskId
          ? {
              checkout: checkouts.get(e.taskId) ?? 'closed',
              conversations: conversations.get(e.taskId) ?? 0,
              sessionIdsByState: states.get(e.taskId) ?? {},
            }
          : {}),
        ownershipVersion: e.ownershipVersion,
        ...(e.pr ? { pr: e.pr } : {}),
        queueReason: e.queueReason,
        ...(e.agent ? { agent: e.agent } : {}),
        ...(e.lastReport
          ? { report: e.lastReport.split('\n')[0].slice(0, 120) }
          : {}),
      })),
      openDecisions: this.decisions
        .list({ leadId: lead.id, limit: 10 })
        .items.map((d) => ({ id: d.id, kind: d.kind, question: d.question })),
      ...boardFollowUps(this.db, lead.id, taskIds),
      ...boardWorkers(
        this.db,
        lead.id,
        (id) => this.activity.isWorking(id),
        window.afterQuestionSessionId,
      ),
      rules: this.board.rules(lead.id),
      ...boardEvents(
        this.db,
        lead.id,
        window.beforeEventId,
        window.afterEventId,
      ),
      goalState: summary.goalState,
      spend: {
        reportedUsd:
          lead.costMicros === null ? null : lead.costMicros / 1000000,
        reportedTokens: lead.billedTokens,
      },
      machineLimit:
        this.db
          .select({ limit: appSettings.leadsMaxRunningAgents })
          .from(appSettings)
          .limit(1)
          .get()?.limit ?? 12,
      budgetUsd: lead.budgetCents === null ? null : lead.budgetCents / 100,
      ...(since === lead.version ? { sameVersion: true } : {}),
    };
  }
  finishGoal(leadId: number, walkthrough: string) {
    const lead = this.board.active(leadId),
      items = this.board.entries(lead.id);
    if (
      items.some(
        (e) => !['merged', 'closed', 'released', 'cancelled'].includes(e.stage),
      ) ||
      this.board.summary(leadId).openDecisions
    )
      throw new ConflictException(
        'Resolve decisions and record each task outcome first.',
      );
    const briefId = this.db.transaction((tx) => {
      const id = this.decisions.writeBrief(
        leadId,
        { title: 'Goal walkthrough', summary: walkthrough, evidence: [] },
        lead.title,
      );
      if (lead.sessionId)
        annotateTurn(this.db, lead.sessionId, {
          milestone: walkthrough,
          goal: {
            state: 'done',
            tasks: items.length,
            merged: items.filter((e) => e.stage === 'merged').length,
            decisions: tx
              .select({ n: sql<number>`count(*)` })
              .from(decisions)
              .where(
                and(
                  eq(decisions.orchestratorId, leadId),
                  eq(decisions.state, 'answered'),
                ),
              )
              .get()!.n,
            durationSec: Math.max(
              0,
              Math.floor((Date.now() - Date.parse(lead.createdAt)) / 1000),
            ),
          },
        });
      if (!lead.goalCompletedAt)
        tx.update(leads)
          .set({ goalCompletedAt: new Date().toISOString() })
          .where(eq(leads.id, leadId))
          .run();
      touch(tx, leadId);
      return id;
    });
    this.navigation.orchestratorChanged(leadId);
    // The tool reports the goal outcome. The lead lifecycle stays active for follow-ups.
    return { state: 'done', briefId };
  }
}
