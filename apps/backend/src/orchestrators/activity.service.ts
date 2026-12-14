import {
  ConflictException,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  ne,
  sql,
} from 'drizzle-orm';
import { AgentRuntimeRegistryService } from '../agent-runtime/agent-runtime-registry.service.js';
import { splitSessionAgentPrompt } from '../sessions/session-agent-message.js';
import { turnReport } from './report-builder.js';
import { TaskGitService } from '../tasks/task-git.service.js';
import type {
  AgentRunLifecycle,
  AgentRuntimeEvent,
} from '../agent-runtime/agent-runtime.types.js';
import { isSessionSettled } from '../mcp/tools/session-runtime-state.util.js';
import { record } from '../desktop-workspace/desktop-chat-projection.js';
import {
  orchestratorActivity as activity,
  orchestratorDecisions as decisions,
  orchestratorPlanEntries as entries,
  orchestrators as leads,
  orchestratorMessages as messages,
  sessionCompletionNotices as notices,
  turnChanges,
  sessions as rows,
  workspaces,
} from '../database/schema/index.js';
import { SessionsService } from '../sessions/sessions.service.js';
import { NavigationEventsService } from '../navigation/navigation-events.service.js';
import { OrchestratorBoard } from './board.service.js';
import { OrchestratorAgentActions } from './agent-actions.service.js';
import { OrchestratorDecisions } from './decisions.service.js';
import { enqueue, once, touch } from './orchestrator-events.js';
import { OrchestratorHealth } from './health.service.js';
import { recordReportedUsage } from './usage.js';
import { bindOrchestratorTurn } from './chat-records.js';
import { LeadDispatchService } from './lead-dispatch.service.js';
import { DEFERRED_LEAD_WAKE } from './host-availability.js';

function observedState(
  state: AgentRunLifecycle,
  waiting: boolean,
  finished: boolean,
) {
  if (state.runPhase === 'error') return 'failed';
  if (waiting || state.runPhase === 'waiting') return 'waiting';
  if (state.runPhase === 'running' || state.backgroundWork?.length)
    return 'working';
  if (state.pendingPrompts?.length || state.dispatchingPrompts?.length)
    return state.queuePaused ? 'paused' : 'queued';
  if (!isSessionSettled(state)) return 'unknown';
  return finished ? 'finished' : 'idle';
}

function firstText(...values: unknown[]): string | undefined {
  return values.find(
    (value): value is string => typeof value === 'string' && value.length > 0,
  );
}

const terminalEvents = new Set([
  'complete',
  'run_state',
  'background_work',
  'permission_request',
  'permission_resolved',
  'user_input_request',
  'user_input_resolved',
]);
interface Watch {
  fired?: boolean;
  timer: ReturnType<typeof setTimeout>;
  last: number;
  command?: { command: string; startedAt: string };
}
/** The assignment conversation owns the entry stage. Other conversations a
 * lead opens in the same task report to it without completing the entry or
 * releasing its dependents. */
