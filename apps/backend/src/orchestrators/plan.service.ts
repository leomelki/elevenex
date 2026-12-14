import {
  BadRequestException,
  ConflictException,
  Injectable,
} from '@nestjs/common';
import { and, asc, eq, inArray } from 'drizzle-orm';
import type { LeadAgentPreset, LeadPlanEntry } from '@elevenex/shared';
import {
  orchestrators as leads,
  orchestratorPlanEntries as entries,
  orchestratorLaunches as launches,
  leadParallelRequests as parallel,
  leadMessages,
} from '../database/schema/index.js';
import { coordinatorFor } from './parallel-identity.js';
import { MessageStoreService } from './message-store.service.js';
import { NavigationEventsService } from '../navigation/navigation-events.service.js';
import { OrchestratorBoard } from './board.service.js';
import { OrchestratorDecisions } from './decisions.service.js';
import { annotateTurn, planCard } from './chat-records.js';
import { fingerprint, touch } from './orchestrator-events.js';
import { hasDefaultLeadTitle } from './lead-title.js';

export interface PlanDraft {
  entryKey: string;
  title: string;
  brief: string;
  doneWhen: string;
  reportSpec: string;
  scope: readonly string[];
  after: readonly string[];
  base?: LeadPlanEntry['base'];
  agent?: LeadAgentPreset;
}
export function validatePlan(
  rows: readonly Pick<PlanDraft, 'entryKey' | 'after' | 'base' | 'scope'>[],
) {
  if (rows.length > 40)
    throw new BadRequestException('A lead can have at most 40 entries.');
  const byKey = new Map(rows.map((row) => [row.entryKey, row]));
  if (byKey.size !== rows.length)
    throw new BadRequestException('Duplicate plan entry key.');
  const done = new Set<string>(),
    visiting = new Set<string>();
  const visit = (key: string) => {
    const row = byKey.get(key);
    if (!row) throw new BadRequestException(`Unknown dependency: ${key}`);
    if (done.has(key)) return;
    if (visiting.has(key))
      throw new BadRequestException(`Plan dependency cycle at ${key}.`);
    if (
      (row.after.length && !row.base) ||
      (row.base === 'stacked' && row.after.length !== 1) ||
      (row.base === 'after_merge' && !row.after.length)
    )
      throw new BadRequestException(
        'Dependent entries need an explicit base; a stacked entry needs exactly one dependency.',
      );
    visiting.add(key);
    row.after.forEach(visit);
    visiting.delete(key);
    done.add(key);
  };
  rows.forEach((row) => visit(row.entryKey));
  const warnings: string[] = [];
  for (const [index, row] of rows.entries()) {
    for (const peer of rows.slice(index + 1)) {
      if (warnings.length >= 20) return warnings;
      if (
        row.after.includes(peer.entryKey) ||
        peer.after.includes(row.entryKey)
      )
        continue;
      const overlap = row.scope.find((path) =>
        peer.scope.some(
          (other) =>
            path === other ||
            path.startsWith(other.replace(/\/\*.*$/, '') + '/') ||
            other.startsWith(path.replace(/\/\*.*$/, '') + '/'),
        ),
      );
      if (overlap)
        warnings.push(
          `${row.entryKey} and ${peer.entryKey} both declare ${overlap}.`,
        );
    }
  }
  return warnings;
}
@Injectable()
export class OrchestratorPlan {
  constructor(
    private readonly board: OrchestratorBoard,
    private readonly decisions: OrchestratorDecisions,
    private readonly navigation: NavigationEventsService,
  ) {}
  set(
    leadId: number,
    drafts: readonly PlanDraft[],
    remove: readonly string[] = [],
    goalTitle?: string,
    placement: 'host' | 'parallel' = 'host',
  ) {
    const db = this.board.db;
    const warnings = db.transaction(
      (tx) => {
        const lead = this.board.active(leadId);
        if (remove.length) {
          if (remove.some((k) => drafts.some((d) => d.entryKey === k)))
            throw new BadRequestException(
              'An entry cannot be removed and edited together.',
            );
          const removed = tx
            .select()
            .from(entries)
            .where(
              and(
                eq(entries.orchestratorId, leadId),
                inArray(entries.entryKey, [...remove]),
              ),
            )
            .limit(40)
            .all();
          if (removed.some((r) => r.stage !== 'planned'))
            throw new ConflictException(
              'Only unstarted, unapproved entries can be removed.',
            );
          tx.delete(entries)
            .where(
              and(
                eq(entries.orchestratorId, leadId),
                inArray(entries.entryKey, [...remove]),
              ),
            )
            .run();
        }
        const old = tx
          .select()
          .from(entries)
          .where(eq(entries.orchestratorId, leadId))
          .orderBy(asc(entries.position))
          .limit(40)
          .all();
        if (new Set(drafts.map((d) => d.entryKey)).size !== drafts.length)
          throw new BadRequestException('Duplicate entry key.');
        const combined = new Map<
          string,
          Pick<PlanDraft, 'entryKey' | 'after' | 'base' | 'scope'>
        >(old.map((row) => [row.entryKey, row]));
        for (const draft of drafts) combined.set(draft.entryKey, draft);
        const warnings = validatePlan([...combined.values()]);
        let next = (old.at(-1)?.position ?? -1) + 1;
        for (const draft of drafts) {
          const prior = old.find((row) => row.entryKey === draft.entryKey);
          const values = {
            ...draft,
            base: draft.base ?? ('default' as const),
            agent: draft.agent ?? null,
          };
          if (prior) {
            if (prior.stage !== 'planned') {
              if (
                Object.entries(values).every(
                  ([key, v]) =>
                    JSON.stringify(Reflect.get(prior, key)) ===
                    JSON.stringify(v),
                )
              )
                continue;
              throw new ConflictException(
                'Only planned entries can be edited. Withdraw any pending start batch first.',
              );
            }
            tx.update(entries)
              .set(values)
              .where(eq(entries.id, prior.id))
              .run();
          } else
            tx.insert(entries)
              .values({ ...values, orchestratorId: leadId, position: next++ })
              .run();
        }
        // The lead may name its goal once; a person's rename always wins.
        if (goalTitle && goalTitle !== lead.title && hasDefaultLeadTitle(lead))
          tx.update(leads)
            .set({ title: goalTitle })
            .where(eq(leads.id, leadId))
            .run();
        touch(tx, leadId);
        return warnings;
      },
      { behavior: 'immediate' },
    );
    const savedEntries = this.board.entries(leadId);
    const { sessionId, title } = this.board.row(leadId);
    if (placement === 'host' && sessionId)
      annotateTurn(db, sessionId, { plan: planCard(savedEntries) });
    this.navigation.orchestratorChanged(leadId);
    return { warnings, entries: savedEntries, title };
  }
  start(
    leadId: number,
    keys: readonly string[],
    options: {
      readonly useSavedRef?: boolean;
      readonly placement?: 'parallel';
    } = {},
  ) {
    const lead = this.board.active(leadId);
    if (!keys.length || keys.length !== new Set(keys).size)
      throw new BadRequestException('Choose distinct plan entries.');
    const rows = this.board.db
      .select()
      .from(entries)
      .where(
        and(
          eq(entries.orchestratorId, leadId),
          inArray(entries.entryKey, [...keys]),
        ),
      )
      .limit(40)
      .all();
    if (rows.length !== keys.length)
      throw new BadRequestException('Unknown entry key.');
    const failedKeys = rows
      .filter((r) => r.stage === 'failed' && r.startRequestId)
      .map((r) => r.startRequestId!);
    const retryable = new Set(
      failedKeys.length
        ? this.board.db
            .select({ key: launches.key })
            .from(launches)
            .where(
              and(
                inArray(launches.key, failedKeys),
                eq(launches.state, 'failed'),
              ),
            )
            .all()
            .map((row) => row.key)
        : [],
    );
    const batch = rows.filter(
      (r) =>
        r.stage === 'planned' ||
        (r.startRequestId && retryable.has(r.startRequestId)),
    );
    if (!batch.length) return { entries: this.board.entries(leadId) };
    const ids = batch.map((r) => r.id).sort((a, b) => a - b);
    const decision = this.board.db.transaction((tx) => {
      let decisionId: number | undefined;
      if (lead.autonomy === 'ask') {
        const raised = this.decisions.raise(
          leadId,
          {
            kind: 'plan',
            question: `Start ${batch.length} planned task${batch.length === 1 ? '' : 's'}?`,
            options: [{ label: 'Start tasks' }, { label: 'Change plan' }],
            brief: {
              title: 'Proposed work',
              summary: batch
                .map((r) => r.title)
                .join('\n')
                .slice(0, 1200),
              evidence: [],
            },
            planBatch: ids,
            pendingActionKey: `plan:${leadId}:${fingerprint(ids)}`,
          },
          options.placement,
        );
        decisionId = raised.id;
      }
      // Retried launches keep their setup; record the explicit saved-base choice.
      if (options.useSavedRef)
        for (const row of batch) {
          if (!row.startRequestId || !retryable.has(row.startRequestId))
            continue;
          const launch = tx
            .select({ setup: launches.setup })
            .from(launches)
            .where(eq(launches.key, row.startRequestId))
            .get();
          if (launch)
            tx.update(launches)
              .set({ setup: { ...launch.setup, useSavedRef: true } })
              .where(eq(launches.key, row.startRequestId))
              .run();
        }
      tx.update(entries)
        .set({
          stage: 'queued',
          approved: lead.autonomy !== 'ask',
          queueReason: lead.autonomy === 'ask' ? 'needs_approval' : null,
        })
        .where(
          and(
            eq(entries.orchestratorId, leadId),
            inArray(entries.id, ids),
            inArray(entries.stage, ['planned', 'failed']),
          ),
        )
        .run();
      touch(tx, leadId);
      return decisionId;
    });
    const saved = this.board.entries(leadId);
    if (!options.placement && lead.sessionId)
      annotateTurn(this.board.db, lead.sessionId, {
        plan: planCard(saved, decision),
        action: 'started',
      });
    this.navigation.orchestratorChanged(leadId, !!decision);
    return { entries: saved, decisionId: decision };
  }

