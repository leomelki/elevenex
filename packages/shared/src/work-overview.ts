import type { LeadDecision } from './leads';
import type { WorkspaceAppearance } from './workspace';
import { bool, choice, integer, list, nullable, optional, record, string } from './lead-contract-values';

export const WORK_SECTIONS = ['attention', 'results', 'progress', 'recent'] as const;
export type WorkSection = typeof WORK_SECTIONS[number];
export const WORK_SIGNALS = [
  'decision', 'permission', 'question', 'attention', 'failed', 'stuck', 'unread', 'review',
  'completed', 'running', 'preparing', 'queued', 'paused', 'idle',
] as const;
export type WorkSignal = typeof WORK_SIGNALS[number];

/** Omit section for all four first pages. A cursor belongs to one section and filter. */
export interface WorkOverviewQuery {
  readonly includeLeads: boolean;
  readonly projectId?: number | null;
  readonly section?: WorkSection;
  readonly cursor?: string;
  /** Per section, defaults to 12, maximum 40. */
  readonly limit?: number;
  /** Literal name search across the machine, up to 100 characters. */
  readonly query?: string;
}

/** Destinations only reveal existing resources in the scope that supplied the page. */
export type WorkDestination =
  | { readonly kind: 'decision'; readonly projectId: number; readonly leadId: number; readonly decisionId: number; readonly version: number }
  | { readonly kind: 'task'; readonly projectId: number; readonly taskId: number; readonly sessionId: number | null; readonly actionable: boolean }
  | { readonly kind: 'lead'; readonly projectId: number; readonly leadId: number; readonly rootId?: number; readonly messageId?: number; readonly taskId?: number };

export interface WorkOverviewRow {
  readonly key: string;
  readonly destination: WorkDestination;
  readonly projectName: string;
  readonly repoId: number;
  readonly repoName: string;
  readonly appearance?: Omit<WorkspaceAppearance, 'image'>;
  readonly title: string;
  readonly taskName?: string;
  readonly leadTitle?: string;
  readonly signal: WorkSignal;
  readonly text: string | null;
  readonly at: string | null;
  readonly unread: boolean;
  readonly working: boolean;
  readonly blocking?: boolean;
  readonly decisionKind?: LeadDecision['kind'];
  readonly progress?: { readonly done: number; readonly ready: number; readonly working: number; readonly total: number };
  readonly goalCompletedAt?: string;
}

export interface WorkOverviewSection {
  readonly section: WorkSection;
  readonly items: readonly WorkOverviewRow[];
  /** A lower bound unless countExact is true. Use nextCursor to page. */
  readonly count: number;
  readonly countExact: boolean;
  readonly nextCursor: string | null;
}

export interface WorkOverviewPage {
  readonly revision: number;
  readonly asOf: string;
  readonly sections: readonly WorkOverviewSection[];
}

const queryFields = record({
  includeLeads: bool, projectId: optional(nullable(integer(1))),
  section: optional(choice(...WORK_SECTIONS)), cursor: optional(string(512, 1)),
  limit: optional(integer(1, 40)), query: optional(string(100)),
});

export function readWorkOverviewQuery(raw: unknown): WorkOverviewQuery {
  const value = queryFields(raw);
  if ((value.cursor && (!value.section || !/^[a-zA-Z0-9_-]+$/.test(value.cursor))) ||
      value.query?.includes('\0')) throw new TypeError('Invalid work filter.');
  return { ...value, query: value.query?.trim() || undefined };
}

const id = integer(1);
const count = integer(0);
const timestamp = (raw: unknown) => {
  const value = string(64, 1)(raw);
  if (!Number.isFinite(Date.parse(value))) throw new TypeError('Invalid work timestamp.');
  return value;
};
const decision = record({ kind: choice('decision'), projectId: id, leadId: id, decisionId: id, version: count });
const task = record({ kind: choice('task'), projectId: id, taskId: id, sessionId: nullable(id), actionable: bool });
const lead = record({ kind: choice('lead'), projectId: id, leadId: id, rootId: optional(id), messageId: optional(id), taskId: optional(id) });
function destination(raw: unknown): WorkDestination {
  const { kind } = record({ kind: choice('decision', 'task', 'lead') })(raw);
  if (kind === 'decision') return decision(raw);
  if (kind === 'task') return task(raw);
  return lead(raw);
}
export const readWorkAppearance = record({
  look: optional(choice('letters', 'emoji', 'icon')),
  hue: optional(choice('ocean', 'pine', 'plum', 'rust', 'steel', 'rose')),
  emoji: optional(string(64)), icon: optional(string(64)),
});
const row = record({
  key: string(64, 1), destination, projectName: string(200, 1), repoId: id, repoName: string(256, 1),
  appearance: optional(readWorkAppearance), title: string(300, 1), taskName: optional(string(300)),
  leadTitle: optional(string(200)), signal: choice(...WORK_SIGNALS), text: nullable(string(300)),
  at: nullable(timestamp), unread: bool, working: bool, blocking: optional(bool),
  decisionKind: optional(choice('question', 'approval', 'plan', 'stuck')),
  progress: optional(record({ done: count, ready: count, working: count, total: count })),
  goalCompletedAt: optional(timestamp),
});

/** Reconstruct known public fields, so extensions never forward private metadata. */
export const readWorkOverviewPage: (raw: unknown) => WorkOverviewPage = record({
  revision: count, asOf: timestamp,
  sections: list(record({
    section: choice(...WORK_SECTIONS), items: list(row, 40), count, countExact: bool,
    nextCursor: nullable(string(512, 1)),
  }), 4),
});