function drivesStage(b: NonNullable<ReturnType<OrchestratorBoard['binding']>>) {
  return !b.entry.agentSessionId || b.entry.agentSessionId === b.session.id;
}
@Injectable()
export class OrchestratorActivity
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly log = new Logger(OrchestratorActivity.name);
  private readonly cleanups: (() => void)[] = [];
  private enabled = false;
  private readonly commands = new Map<
    number,
    Map<string, { command: string; startedAt: string }>
  >();
  private readonly watches = new Map<number, Watch>();
  // Session lifecycle ("active") is not turn activity. Retain the last
  // observed worker facts without fetching provider state on board reads.
  private readonly observed = new Map<
    number,
    {
      leadId: number;
      version: number;
      state: ReturnType<typeof observedState>;
    }
  >();
  private readonly pending = new Set<number>();
  private readonly rerun = new Set<number>();
  private readonly busy = new Set<number>();
  private reconcileTimer?: ReturnType<typeof setTimeout>;
  private wakeTimer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private get db() {
    return this.board.db;
  }
  constructor(
    private readonly board: OrchestratorBoard,
    private readonly registry: AgentRuntimeRegistryService,
    private readonly sessions: SessionsService,
    private readonly actions: OrchestratorAgentActions,
    private readonly decisions: OrchestratorDecisions,
    private readonly navigation: NavigationEventsService,
    private readonly git: TaskGitService,
    private readonly health: OrchestratorHealth,
    private readonly dispatch?: LeadDispatchService,
  ) {}
  onApplicationBootstrap() {
    this.enabled = !!this.db
      .select({ id: leads.id })
      .from(leads)
      .where(ne(leads.state, 'closed'))
      .limit(1)
      .get();
    for (const info of this.registry.listProviders()) {
      const provider = this.registry.getProvider(info.id);
      const listener = (e: AgentRuntimeEvent) => {
        if (!this.enabled) return;
        if (e.type === 'tool_use' || e.type === 'tool_result') this.command(e);
        if (e.type === 'message_start') this.userMessage(e);
        if (e.type === 'turn_usage') {
          recordReportedUsage(e, this.board, this.decisions, this.navigation);
          return;
        }
        if (terminalEvents.has(e.type)) this.schedule(e.payload.sessionId);
        else if (
          this.watches.has(e.payload.sessionId) &&
          [
            'message_delta',
            'message_start',
            'tool_use',
            'tool_result',
            'text_delta',
          ].includes(e.type)
        ) {
          const w = this.watches.get(e.payload.sessionId)!;
          w.last = Date.now();
          if (w.fired && !w.command) {
            this.clearWatch(e.payload.sessionId);
            this.db
              .update(activity)
              .set({ quietSinceMs: null })
              .where(eq(activity.sessionId, e.payload.sessionId))
              .run();
            this.navigation.orchestratorChanged();
            this.schedule(e.payload.sessionId);
          }
        }
      };
      provider.on('event', listener);
      this.cleanups.push(() => provider.off('event', listener));
    }
    const change = (e: { sessionId: number }) => this.schedule(e.sessionId);
    this.navigation.on('orchestrator-agent-adopted', change);
    this.cleanups.push(() =>
      this.navigation.off('orchestrator-agent-adopted', change),
    );
    for (const event of [
      'session-completion-changed',
      'orchestrator-wake-delivery',
      'session-status-changed',
      'session-turn-interrupted',
    ]) {
      const listener =
        event === 'session-turn-interrupted'
          ? (e: { sessionId: number }) => {
              this.interrupted(e.sessionId);
            }
          : change;
      this.sessions.on(event, listener);
      this.cleanups.push(() => this.sessions.off(event, listener));
    }
    const answered = ({
      sessionId,
      actionId,
    }: {
      sessionId: number;
      actionId: string;
    }) => {
      if (!this.enabled) return;
      const source = this.board.binding(sessionId);
      if (!source) return;
      enqueue(this.db, source.lead, {
        kind: 'user_answered',
        key: `user-answer:${sessionId}:${actionId}`,
        sessionId,
        entryId: source.entry.id,
        ownershipVersion: source.version,
        summary: `The user answered the pending request in ${source.entry.title}.`,
      });
      this.navigation.orchestratorChanged(source.lead.id, true);
    };
    this.sessions.on('orchestrator-user-answered', answered);
    this.cleanups.push(() =>
      this.sessions.off('orchestrator-user-answered', answered),
    );
    this.navigation.on('orchestrator-changed', this.scheduleWake);
    this.cleanups.push(() =>
      this.navigation.off('orchestrator-changed', this.scheduleWake),
    );
    this.db
      .update(messages)
      .set({ state: 'unconfirmed' })
      .where(eq(messages.state, 'dispatching'))
      .run();
    void this.recover().catch((e) => this.log.error(e));
    this.scheduleWake();
  }
  onModuleDestroy() {
    this.stopped = true;
    this.cleanups.splice(0).forEach((stop) => stop());
    clearTimeout(this.reconcileTimer);
    clearTimeout(this.wakeTimer);
    for (const w of this.watches.values()) clearTimeout(w.timer);
    this.watches.clear();
    this.observed.clear();
    this.pending.clear();
  }
  private async recover() {
    let decisionCursor = 0;
    while (!this.stopped) {
      const page = this.db
        .select({ id: decisions.id })
        .from(decisions)
        .where(
          and(
            eq(decisions.sourceDelivery, 'pending'),
            gt(decisions.id, decisionCursor),
          ),
        )
        .orderBy(asc(decisions.id))
        .limit(32)
        .all();
      if (!page.length) break;
      decisionCursor = page[page.length - 1].id;
      await Promise.all(
        page.map((d) =>
          this.actions.resolveDecision(d.id).catch((e) => this.log.warn(e)),
        ),
      );
    }
    let after = 0;
    while (!this.stopped) {
      const ids = this.db
        .select({ id: rows.id })
        .from(rows)
        .innerJoin(workspaces, eq(rows.workspaceId, workspaces.id))
        .where(
          and(
            gt(rows.id, after),
            isNotNull(workspaces.ownerOrchestratorId),
            ne(rows.status, 'archived'),
          ),
        )
        .orderBy(asc(rows.id))
        .limit(64)
        .all();
      if (this.stopped || !ids.length) return;
      ids.forEach((row) => this.schedule(row.id));
      after = ids[ids.length - 1].id;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  private schedule(id: number) {
    if (this.stopped || !this.enabled) return;
    if (this.busy.has(id)) {
      this.rerun.add(id);
      return;
    }
    this.pending.add(id);
    if (this.reconcileTimer) return;
    this.reconcileTimer = setTimeout(() => {
      this.reconcileTimer = undefined;
      const batch = [...this.pending].slice(0, 32);
      for (const id of batch) {
        this.pending.delete(id);
        this.busy.add(id);
        void this.reconcile(id)
          .catch((e) => this.log.warn(e))
          .finally(() => {
            this.busy.delete(id);
            if (this.rerun.delete(id)) this.schedule(id);
          });
      }
      const next = this.pending.values().next();
      if (!next.done) this.schedule(next.value);
    }, 100);
    this.reconcileTimer.unref();
  }
  private ensureActivity(
    b: NonNullable<ReturnType<OrchestratorBoard['binding']>>,
  ) {
    const saved = this.db
      .select()
      .from(activity)
      .where(eq(activity.sessionId, b.session.id))
      .get();
    if (
      saved &&
      saved.orchestratorId === b.lead.id &&
      saved.ownershipVersion === b.version
    )
      return saved;
    const value = {
      sessionId: b.session.id,
      orchestratorId: b.lead.id,
      entryId: b.entry.id,
      ownershipVersion: b.version,
      pendingKey: null,
      pendingSince: null,
      turnReport: null,
      quietSinceMs: null,
      longCommand: null,
      lastReportAt: null,
    };
    this.db
      .insert(activity)
      .values(value)
      .onConflictDoUpdate({ target: activity.sessionId, set: value })
      .run();
    return value;
  }
  isWorking(sessionId: number): boolean {
    return this.watches.has(sessionId);
  }
  workerState(sessionId: number, leadId: number, version: number) {
    const snapshot = this.observed.get(sessionId);
    if (snapshot?.leadId !== leadId || snapshot.version !== version)
      return 'unknown';
    return snapshot.state;
  }
  messageFromAgent(sessionId: number, text: string, requestId: string) {
    const source = this.board.binding(sessionId);
    if (!source || !source.lead.sessionId)
      throw new ConflictException(
        'This conversation no longer reports to a lead.',
      );
    const { lead, entry, version } = source;
    return once(
      this.db,
      `agent-message:${sessionId}:${requestId}`,
      { text, owner: lead.id, version },
      (value) => value,
      () => {
        enqueue(this.db, lead, {
          kind: 'agent_message',
          key: `agent:${sessionId}:${requestId}`,
          entryId: entry.id,
          sessionId,
          ownershipVersion: version,
          summary: text,
        });
        this.navigation.orchestratorChanged(lead.id);
        return { accepted: true, sessionId: lead.sessionId };
      },
    );
  }
  enrich(sessionId: number, report: string) {
    const b = this.board.binding(sessionId);
    if (!b) throw new ConflictException('This session has no lead.');
    this.ensureActivity(b);
    this.db
      .update(activity)
      .set({ turnReport: report.slice(0, 1500) })
      .where(eq(activity.sessionId, sessionId))
      .run();
    return { accepted: true };
  }
  private async reconcile(id: number) {
    const b = this.board.binding(id);
    if (!b) {
      this.observed.delete(id);
      this.clearWatch(id);
      const lead = this.db
        .select()
        .from(leads)
        .where(and(eq(leads.sessionId, id), ne(leads.state, 'closed')))
        .get();
      if (lead) await this.reconcileHost(lead);
      return;
    }
    const saved = this.ensureActivity(b);
    const runtime = this.registry.getProvider(
      b.session.activeAgentProvider ?? 'claude',
    );
    const state = await runtime.getRuntimeState(id, { initialize: false });
    if (this.stopped || this.rerun.has(id) || this.board.binding(id)?.version !== b.version) return;
    const raw = record(state);
    const ended = state.runPhase === 'error' || b.session.status === 'archived' || b.session.status === 'stopped';
    const native = record(raw.pendingPermissionRequest),
      input = record(raw.pendingUserInputRequest);
    const actionId =
      native.requestId ?? (input.isBlocking !== false ? input.requestId : null);
    const key =
      !ended && typeof actionId === 'string' ? `session:${id}:${actionId}` : null;
    this.observed.delete(id);
    if (b.session.status !== 'archived') {
      if (this.observed.size >= 2048) {
        const oldest = this.observed.keys().next();
        if (!oldest.done) this.observed.delete(oldest.value);
      }
      this.observed.set(id, {
        leadId: b.lead.id,
        version: b.version,
        state: observedState(state, !!key, !!b.session.lastCompletionAt),
      });
    }
    if (saved.pendingKey !== key) {
      if (saved.pendingKey) this.withdrawPending(b.lead.id, saved.pendingKey);
      this.db
        .update(activity)
        .set({
          pendingKey: key,
          pendingSince: key ? new Date().toISOString() : null,
        })
        .where(eq(activity.sessionId, id))
        .run();
      if (key && typeof actionId === 'string')
        enqueue(this.db, b.lead, {
          kind: 'asked',
          key: `asked:${key}`,
          entryId: b.entry.id,
          sessionId: id,
          ownershipVersion: b.version,
          summary: `${native.requestId ? 'Permission' : 'Question'}: ${(firstText(native.title, native.description, input.title, input.message) ?? 'Agent needs an answer.').slice(0, 600)}`,
        });
      this.navigation.orchestratorChanged(b.lead.id, true);
    }
    if (ended || key) {
      if (ended) this.failed(b, state.runPhase === 'error'
        ? firstText(raw.lastError)?.trim().slice(0, 1000) || 'The agent turn failed.'
        : 'The agent session was closed.');
      this.clearWatch(id);
      return;
    }
    if (!isSessionSettled(state)) {
      if (state.runPhase === 'running' || state.backgroundWork?.length) {
        if (b.entry.stage === 'reported' && drivesStage(b)) {
          this.db
            .update(entries)
            .set({ stage: 'working' })
            .where(
              and(eq(entries.id, b.entry.id), eq(entries.stage, 'reported')),
            )
            .run();
          touch(this.db, b.lead.id);
          this.navigation.orchestratorChanged(b.lead.id);
        }
        this.observe(b, state.backgroundWork ?? [], raw);
      } else this.clearWatch(id);
      return;
    }
    this.clearWatch(id);
    this.commands.delete(id);
    if (saved.quietSinceMs || saved.longCommand)
      this.db
        .update(activity)
        .set({ quietSinceMs: null, longCommand: null })
        .where(eq(activity.sessionId, id))
        .run();
    if (
      b.session.lastCompletionAt &&
      b.session.lastCompletionAt !== saved.lastReportAt
    ) {
      const stamp = b.session.lastCompletionAt;
      // report_to_lead already supplies the worker's summary, checks and
      // evidence. Only recover an automatic reply when no report was supplied.
      const history = saved.turnReport
        ? []
        : await runtime
            .getHistory(id, { changeDetails: 'summary' })
            .catch(() => []);
      const head = await this.git.resolve(b.checkout, 'HEAD').catch(() => null);
      // Read scalar totals only. Retained diff evidence can be many megabytes.
      const stats = this.db
        .select({
          files: sql<number>`json_extract(${turnChanges.summary},'$.files')`,
          additions: sql<number>`json_extract(${turnChanges.summary},'$.additions')`,
          deletions: sql<number>`json_extract(${turnChanges.summary},'$.deletions')`,
        })
        .from(turnChanges)
        .where(
          and(
            eq(turnChanges.sessionId, id),
            gt(turnChanges.finishedAt, saved.lastReportAt ?? b.entry.createdAt),
          ),
        )
        .orderBy(desc(turnChanges.finishedAt))
        .limit(1)
        .get();
      const report = turnReport(
        history,
        saved.turnReport,
        { base: b.base, head },
        stats?.files != null ? stats : undefined,
      );
      if (this.stopped || this.board.binding(id)?.version !== b.version) return;
      this.db.transaction((tx) => {
        tx.update(activity)
          .set({ lastReportAt: stamp, turnReport: null })
          .where(eq(activity.sessionId, id))
          .run();
        tx.update(entries)
          .set(
            drivesStage(b)
              ? { stage: 'reported', lastReport: report.summary, lastActivityAt: stamp }
              : { lastActivityAt: stamp },
          )
          .where(
            and(
              eq(entries.id, b.entry.id),
              inArray(entries.stage, [
                'starting',
                'working',
                'reported',
                'failed',
              ]),
            ),
          )
          .run();
        enqueue(tx, b.lead, {
          kind: 'completed',
          key: `turn:${id}:${stamp}`,
          entryId: b.entry.id,
          sessionId: id,
          ownershipVersion: b.version,
          summary: report.summary,
          report: report.full,
        });
        touch(tx, b.lead.id);
      });
      this.navigation.orchestratorChanged(b.lead.id);
    }
    await this.actions.deliver(id);
  }
  private userMessage(event: AgentRuntimeEvent) {
    const item = record(record(event.payload).item);
    if (
      item.kind !== 'user' ||
      typeof item.content !== 'string' ||
      typeof item.id !== 'string'
    )
      return;
    const source = event.payload.sessionId;
    const host = this.db.select().from(leads)
      .where(eq(leads.sessionId, source)).get();
    if (host) {
      const { id, content } = item;
      const newTurn = this.db.transaction((tx) => {
        const inserted = bindOrchestratorTurn(tx, source, id, content);
        if (inserted && host.turnInterrupted)
          tx.update(leads).set({ turnInterrupted: false }).where(eq(leads.id, host.id)).run();
        return inserted;
      });
      if (newTurn && host.state === 'active' && host.health === 'failed')
        this.health.recordTurnError(host, null);
      if (newTurn) this.schedule(source);
      return;
    }
    if (splitSessionAgentPrompt(item.content).sender) return;
    const b = this.board.binding(source);
    if (b) {
      this.ensureActivity(b);
      this.db
        .update(activity)
        .set({ turnReport: null })
        .where(eq(activity.sessionId, source))
        .run();
      enqueue(this.db, b.lead, {
        kind: 'user_message',
        key: `user:${source}:${item.id}`,
        sessionId: source,
        entryId: b.entry.id,
        ownershipVersion: b.version,
        summary: `The user wrote in ${b.entry.title}: ${item.content.slice(0, 800)}`,
      });
      this.navigation.orchestratorChanged(b.lead.id);
      return;
    }
    const task = this.db
      .select({
        id: workspaces.id,
        version: workspaces.ownershipVersion,
        owner: workspaces.ownerOrchestratorId,
      })
      .from(rows)
      .innerJoin(workspaces, eq(rows.workspaceId, workspaces.id))
      .where(eq(rows.id, source))
      .get();
    if (task?.version && task.owner === null)
      once(
        this.db,
        `ownership-activity:${source}:${item.id}`,
        task.id,
        Boolean,
        () => {
          this.db
            .update(workspaces)
            .set({ ownershipVersion: sql`${workspaces.ownershipVersion}+1` })
            .where(eq(workspaces.id, task.id))
            .run();
          this.navigation.orchestratorChanged();
          return true;
        },
      );
  }
  private command(event: AgentRuntimeEvent) {
    const id = event.payload.sessionId;
    if (!this.watches.has(id) && !this.board.binding(id)) return;
    const item = record(record(event.payload).item),
      key = firstText(item.toolUseId, item.id);
    if (!key) return;
    const calls =
      this.commands.get(id) ??
      new Map<string, { command: string; startedAt: string }>();
    if (event.type === 'tool_result') {
      calls.delete(key);
    } else if (!calls.has(key) && calls.size < 64) {
      const params = record(item.toolInput);
      calls.set(key, {
        command: (
          firstText(params.command, item.toolDisplayName, item.toolName) ??
          'Running tool'
        ).slice(0, 256),
        startedAt: new Date().toISOString(),
      });
    }
    if (calls.size) this.commands.set(id, calls);
    else this.commands.delete(id);
    this.schedule(id);
  }
  private observe(
    b: NonNullable<ReturnType<OrchestratorBoard['binding']>>,
    background: readonly unknown[],
    raw: Record<string, unknown>,
  ) {
    const id = b.session.id,
      now = Date.now(),
      old = this.watches.get(id);
    const first = this.commands.get(id)?.values().next();
    const tool: Record<string, unknown> | undefined =
      first && !first.done
        ? first.value
        : background.length
          ? record(background[0])
          : raw.currentTool
            ? record(raw.currentTool)
            : undefined;
    const command = tool
      ? (
          firstText(tool.command, tool.label, tool.name) ?? 'Running command'
        ).slice(0, 256)
      : undefined;
    if (old && old.command?.command === command) return;
    const startedAt =
      typeof tool?.startedAt === 'string'
        ? tool.startedAt
        : new Date(now).toISOString();
    this.clearWatch(id);
    const budget =
      (command ? b.lead.longCommandBudgetSec : b.lead.quietBudgetSec) * 1000;
    const fire = () => {
      const watch = this.watches.get(id);
      if (
        !watch ||
        this.stopped ||
        this.board.binding(id)?.version !== b.version
      ) {
        this.clearWatch(id);
        return;
      }
      const remaining = watch.last + budget - Date.now();
      if (remaining > 0 && !command) {
        watch.timer = setTimeout(fire, remaining);
        watch.timer.unref();
        return;
      }
      watch.fired = true;
      const kind = command ? 'long_command' : 'quiet';
      this.db
        .update(activity)
        .set(
          command
            ? { longCommand: { command, startedAt }, quietSinceMs: null }
            : { quietSinceMs: watch.last, longCommand: null },
        )
        .where(eq(activity.sessionId, id))
        .run();
      enqueue(this.db, b.lead, {
        kind,
        key: `${kind}:${id}:${watch.last}`,
        sessionId: id,
        entryId: b.entry.id,
        ownershipVersion: b.version,
        summary: command
          ? `Long-running command: ${command}`
          : 'No recent transcript, tool or command activity.',
      });
      this.navigation.orchestratorChanged(b.lead.id);
    };
    const timer = setTimeout(fire, budget);
    timer.unref();
    this.watches.set(id, {
      timer,
      last: now,
      ...(command ? { command: { command, startedAt } } : {}),
    });
  }
  private clearWatch(id: number) {
    const w = this.watches.get(id);
    if (w) {
      clearTimeout(w.timer);
      this.watches.delete(id);
    }
  }
  private failed(
    b: NonNullable<ReturnType<OrchestratorBoard['binding']>>,
    reason: string,
  ) {
    if (
      b.entry.stage === 'failed' ||
      !['starting', 'working', 'reported'].includes(b.entry.stage)
    )
      return;
    this.db.transaction((tx) => {
      if (drivesStage(b))
        tx.update(entries)
          .set({ stage: 'failed', lastReport: reason })
          .where(eq(entries.id, b.entry.id))
          .run();
      enqueue(tx, b.lead, {
        kind: 'failed',
        key: `failure:${b.session.id}:${b.session.lastCompletionAt ?? b.entry.updatedAt}`,
        sessionId: b.session.id,
        entryId: b.entry.id,
        ownershipVersion: b.version,
        summary: reason,
      });
      touch(tx, b.lead.id);
    });
    this.navigation.orchestratorChanged(b.lead.id);
  }
  private withdrawPending(leadId: number, key: string) {
    const prior = this.db.select({ id: decisions.id }).from(decisions)
      .where(and(eq(decisions.pendingActionKey, key), eq(decisions.orchestratorId, leadId), eq(decisions.state, 'open'))).get();
    if (prior) this.decisions.withdraw(leadId, prior.id, 'The source session stopped waiting.');
  }
  private interrupted(id: number) {
    const b = this.board.binding(id);
    if (b) {
      const saved = this.db.select({ key: activity.pendingKey }).from(activity)
        .where(and(eq(activity.sessionId, id), eq(activity.ownershipVersion, b.version))).get();
      if (saved?.key) {
        this.withdrawPending(b.lead.id, saved.key);
        this.db.update(activity).set({ pendingKey: null, pendingSince: null })
          .where(eq(activity.sessionId, id)).run();
        this.navigation.orchestratorChanged(b.lead.id, true);
      }
      this.failed(b, 'The agent was interrupted.');
    } else {
      const host = this.db.select().from(leads)
        .where(and(eq(leads.sessionId, id), ne(leads.state, 'closed'))).get();
      if (host) {
        this.dispatch?.interrupted(host.id, id);
        this.db.update(leads).set({ turnInterrupted: true, thinking: false })
          .where(eq(leads.id, host.id)).run();
        if (host.state === 'active') this.health.recordTurnError(host, null);
        if (host.thinking) this.navigation.orchestratorChanged(host.id);
      }
    }
    this.schedule(id);
    this.clearWatch(id);
  }
  private async reconcileHost(lead: typeof leads.$inferSelect) {
    const state = await this.registry
      .getProvider(lead.leadAgent.provider)
      .getRuntimeState(lead.sessionId!, { initialize: false });
    if (this.stopped || this.rerun.has(lead.sessionId!)) return;
    const current = this.board.row(lead.id);
    if (current.state === 'closed' || current.sessionId !== lead.sessionId ||
        current.leadAgent.provider !== lead.leadAgent.provider) return;
    if (current.version !== lead.version) {
      this.schedule(lead.sessionId!);
      return;
    }
    const thinking = !current.turnInterrupted && state.runPhase === 'running';
    if (thinking !== lead.thinking) {
      this.db
        .update(leads)
        .set({ thinking })
        .where(eq(leads.id, lead.id))
        .run();
      this.navigation.orchestratorChanged(lead.id);
    }
    if (state.runPhase === 'error') {
      this.dispatch?.schedule(lead.id);
      if (current.turnInterrupted || current.state !== 'active') return;
      const reason = firstText(record(state).lastError)?.trim().slice(0, 1000);
      if (reason === DEFERRED_LEAD_WAKE) return;
      this.health.recordTurnError(lead, reason || 'The lead turn failed.');
      return;
    }
    if (current.state === 'active' && (thinking || state.runPhase === 'waiting'))
      this.health.recordTurnError(lead, null);
    if (isSessionSettled(state)) this.dispatch?.schedule(lead.id);
  }
  private readonly scheduleWake = () => {
    if (this.stopped) return;
    this.enabled = !!this.db
      .select({ id: leads.id })
      .from(leads)
      .where(ne(leads.state, 'closed'))
      .limit(1)
      .get();
    if (this.wakeTimer) return;
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = undefined;
      const ready = this.db
        .selectDistinct({ id: notices.recipientId })
        .from(notices)
        .innerJoin(leads, eq(leads.id, notices.orchestratorId))
        .where(and(eq(leads.state, 'active'), eq(notices.state, 'ready')))
        .limit(100)
        .all();
      for (const row of ready)
        this.sessions.emit('session-handoff-changed', { sessionId: row.id });
      void this.health
        .check((id) => this.schedule(id))
        .catch((e) => this.log.warn(e));
    }, 3000);
    this.wakeTimer.unref();
  };
}