  /** One append-only assignment, committed with its approval and public route.
   * Never attach an auxiliary proposal to the primary host's current turn. */
  startParallel(
    sessionId: number,
    draft: Pick<
      PlanDraft,
      'title' | 'brief' | 'doneWhen' | 'reportSpec' | 'scope'
    >,
  ) {
    return this.board.db.transaction(
      (tx) => {
        const owner = coordinatorFor(tx, sessionId);
        if (!owner || owner.phase !== 'initial')
          throw new ConflictException(
            'This parallel request is no longer assigning work.',
          );
        const { leadId, messageId, entryKey } = owner;
        const request = tx
          .select()
          .from(parallel)
          .where(eq(parallel.messageId, messageId))
          .get()!;
        if (
          !request.promptId ||
          request.state !== 'working' ||
          !tx
            .select({ id: leadMessages.id })
            .from(leadMessages)
            .where(
              and(
                eq(leadMessages.id, messageId),
                eq(leadMessages.hostSessionId, sessionId),
                eq(leadMessages.promptId, request.promptId),
                eq(leadMessages.delivery, 'accepted'),
              ),
            )
            .get()
        )
          throw new ConflictException(
            'Wait for the coordinator prompt receipt.',
          );
        const prior = this.board
          .entries(leadId)
          .find((entry) => entry.entryKey === entryKey);
        if (request.entryId || prior) {
          if (
            !prior ||
            request.entryId !== prior.id ||
            prior.stage === 'released' ||
            prior.title !== draft.title ||
            prior.brief !== draft.brief ||
            prior.doneWhen !== draft.doneWhen ||
            prior.reportSpec !== draft.reportSpec ||
            JSON.stringify(prior.scope) !== JSON.stringify(draft.scope)
          )
            throw new ConflictException(
              'This request already has a different assignment.',
            );
          return {
            entryKey,
            taskId: prior.taskId ?? undefined,
            decisionId: request.decisionId ?? undefined,
          };
        }
        const { title, brief, doneWhen, reportSpec, scope } = draft;
        this.set(
          leadId,
          [{ entryKey, title, brief, doneWhen, reportSpec, scope, after: [] }],
          [],
          undefined,
          'parallel',
        );
        const batch = this.start(leadId, [entryKey], { placement: 'parallel' });
        const entry = batch.entries.find((item) => item.entryKey === entryKey)!;
        const decisionId = batch.decisionId;
        tx.update(parallel)
          .set({
            entryId: entry.id,
            decisionId,
            reason: decisionId
              ? 'Waiting for plan approval.'
              : 'Waiting for the task to start.',
          })
          .where(eq(parallel.messageId, messageId))
          .run();
        if (decisionId)
          new MessageStoreService(this.board.db).publish({
            leadId,
            rootId: request.rootId === messageId ? undefined : request.rootId,
            requestId: 'parallel-plan:' + messageId,
            text: '',
            cards: {
              leadDecisionIds: [decisionId],
              leadPlan: planCard([entry], decisionId),
            },
          });
        return { entryKey, decisionId, taskId: entry.taskId ?? undefined };
      },
      { behavior: 'immediate' },
    );
  }
}
