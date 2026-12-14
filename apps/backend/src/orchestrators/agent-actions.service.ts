import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { and, asc, eq, inArray, like, ne } from 'drizzle-orm';
import type { LeadInput } from '@elevenex/shared';
import { AgentRuntimeRegistryService } from '../agent-runtime/agent-runtime-registry.service.js';
import {
  orchestratorPlanEntries as entries,
  orchestratorMessages as messages,
  orchestratorDecisions as decisions,
  orchestratorReceipts as receipts,
  sessions,
} from '../database/schema/index.js';
import { sessionAgentPrompt } from '../sessions/session-agent-message.js';
import {
  chatState,
  record,
} from '../desktop-workspace/desktop-chat-projection.js';
import { SessionsService } from '../sessions/sessions.service.js';
import { OrchestratorBoard } from './board.service.js';
import { OrchestratorOwnership } from './ownership.service.js';
import { fingerprint } from './orchestrator-events.js';
import { latestLeadTurn } from './chat-records.js';
import {
  linkedWorkerWake,
  turnAssignmentId,
  workerAssignment,
} from './worker-assignment.js';

@Injectable()
export class OrchestratorAgentActions {
  constructor(
    private readonly board: OrchestratorBoard,
    private readonly ownership: OrchestratorOwnership,
    private readonly sessions: SessionsService,
    private readonly runtime: AgentRuntimeRegistryService,
  ) {}
  private entry(taskId: number, leadId: number) {
    const row = this.board.db
      .select()
      .from(entries)
      .where(
        and(
          eq(entries.taskId, taskId),
          eq(entries.orchestratorId, leadId),
          ne(entries.stage, 'released'),
        ),
      )
      .get();
    if (!row?.agentSessionId)
      throw new NotFoundException('The task has no assigned conversation.');
    return row;
  }
  /** The assignment conversation by default, or another live conversation in the task. */
  private target(taskId: number, entry: { agentSessionId: number | null }, sessionId?: number) {
    if (sessionId === undefined || sessionId === entry.agentSessionId) return entry.agentSessionId!;
    const row = this.board.db
      .select({ workspaceId: sessions.workspaceId, status: sessions.status, surface: sessions.surface })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .get();
    if (!row || row.workspaceId !== taskId || row.surface !== 'session' || row.status === 'archived')
      throw new ConflictException('Choose a live conversation in this task from lead_board.');
    return sessionId;
  }
  async message(
    input: LeadInput<'leadsMessageAgent'>,
    leadId?: number,
    sessionId?: number,
    replacePendingId?: number,
    continuity?: { assignmentId: string; reason: string },
  ) {
    const task = this.ownership.task(
      input.taskId,
      input.expectedOwnershipVersion,
      leadId,
    );
    if (!task.ownerOrchestratorId)
      throw new ConflictException('This task has changed owner.');
    const lead = this.board.active(task.ownerOrchestratorId);
    const entry = this.entry(task.id, lead.id);
    const targetId = this.target(task.id, entry, sessionId);
    const key = `message:${lead.id}:${input.requestId}`;
    const target = sessionId === undefined ? input : { ...input, sessionId };
    const hash = fingerprint({
      ...target,
      ...(replacePendingId && { replacePendingId }),
      ...(continuity && { continuity }),
    });
    // Older receipts and desktop-originated messages lack proof of a Lead
    // author. Keep their retries valid, but never let MCP replace them.
    const signature = leadId === undefined ? hash : 'lead:' + hash;
    const db = this.board.db;
    const receipt = db.transaction(
      (tx) => {
        const prior = tx
          .select()
          .from(messages)
          .where(eq(messages.key, key))
          .get();
        if (prior) {
          if (
            (prior.fingerprint !== signature &&
              prior.fingerprint !== hash &&
              !prior.fingerprint.startsWith(signature + ':')) ||
            prior.sessionId !== targetId
          )
            throw new ConflictException('Request ID already used.');
          return { id: prior.id, repeated: true };
        }
        const owned = and(
          eq(messages.orchestratorId, lead.id),
          eq(messages.taskId, task.id),
          eq(messages.sessionId, targetId),
          eq(messages.ownershipVersion, task.ownershipVersion),
        );
        let scope = '';
        if (leadId !== undefined) {
          const current = workerAssignment(
            db,
            lead.id,
            entry,
            task.ownershipVersion,
            targetId,
          );
          const linked =
            lead.sessionId &&
            (continuity
              ? continuity.assignmentId ===
                  turnAssignmentId(
                    current.assignmentId,
                    latestLeadTurn(db, lead.sessionId)?.id,
                  ) && continuity.reason.trim().length >= 20
              : linkedWorkerWake(
                  db,
                  lead.sessionId,
                  lead.id,
                  entry.id,
                  task.ownershipVersion,
                  targetId,
                ));
          if (!linked)
            throw new ConflictException(
              'Inspect lead_board(entryKey) for this session. For the same assignment provide continuity with its assignmentId and a specific reason. Use start_session for independent work within scope or set_plan for a different objective.',
            );
          scope = ':' + current.assignmentId;
          const duplicate = tx
            .select({ id: messages.id, state: messages.state })
            .from(messages)
            .where(
              and(
                owned,
                inArray(messages.state, [
                  'pending',
                  'dispatching',
                  'unconfirmed',
                ]),
                eq(messages.text, input.text),
              ),
            )
            .get();
          if (duplicate)
            throw new ConflictException(
              `Identical message #${duplicate.id} is ${duplicate.state} for session #${targetId}. No new message added.`,
            );
        }
        if (replacePendingId !== undefined) {
          // Keep the old receipt so even a late retry cannot restore it.
          // Dispatch competes for the same pending row before provider I/O.
          const withdrawn = tx
            .update(messages)
            .set({ state: 'dropped' })
            .where(
              and(
                owned,
                eq(messages.id, replacePendingId),
                like(messages.fingerprint, 'lead:%'),
                eq(messages.state, 'pending'),
              ),
            )
            .run();
          if (!withdrawn.changes)
            throw new ConflictException(
              'Only an unsent pending message for this session can be replaced. No message added.',
            );
        }
        if (
          tx
            .select({ key: messages.key })
            .from(messages)
            .where(
              and(eq(messages.taskId, task.id), eq(messages.state, 'pending')),
            )
            .limit(20)
            .all().length === 20
        )
          throw new ConflictException(
            'The agent already has 20 waiting messages.',
          );
        const inserted = tx
          .insert(messages)
          .values({
            key,
            fingerprint: signature + scope,
            orchestratorId: lead.id,
            taskId: task.id,
            sessionId: targetId,
            ownershipVersion: task.ownershipVersion,
            text: input.text,
          })
          .returning({ id: messages.id })
          .get();
        return { id: inserted.id, repeated: false };
      },
      { behavior: 'immediate' },
    );
    if (!receipt.repeated) await this.deliver(targetId);
    if (leadId === undefined) return { accepted: true };
    const current = db
      .select({ state: messages.state })
      .from(messages)
      .where(eq(messages.id, receipt.id))
      .get();
    return {
      accepted: true,
      sessionId: targetId,
      messageId: receipt.id,
      delivery: current?.state ?? 'unconfirmed',
      repeated: receipt.repeated,
    };
  }
  private readonly delivery = new Map<number, Promise<void>>();
  deliver(sessionId: number): Promise<void> {
    const existing = this.delivery.get(sessionId);
    if (existing) return existing;
    const operation = this.sendNext(sessionId).finally(() =>
      this.delivery.delete(sessionId),
    );
    this.delivery.set(sessionId, operation);
    return operation;
  }
  private async sendNext(sessionId: number): Promise<void> {
    const db = this.board.db;
    const row = db
      .select()
      .from(messages)
      .where(
        and(eq(messages.sessionId, sessionId), eq(messages.state, 'pending')),
      )
      .orderBy(asc(messages.id))
      .limit(1)
      .get();
    if (!row) return;
    const session = await this.sessions.findOne(sessionId);
    const provider = this.runtime.getProvider(session.activeAgentProvider);
    const state = await provider.getRuntimeState(sessionId, {
      initialize: false,
    });
    if (
      state.runPhase === 'running' ||
      state.runPhase === 'waiting' ||
      state.backgroundWork?.length ||
      state.pendingPrompts?.length ||
      state.dispatchingPrompts?.length
    )
      return;
    const lead = this.board.row(row.orchestratorId);
    if (lead.state !== 'active' || !lead.sessionId) return;
    if (session.status === 'archived') return;
    const checkScope = () => {
      const expected = row.fingerprint.split(':')[2];
      if (!expected) return;
      const entry = this.entry(row.taskId, lead.id);
      if (
        workerAssignment(db, lead.id, entry, row.ownershipVersion, sessionId)
          .assignmentId !== expected
      )
        throw new ConflictException(
          'Worker assignment changed. Replace the pending instruction after reviewing its scope.',
        );
    };
    checkScope();
    // A reopened task restores its conversations stopped; start one before sending.
    if (session.status !== 'active' && session.status !== 'running')
      await this.sessions.start(sessionId);
    // Keep ownership of pending messages until the native dispatch fence.
    let busy = false;
    let withdrawn = false;
    try {
      await provider.submitPrompt(
        sessionId,
        sessionAgentPrompt(
          row.text,
          { sessionId: lead.sessionId, title: lead.title },
          'message',
        ),
        undefined,
        undefined,
        {
          waitForCompletion: false,
          agentMessage: true,
          beforeDispatch: (disposition) => {
            if (disposition === 'queued' || disposition === 'steered') {
              busy = true;
              throw new ConflictException(
                'Leave the message in its owned queue until the agent settles.',
              );
            }
            this.board.active(row.orchestratorId);
            this.ownership.task(
              row.taskId,
              row.ownershipVersion,
              row.orchestratorId,
            );
            checkScope();
            if (
              !db
                .update(messages)
                .set({ state: 'dispatching' })
                .where(
                  and(eq(messages.id, row.id), eq(messages.state, 'pending')),
                )
                .run().changes
            ) {
              withdrawn = true;
              throw new ConflictException('This message was withdrawn.');
            }
          },
          onAccepted: () => {
            db.update(messages)
              .set({ state: 'sent' })
              .where(eq(messages.id, row.id))
              .run();
          },
        },
      );
    } catch (error) {
      if (busy) return;
      // Replacement may have joined this in-flight operation during startup.
      // Only a failed pre-dispatch claim can advance without a completion.
      if (withdrawn) return this.sendNext(sessionId);
      db.update(messages)
        .set({ state: 'unconfirmed' })
        .where(and(eq(messages.id, row.id), eq(messages.state, 'dispatching')))
        .run();
      throw error;
    }
  }
  async stop(
    input: LeadInput<'leadsStopAgent'>,
    owner?: number,
    sessionId?: number,
  ) {
    const task = this.ownership.task(
      input.taskId,
      input.expectedOwnershipVersion,
      owner,
    );
    if (!task.ownerOrchestratorId)
      throw new ConflictException('This task has changed owner.');
    const lead = this.board.active(task.ownerOrchestratorId),
      entry = this.entry(task.id, lead.id);
    const session = await this.sessions.findOne(
      this.target(task.id, entry, sessionId),
    );
    this.ownership.task(task.id, input.expectedOwnershipVersion, lead.id);
    const key = `stop:${lead.id}:${input.requestId}`,
      hash = fingerprint(sessionId === undefined ? input : { ...input, sessionId });
    const prior = this.board.db
      .insert(receipts)
      .values({ key, fingerprint: hash, result: 'dispatching' })
      .onConflictDoNothing()
      .run();
    if (!prior.changes) {
      const saved = this.board.db
        .select()
        .from(receipts)
        .where(eq(receipts.key, key))
        .get();
      if (saved?.fingerprint !== hash || saved.result !== 'stopped')
        throw new ConflictException(
          'Stop outcome is unknown or the request changed. Inspect the agent.',
        );
      return { accepted: true };
    }
    await this.runtime
      .getProvider(session.activeAgentProvider)
      .interrupt(session.id);
    // An interrupted turn records no completion. Like the desktop Stop action,
    // report the interruption so the entry and activity counts stop showing it
    // as working.
    this.sessions.emit('session-turn-interrupted', { sessionId: session.id });
    this.board.db
      .update(receipts)
      .set({ result: 'stopped' })
      .where(eq(receipts.key, key))
      .run();
    return { accepted: true };
  }
  async pending(sessionId: number) {
    const session = await this.sessions.findOne(sessionId),
      provider = this.runtime.getProvider(session.activeAgentProvider);
    const raw = record(
      await provider.getRuntimeState(sessionId, { initialize: false }),
    );
    const view = chatState(raw, session.activeAgentProvider);
    if (view.permission)
      return {
        kind: 'permission' as const,
        id: view.permission.id,
        title: view.permission.title,
        options: [{ label: 'Approve' }, { label: 'Decline' }],
        session,
        provider,
      };
    if (view.question) {
      const first = view.question.questions[0];
      return {
        kind: 'question' as const,
        id: view.question.id,
        title:
          first?.question ||
          view.question.message ||
          'Answer the agent’s question',
        options: first?.options.slice(0, 5) ?? [],
        question: view.question,
        session,
        provider,
        nativePermission:
          record(raw.pendingPermissionRequest).requestId === view.question.id,
      };
    }
    return null;
  }
  private readonly resolving = new Map<number, Promise<void>>();
  resolveDecision(id: number): Promise<void> {
    const prior = this.resolving.get(id);
    if (prior) return prior;
    const resolving = this.applyDecision(id).finally(() =>
      this.resolving.delete(id),
    );
    this.resolving.set(id, resolving);
    return resolving;
  }
  private async applyDecision(id: number) {
    const db = this.board.db,
      d = db.select().from(decisions).where(eq(decisions.id, id)).get();
    if (
      !d?.sourceSessionId ||
      d.sourceDelivery !== 'pending' ||
      !d.answer ||
      !d.entryId ||
      d.sourceOwnerVersion === null ||
      !d.pendingActionKey
    )
      return;
    const entry = db
      .select()
      .from(entries)
      .where(eq(entries.id, d.entryId))
      .get();
    const p = await this.pending(d.sourceSessionId);
    let state: 'resolved' | 'stale' = 'stale';
    if (
      entry?.taskId &&
      entry.stage !== 'released' &&
      p &&
      d.pendingActionKey === `session:${d.sourceSessionId}:${p.id}`
    ) {
      this.ownership.task(entry.taskId, d.sourceOwnerVersion, d.orchestratorId);
      await this.answerAgent(
        d.orchestratorId,
        entry.taskId,
        d.sourceOwnerVersion,
        d.sourceSessionId,
        p.id,
        d.answer.choice,
        'user',
      );
      state = 'resolved';
    }
    db.update(decisions)
      .set({ sourceDelivery: state })
      .where(and(eq(decisions.id, id), eq(decisions.sourceDelivery, 'pending')))
      .run();
  }
  async answerAgent(
    leadId: number,
    taskId: number,
    ownershipVersion: number,
    sessionId: number,
    actionId: string,
    choice: string,
    authority: 'lead' | 'user',
  ) {
    this.ownership.task(taskId, ownershipVersion, leadId);
    const pending = await this.pending(sessionId);
    if (
      !pending ||
      pending.id !== actionId ||
      pending.session.workspaceId !== taskId
    )
      throw new ConflictException(
        'The source session is no longer waiting on this action.',
      );
    this.ownership.task(taskId, ownershipVersion, leadId);
    const p = pending.session.activeAgentProvider;
    if (pending.kind === 'permission') {
      // A native request means the agent reached its permission boundary. Only
      // the authenticated desktop can approve that exact live request.
      if (authority !== 'user')
        throw new ConflictException(
          'Escalate this exact permission to the user.',
        );
      if (choice === 'approve')
        await this.runtime
          .getProviderFeature(p, 'approvePermission')
          .approvePermission(sessionId, actionId, false);
      else if (choice === 'decline')
        await this.runtime
          .getProviderFeature(p, 'denyPermission')
          .denyPermission(sessionId, actionId);
      else throw new ConflictException('Choose Approve or Decline.');
    } else {
      if (
        pending.question.decision ||
        pending.question.questions.length !== 1 ||
        pending.question.questions[0].multiple
      )
        throw new ConflictException(
          'Open the source session to answer this form.',
        );
      const field = pending.question.questions[0];
      if (pending.nativePermission)
        await this.runtime
          .getProviderFeature(p, 'approvePermission')
          .approvePermission(sessionId, actionId, false, {
            answers: { [field.id]: choice },
          });
      else
        await this.runtime
          .getProviderFeature(p, 'answerUserInput')
          .answerUserInput(
            sessionId,
            actionId,
            'accept',
            { [field.id]: choice },
            { requirePending: true },
          );
    }
    return { accepted: true };
  }
}
