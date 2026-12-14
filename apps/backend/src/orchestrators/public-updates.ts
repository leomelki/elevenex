import { and, desc, eq, sql } from 'drizzle-orm';
import type { LeadDetail } from '@elevenex/shared';
import type { DrizzleDB } from '../database/database.provider.js';
import {
  leadMessages as messages,
  orchestratorBriefs as briefs,
  orchestratorReceipts as receipts,
  orchestrators as leads,
} from '../database/schema/index.js';

/** Public posts and replies survive host changes. A wake or side answer never
 * becomes a preview, even if it is the most recent native completion. */
export const latestPublicMessageId = sql<number>`(
  select post.id from lead_messages post
  where post.lead_id = ${leads.id} and post.side = 0 and post.author = 'lead'
  order by post.id desc limit 1
)`;

export const publicPostFields = {
  messageId: messages.id,
  rootId: messages.rootId,
  createdAt: messages.createdAt,
  text: sql<string | null>`substr(${messages.text}, 1, 300)`,
};

export function publicPreview(text: string | null): string | null {
  // SQLite counts code points, the bridge bounds UTF-16 code units.
  return (
    text
      ?.trim()
      .replace(/\s+/gu, ' ')
      .slice(0, 300)
      .replace(/[\uD800-\uDBFF]$/, '') || null
  );
}

export function publicLeadDetails(
  db: DrizzleDB,
  leadId: number,
  completed: boolean,
): Pick<LeadDetail, 'latestPublicUpdate' | 'walkthrough'> {
  const post = db
    .select(publicPostFields)
    .from(leads)
    .innerJoin(messages, eq(messages.id, latestPublicMessageId))
    .where(eq(leads.id, leadId))
    .get();
  // Same provenance as migration 0074. Titles can also be chosen for unrelated
  // briefs. GLOB on the primary key restricts the read to this Lead's receipts.
  const walkthrough = completed
    ? db
        .select({
          briefId: briefs.id,
          summary: briefs.summary,
          createdAt: briefs.createdAt,
        })
        .from(receipts)
        .crossJoin(briefs)
        .where(
          and(
            sql`${receipts.key} glob ${'finish:' + leadId + ':*'}`,
            eq(briefs.id, sql`json_extract(${receipts.result}, '$.briefId')`),
            eq(briefs.orchestratorId, leadId),
          ),
        )
        .orderBy(desc(briefs.id))
        .limit(1)
        .get()
    : undefined;
  return {
    ...(post && {
      latestPublicUpdate: {
        messageId: post.messageId,
        createdAt: post.createdAt,
        ...(post.rootId !== null && { rootId: post.rootId }),
        text: publicPreview(post.text),
      },
    }),
    ...(walkthrough && { walkthrough }),
  };
}
