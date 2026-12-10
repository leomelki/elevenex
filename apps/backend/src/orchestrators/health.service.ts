import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { and, asc, eq, isNotNull } from 'drizzle-orm';
import {
  orchestratorActivity as activity,
  orchestratorDecisions as decisions,
  orchestratorLaunches as launches,
  orchestrators as leads,
} from '../database/schema/index.js';
import { OrchestratorBoard } from './board.service.js';
import { OrchestratorDecisions } from './decisions.service.js';
import { OrchestratorAgentActions } from './agent-actions.service.js';
import { NavigationEventsService } from '../navigation/navigation-events.service.js';
import { annotateTurn } from './chat-records.js';
import { touch } from './orchestrator-events.js';

const TEN_MINUTES = 600_000;
@Injectable()
export class OrchestratorHealth implements OnModuleDestroy {
  private readonly log = new Logger(OrchestratorHealth.name);
  private stopped = false;
  private deadline?: ReturnType<typeof setTimeout>;
  private checking?: Promise<void>;
  private dirty = false;
  private get db() {
    return this.board.db;
  }
  constructor(
    private readonly board: OrchestratorBoard,
    private readonly decisions: OrchestratorDecisions,
    private readonly actions: OrchestratorAgentActions,
    private readonly navigation: NavigationEventsService,
  ) {}
  onModuleDestroy() {
    this.stopped = true;
    clearTimeout(this.deadline);
  }
  check(schedule: (id: number) => void): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.checking) {
      this.dirty = true;
      return this.checking;
    }
    this.checking = this.deadlines(schedule).finally(() => {
      this.checking = undefined;
      if (this.dirty) {
        this.dirty = false;
        void this.check(schedule).catch((e) => this.log.warn(e));
      }
    });
    return this.checking;
  }
  recordTurnError(lead: typeof leads.$inferSelect, reason: string | null) {
    const health = reason === null ? 'ok' : 'failed';
    if (lead.health === health && lead.error === reason) return;
    // A runtime snapshot cannot resolve a failed or unconfirmed launch.
    const launch = this.db.select({ state: launches.state }).from(launches)
      .where(eq(launches.key, `lead:${lead.id}`)).get();
    if (launch && launch.state !== 'accepted') return;
    if (reason && lead.sessionId)
      annotateTurn(this.db, lead.sessionId, { notable: true });
    this.db
      .update(leads)
      .set({ health, error: reason })
      .where(eq(leads.id, lead.id))
      .run();
    touch(this.db, lead.id);
    this.navigation.orchestratorChanged(lead.id);
  }

  private async deadlines(schedule: (id: number) => void) {
    clearTimeout(this.deadline);
    let due = Infinity;
    const pending = this.db
      .select()
      .from(activity)
      .where(isNotNull(activity.pendingSince))
      .orderBy(asc(activity.pendingSince))
      .limit(480)
      .all();
    for (const row of pending) {
      const at = Date.parse(row.pendingSince!) + TEN_MINUTES;
      if (at > Date.now()) {
        due = Math.min(due, at);
        break;
      }
      const b = this.board.binding(row.sessionId);
      if (!b || !row.pendingKey) continue;
      try {
        const p = await this.actions.pending(row.sessionId);
        if (this.stopped) return;
        if (
          !p ||
          `session:${row.sessionId}:${p.id}` !== row.pendingKey ||
          this.db.select({ key: activity.pendingKey }).from(activity)
            .where(eq(activity.sessionId, row.sessionId)).get()?.key !== row.pendingKey ||
          this.board.binding(row.sessionId)?.version !== row.ownershipVersion
        ) {
          schedule(row.sessionId);
          continue;
        }
        const prior = this.db
          .select({ id: decisions.id })
          .from(decisions)
          .where(eq(decisions.pendingActionKey, row.pendingKey))
          .get();
        if (!prior)
          this.decisions.raise(b.lead.id, {
            kind: p.kind === 'permission' ? 'approval' : 'question',
            question: p.title.slice(0, 300),
            options: p.options,
            sourceSessionId: row.sessionId,
            entryId: row.entryId,
            pendingActionKey: row.pendingKey,
            brief: {
              title: p.kind === 'permission' ? 'Approval requested' : 'Answer requested',
              summary: `${b.entry.title} has been waiting for this decision for at least ten minutes.`.slice(0, 1200),
              evidence: [
                { kind: 'session', label: `Session #${row.sessionId}` },
              ],
            },
            escalatedBy: 'elevenex',
          });
        this.db
          .update(activity)
          .set({ pendingSince: null })
          .where(
            and(
              eq(activity.sessionId, row.sessionId),
              eq(activity.pendingKey, row.pendingKey),
            ),
          )
          .run();
      } catch {
        due = Math.min(due, Date.now() + 60_000);
      }
    }
    if (Number.isFinite(due) && !this.stopped) {
      this.deadline = setTimeout(
        () => {
          void this.check(schedule).catch((e) => this.log.warn(e));
        },
        Math.max(1, due - Date.now()),
      );
      this.deadline.unref();
    }
  }
}
