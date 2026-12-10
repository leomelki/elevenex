import type { LeadPlanEntry } from '@elevenex/shared';

export interface LeadToolTask {
  readonly id: number;
  readonly entry: LeadPlanEntry;
  readonly workspaceReady: boolean;
}

export const toolStageLabels: Readonly<Record<LeadPlanEntry['stage'], string>> = {
  planned: 'Planned', queued: 'Queued', starting: 'Starting', working: 'Working', reported: 'Reported',
  ready: 'Ready for review', failed: 'Failed', merged: 'Merged', closed: 'Closed', released: 'Released', cancelled: 'Cancelled',
};
