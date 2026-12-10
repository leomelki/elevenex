import {
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { and, asc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { TextAgentGenerationService } from '../agent-generation/text-agent-generation.service.js';
import { DRIZZLE, type DrizzleDB } from '../database/database.provider.js';
import {
  orchestratorBriefs as briefs,
  orchestratorDecisions as decisions,
  orchestrators as leads,
  sessionCompletionNotices as notices,
  workspaces,
} from '../database/schema/index.js';
import { NavigationEventsService } from '../navigation/navigation-events.service.js';
import { touch } from './orchestrator-events.js';

@Injectable()
export class OrchestratorBriefHelper
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly log = new Logger(OrchestratorBriefHelper.name);
  private readonly lifetime = new AbortController();
  private readonly writing = new Set<number>();
  private timer?: ReturnType<typeof setTimeout>;
  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly generation: TextAgentGenerationService,
    private readonly nav: NavigationEventsService,
  ) {}
  onApplicationBootstrap() {
    this.schedule();
  }
  onModuleDestroy() {
    this.lifetime.abort();
    clearTimeout(this.timer);
  }
  request(
    leadId: number,
    title: string,
    focus: string,
    eventIds: readonly number[],
  ) {
    const id = this.db
      .insert(briefs)
      .values({
        orchestratorId: leadId,
        title,
        summary: focus.slice(0, 1200),
        evidence: [],
        source: 'Elevenex',
        draft: { focus, eventIds },
      })
      .returning({ id: briefs.id })
      .get().id;
    this.schedule();
    return id;
  }
  private schedule() {
    if (this.timer || this.lifetime.signal.aborted) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const rows = this.db
        .select()
        .from(briefs)
        .where(isNotNull(briefs.draft))
        .orderBy(asc(briefs.id))
        .limit(3)
        .all();
      for (const row of rows) {
        if (this.writing.has(row.id)) continue;
        this.writing.add(row.id);
        void this.write(row)
          .catch((e) => this.log.error(e))
          .finally(() => {
            this.writing.delete(row.id);
            this.schedule();
          });
      }
    }, 10);
    this.timer.unref();
  }
  private async write(row: typeof briefs.$inferSelect) {
    const draft = row.draft;
    if (!draft) return;
    const host = this.db
      .select({ preset: leads.taskPreset, path: workspaces.path })
      .from(leads)
      .innerJoin(workspaces, eq(leads.checkoutWorkspaceId, workspaces.id))
      .where(eq(leads.id, row.orchestratorId))
      .get();
    const events = draft.eventIds.length
      ? this.db
          .select({
            id: notices.id,
            kind: notices.kind,
            summary: sql<string>`substr(${notices.payload},1,1000)`,
          })
          .from(notices)
          .where(
            and(
              eq(notices.orchestratorId, row.orchestratorId),
              inArray(notices.id, [...draft.eventIds]),
            ),
          )
          .limit(10)
          .all()
      : [];
    const fallback = [draft.focus, ...events.map((e) => e.summary)]
      .join('\n')
      .slice(0, 1200);
    const remaining = 60000 - (Date.now() - Date.parse(row.createdAt));
    let summary = fallback,
      source = 'Elevenex';
    try {
      // Only helper modes with a confined, tool-free invocation may receive sources.
      if (
        host &&
        remaining > 0 &&
        (host.preset.provider === 'claude' ||
          host.preset.provider === 'opencode')
      ) {
        const prompt =
          'Write a decision brief under 1,200 characters using only the supplied evidence. State the decision, trade-off and consequence.\n' +
          JSON.stringify({ focus: draft.focus, evidence: events }).slice(
            0,
            7000,
          );
        const result = await this.generation.generate({
          provider: host.preset.provider,
          worktreePath: host.path,
          prompt,
          taskName: 'Lead decision brief',
          timeoutMs: remaining,
          signal: this.lifetime.signal,
          claude: {
            model: 'haiku',
            maxTurns: 1,
            tools: [],
            allowedTools: [],
            settingSources: [],
            persistSession: false,
            systemPrompt: 'Summarize only the supplied data. Use no tools.',
          },
        });
        if (result?.text.trim()) {
          summary = result.text.trim().slice(0, 1200);
          source = 'Brief helper';
        }
      }
    } finally {
      if (!this.lifetime.signal.aborted) {
        this.db.transaction((tx) => {
          tx.update(briefs)
            .set({ summary, source, draft: null, version: row.version + 1 })
            .where(and(eq(briefs.id, row.id), isNotNull(briefs.draft)))
            .run();
          tx.update(decisions)
            .set({ state: 'open', version: sql`${decisions.version}+1` })
            .where(
              and(
                eq(decisions.briefId, row.id),
                eq(decisions.state, 'drafting'),
              ),
            )
            .run();
          touch(tx, row.orchestratorId);
        });
        this.nav.orchestratorChanged(row.orchestratorId, true);
      }
    }
  }
}
