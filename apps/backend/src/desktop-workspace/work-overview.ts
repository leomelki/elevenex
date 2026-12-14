import { BadRequestException } from '@nestjs/common';
import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  readWorkAppearance,
  readWorkOverviewQuery,
  type WorkOverviewPage,
  type WorkOverviewQuery,
  type WorkOverviewRow,
} from '@elevenex/shared';
import type { DrizzleDB } from '../database/database.provider.js';
import { desktopWorkspaceMetadata as metadata } from '../database/schema/index.js';
import type { DesktopWorkspaceActivityService } from './desktop-workspace-activity.service.js';
import { WorkWindow } from './work-overview-page.js';
import { collectSessions, collectTasks } from './work-sessions.js';
import { collectLeads } from './work-leads.js';

/** Reuse the workspace revision wait. All queries run synchronously in one
 * SQLite read snapshot, including the project labels for off-page targets. */
export function readWorkOverview(
  db: DrizzleDB,
  raw: unknown,
  revision: number,
  activity?: Pick<
    DesktopWorkspaceActivityService,
    'transientIds' | 'turnStatus' | 'workActivity'
  >,
): WorkOverviewPage {
  let input: WorkOverviewQuery;
  try {
    input = readWorkOverviewQuery(raw);
  } catch {
    throw new BadRequestException('Invalid work filter.');
  }
  const page = new WorkWindow(input, revision);
  return db.transaction(() => {
    collectSessions(db, page, activity);
    collectTasks(db, page);
    collectLeads(db, page);
    const groups = page.sections.map((section) => page.page(section));
    const ids = [
      ...new Set(
        groups.flatMap((group) =>
          group.items.map((row) => row.destination.projectId),
        ),
      ),
    ];
    const appearances = new Map<number, WorkOverviewRow['appearance']>();
    if (ids.length) {
      // The separate projectImage may be large. Never include it in these rows.
      const rows = db
        .select({
          id: metadata.resourceId,
          appearance: sql<
            string | null
          >`case when json_valid(${metadata.value}) then
          json_extract(${metadata.value}, '$.appearance') end`,
        })
        .from(metadata)
        .where(
          and(eq(metadata.kind, 'project'), inArray(metadata.resourceId, ids)),
        )
        .all();
      for (const row of rows) {
        if (!row.appearance) continue;
        try {
          appearances.set(
            row.id,
            readWorkAppearance(JSON.parse(row.appearance)),
          );
        } catch {
          /* Invalid legacy appearance falls back to the project name. */
        }
      }
    }
    return {
      revision,
      asOf: new Date().toISOString(),
      sections: groups.map((group) => ({
        ...group,
        items: group.items.map((row) => ({
          ...row,
          appearance: appearances.get(row.destination.projectId),
        })),
      })),
    };
  });
}
