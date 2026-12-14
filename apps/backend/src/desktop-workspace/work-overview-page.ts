import { BadRequestException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { and, asc, desc, eq, isNull, sql, type SQLWrapper } from 'drizzle-orm';
import {
  WORK_SECTIONS,
  type WorkOverviewQuery,
  type WorkOverviewRow,
  type WorkOverviewSection,
  type WorkSection,
} from '@elevenex/shared';
import { projects, repos } from '../database/schema/index.js';

export const workContext = {
  projectId: projects.id,
  projectName: projects.name,
  repoId: repos.id,
  repoName: repos.name,
};

interface Position {
  readonly rank: number;
  readonly at: string;
  readonly id: number;
  readonly key: string;
}

// SQL sources always have dates. A hook-only request may have no timestamp.
const passiveRank = 2;
function position(row: WorkOverviewRow): Position {
  const passive =
    row.signal === 'failed' ||
    row.signal === 'stuck' ||
    (row.signal === 'attention' &&
      row.destination.kind === 'task' &&
      !row.destination.actionable);
  const undatedAsk =
    row.destination.kind === 'task' && row.destination.actionable && !row.at;
  return {
    rank: passive ? passiveRank : undatedAsk ? 1 : 0,
    at: row.at ?? '',
    id: Number(row.key.split(':')[1]),
    key: row.key,
  };
}

// Oldest asks first, newest results first. Keep ties in the same order as
// the SQLite seeks below, even when two sources reuse a numeric ID.
function compare(section: WorkSection, a: Position, b: Position) {
  const direction = section === 'attention' ? 1 : -1;
  return (
    a.rank - b.rank ||
    direction *
      ((a.at < b.at ? -1 : a.at > b.at ? 1 : 0) ||
        a.id - b.id ||
        (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  );
}

function filterKey(input: WorkOverviewQuery, section: WorkSection) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        section,
        input.projectId ?? null,
        input.includeLeads,
        input.query ?? '',
      ]),
    )
    .digest('hex')
    .slice(0, 16);
}

function readCursor(
  input: WorkOverviewQuery,
): (Position & { seen: number; revision: number }) | undefined {
  if (!input.cursor) return;
  try {
    const raw: unknown = JSON.parse(
      Buffer.from(input.cursor, 'base64url').toString('utf8'),
    );
    if (Array.isArray(raw) && raw.length === 6 && input.section) {
      const fields: readonly unknown[] = raw;
      const [filter, rank, at, key, seen, revision] = fields;
      if (
        filter === filterKey(input, input.section) &&
        (rank === 0 || rank === 1 || rank === passiveRank) &&
        typeof at === 'string' &&
        at.length <= 64 &&
        (!at || Number.isFinite(Date.parse(at))) &&
        typeof key === 'string' &&
        /^(decision|lead|task|session):[1-9]\d{0,15}$/.test(key) &&
        typeof seen === 'number' &&
        Number.isSafeInteger(seen) &&
        seen > 0 &&
        seen <= 2_147_483_647 &&
        typeof revision === 'number' &&
        Number.isSafeInteger(revision) &&
        revision >= 0
      ) {
        const id = Number(key.split(':')[1]);
        if (Number.isSafeInteger(id))
          return { rank, at, key, id, seen, revision };
      }
    }
  } catch {
    /* Invalid JSON is an invalid cursor. */
  }
  throw new BadRequestException('Invalid work cursor.');
}

/** One synchronous read window. No server-maintained cursor state or offsets. */
export class WorkWindow {
  readonly limit: number;
  readonly sections: readonly WorkSection[];
  private readonly after: ReturnType<typeof readCursor>;
  private readonly rows = new Map<WorkSection, WorkOverviewRow[]>();

  constructor(
    readonly input: WorkOverviewQuery,
    private readonly revision: number,
  ) {
    this.limit = input.limit ?? 12;
    this.sections = input.section ? [input.section] : WORK_SECTIONS;
    this.after = readCursor(input);
  }

  visible(...names: SQLWrapper[]) {
    return and(this.scope(), this.matches(...names));
  }

  scope() {
    const { projectId } = this.input;
    return and(
      eq(projects.hidden, false),
      isNull(projects.archivedAt),
      projectId ? eq(projects.id, projectId) : undefined,
    );
  }

  matches(...names: SQLWrapper[]) {
    const query = this.input.query;
    return query
      ? sql`(${sql.join(
          [projects.name, repos.name, ...names].map(
            (name) => sql`instr(lower(${name}), lower(${query})) > 0`,
          ),
          sql` or `,
        )})`
      : undefined;
  }

  /** Apply before LIMIT, including ties across independently paged sources. */
  order(section: WorkSection) {
    return section === 'attention' ? asc : desc;
  }

  seek(kind: string, time: SQLWrapper, id: SQLWrapper, passive = false) {
    const rank = passive ? passiveRank : 0;
    const after = this.after;
    if (!after || after.rank < rank) return;
    if (after.rank > rank) return sql`0`;
    const key = kind + ':' + after.id;
    const operator =
      this.input.section === 'attention'
        ? key > after.key
          ? sql`>=`
          : sql`>`
        : key < after.key
          ? sql`<=`
          : sql`<`;
    return sql`(${time}, ${id}) ${operator} (${after.at}, ${after.id})`;
  }

  add(section: WorkSection, item: WorkOverviewRow) {
    if (
      !this.sections.includes(section) ||
      (this.after && compare(section, position(item), this.after) <= 0)
    )
      return;
    const rows = this.rows.get(section) ?? [];
    rows.push(item);
    this.rows.set(section, rows);
  }

  page(section: WorkSection): WorkOverviewSection {
    const rows = this.rows.get(section) ?? [];
    rows.sort((a, b) => compare(section, position(a), position(b)));
    const items = rows.slice(0, this.limit);
    // A previous page can shrink or grow during a live refresh. Its position
    // still works, but its original count can no longer prove an exact total.
    const sameRevision = !this.after || this.after.revision === this.revision;
    const seen = sameRevision ? (this.after?.seen ?? 0) : 0;
    let nextCursor: string | null = null;
    if (rows.length > this.limit) {
      const last = position(items[items.length - 1]);
      nextCursor = Buffer.from(
        JSON.stringify([
          filterKey(this.input, section),
          last.rank,
          last.at,
          last.key,
          seen + items.length,
          this.after?.revision ?? this.revision,
        ]),
      ).toString('base64url');
    }
    return {
      section,
      items,
      nextCursor,
      count: seen + rows.length,
      countExact: !nextCursor && sameRevision,
    };
  }
}
