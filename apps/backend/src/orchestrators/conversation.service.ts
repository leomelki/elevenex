import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { leadOperations, type LeadInput } from '@elevenex/shared';
import {
  leadMessages,
  orchestratorLaunches as launches,
  orchestrators as leads,
  sessionCompletionNotices as notices,
} from '../database/schema/index.js';
import { AgentRuntimeRegistryService } from '../agent-runtime/agent-runtime-registry.service.js';
import { ConversationExportService } from '../agent-runtime/conversation-export.service.js';
import { appendChatMentions } from '../desktop-workspace/desktop-chat-mentions.js';
import { NavigationEventsService } from '../navigation/navigation-events.service.js';
import { SessionsService } from '../sessions/sessions.service.js';
import { OrchestratorBoard } from './board.service.js';
import { OrchestratorLaunches } from './launch.service.js';
import { expectVersion, fingerprint, once, receipt } from './orchestrator-events.js';
import { continuationPrompt } from './continuation-prompt.js';

type Lead = typeof leads.$inferSelect;
type Input = LeadInput<'leadsNewConversation'>;

/**
 * Moves a lead to a new conversation in its own directory, for a shorter context
 * or another harness. The replacement exists before the lead points at it, so
 * task updates keep a recipient throughout; the earlier session is archived.
 */
@Injectable()
export class OrchestratorConversations {
  private readonly log = new Logger(OrchestratorConversations.name);
  constructor(
    private readonly board: OrchestratorBoard,
    private readonly launches: OrchestratorLaunches,
    private readonly sessions: SessionsService,
    private readonly exports: ConversationExportService,
    private readonly runtime: AgentRuntimeRegistryService,
    private readonly navigation: NavigationEventsService,
  ) {}
  private get db() {
    return this.board.db;
  }

  async start(input: Input, closing: (leadId: number) => boolean) {
    const key = `conversation:${input.requestId}`,
      read = leadOperations.leadsNewConversation.result;
    const saved = receipt(this.db, key, input, read);
    if (saved) return saved;
    const lead = this.board.row(input.leadId);
    this.assertCanMove(lead, input, closing(lead.id));
    const previous = lead.sessionId!,
      workspaceId = lead.checkoutWorkspaceId!;
    const prompt = await this.firstMessage(previous, input.note);
    const session = await this.sessions.create({
      repoId: lead.repoId,
      workspaceId,
      name: 'Lead conversation',
      leadAgent: input.leadAgent,
      launch: {
        key: `lead-conversation:${lead.id}:${input.requestId}`,
        fingerprint: fingerprint(input),
        hasPrompt: false,
      },
    });
    let summary;
    try {
      summary = once(this.db, key, input, read, () => {
        const current = this.board.row(lead.id);
        this.assertCanMove(current, input, closing(lead.id));
        if (current.sessionId !== previous)
          throw new ConflictException('This lead changed. Refresh before continuing.');
        const launch = this.db.select().from(launches)
          .where(eq(launches.key, `lead:${lead.id}`)).get();
        if (!launch) throw new ConflictException('This lead has no conversation to continue.');
        this.db.update(leads).set({
          sessionId: session.id,
          leadAgent: input.leadAgent,
          health: 'ok',
          error: null,
          thinking: false,
          turnInterrupted: false,
          version: sql`${leads.version}+1`,
          updatedAt: new Date().toISOString(),
        }).where(eq(leads.id, lead.id)).run();
        // Updates not yet delivered go to the new conversation, which reads them after its first turn.
        this.db.update(notices).set({ recipientId: session.id }).where(and(
          eq(notices.orchestratorId, lead.id),
          eq(notices.recipientId, previous),
          inArray(notices.state, ['waiting', 'ready']),
        )).run();
        // Queued human posts have no host binding until claimed. An already
        // dispatched prompt must never be resubmitted to the replacement.
        this.db.update(leadMessages).set({
          delivery: 'failed',
          error: 'The previous conversation was replaced. Check its history before sending again.',
        }).where(and(
          eq(leadMessages.leadId, lead.id),
          eq(leadMessages.hostSessionId, previous),
          inArray(leadMessages.delivery, ['dispatching', 'accepted', 'unconfirmed']),
        )).run();
        this.db.update(launches).set({
          state: 'preparing',
          sessionId: null,
          error: null,
          prompt,
          setup: { ...launch.setup, preset: input.leadAgent, continuedFrom: previous },
        }).where(eq(launches.key, launch.key)).run();
        return this.board.summary(lead.id);
      });
    } catch (error) {
      // Nothing points at the replacement yet; it must not become the lead's newest conversation.
      const current = this.db.select({ sessionId: leads.sessionId }).from(leads)
        .where(eq(leads.id, lead.id)).get();
      if (current?.sessionId !== session.id)
        await this.sessions.archive(session.id).catch(() => undefined);
      throw error;
    }
    this.navigation.orchestratorChanged(lead.id);
    // Archiving stops the earlier conversation's processes, including a running turn.
    void this.sessions.archive(previous).catch((error: unknown) =>
      this.log.warn(`Could not archive lead conversation ${previous}: ${String(error)}`));
    this.launches.restartLead(lead.id);
    return summary;
  }

  private assertCanMove(lead: Lead, input: Input, closing: boolean) {
    expectVersion(lead, input.expectedVersion);
    if (lead.state === 'closed' || closing)
      throw new ConflictException('This lead is closing.');
    if (!lead.sessionId || !lead.checkoutWorkspaceId)
      throw new ConflictException('Wait for the lead’s conversation to start.');
    const launch = this.db.select({ state: launches.state }).from(launches)
      .where(eq(launches.key, `lead:${lead.id}`)).get();
    if (launch?.state === 'preparing' || launch?.state === 'dispatching')
      throw new ConflictException('Wait for the lead’s conversation to start.');
    if (!this.runtime.listProviders().some(provider => provider.id === input.leadAgent.provider))
      throw new ConflictException('That harness is not installed on this machine.');
  }

  /** The hand-over, the person's note and a mention of the earlier conversation. */
  private async firstMessage(previous: number, note: string | undefined) {
    const text = continuationPrompt(previous, note);
    try {
      return await appendChatMentions(text, [previous], this.exports);
    } catch (error) {
      // A missing transcript must not keep the lead on a conversation it cannot use.
      this.log.warn(`Could not attach lead conversation ${previous}: ${String(error)}`);
      return `${text}\n\nThe earlier conversation (session #${previous}) could not be attached; rely on lead_board.`;
    }
  }
}
