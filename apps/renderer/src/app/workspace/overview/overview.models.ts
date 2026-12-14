import type { WorkDestination, WorkOverviewRow, WorkOverviewSection, WorkSection } from '@elevenex/shared';
import type { ProjectMark } from '../../tasks';
import type { Status } from '../../ui';

/** Navigation-only fallback records don't always have repository metadata. */
export type OverviewItem = Omit<WorkOverviewRow, 'repoId' | 'repoName'> & { readonly repoName?: string };
export type OverviewSection = Omit<WorkOverviewSection, 'items'> & { readonly items: readonly OverviewItem[] };

/** A click is a request to reveal existing work. The shell checks the scope and resolves the destination. */
export interface WorkspaceOverviewTarget {
  readonly scopeId: string;
  readonly destination: WorkDestination;
}

export const sectionTitles: Readonly<Record<WorkSection, string>> = {
  attention: 'Needs you',
  results: 'Results',
  progress: 'In progress',
  recent: 'Recent',
};

export interface OverviewRow {
  readonly key: string;
  readonly target: WorkspaceOverviewTarget;
  readonly project: ProjectMark;
  readonly title: string;
  readonly context: string;
  readonly action: string;
  readonly signal: Status | null;
  readonly state: string;
  readonly progress: { readonly done: number; readonly total: number } | null;
  readonly at: number | null;
}
