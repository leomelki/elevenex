/** A panel destination belongs to the current workspace. A null task means no task is selected. */
export interface PanelPlace {
  readonly taskId: number | null;
  readonly tool: PanelTool;
}

export type PanelTool = 'changes' | 'browser' | 'terminal' | 'code' | 'artefacts' | 'apps' | 'progress';
export type PanelBadgeTone = 'running' | 'review' | 'attention' | 'danger';

export interface PanelTarget {
  readonly id: number | null;
  readonly label: string;
  readonly detail?: string;
  readonly harness?: string;
  readonly mark?: string;
  readonly tone?: PanelBadgeTone | 'done';
  /** Omit to use the available workspace tools. An empty list means no tools are available. */
  readonly tools?: readonly PanelTool[];
}

export interface PanelToolItem {
  readonly id: PanelTool;
  readonly label: string;
  readonly icon: string;
  readonly badge?: { readonly label: string; readonly count?: number; readonly tone?: PanelBadgeTone };
}

export const PANEL_TOOLS: readonly PanelToolItem[] = [
  { id: 'changes', label: 'Changes', icon: 'changes' },
  { id: 'browser', label: 'Browser', icon: 'globe' },
  { id: 'terminal', label: 'Terminal', icon: 'terminal' },
  { id: 'code', label: 'Code', icon: 'code' },
  { id: 'artefacts', label: 'Artefacts', icon: 'layers' },
  { id: 'apps', label: 'Apps', icon: 'window' },
  { id: 'progress', label: 'Progress', icon: 'plan' },
];

export interface PanelCommandAction {
  readonly id: string;
  readonly label: string;
  readonly icon: string;
  readonly detail?: string;
  readonly shortcut?: string;
}

export type PanelTaskSearch = (text: string, signal: AbortSignal) => Promise<readonly PanelTarget[]>;

const targetStates = { running: 'Working', review: 'Ready for review', attention: 'Needs you', danger: 'Failed', done: 'Done' } as const;
export function panelTargetLabel(target: PanelTarget): string {
  const state = target.tone ? targetStates[target.tone] : undefined;
  return [target.label, state, target.detail === state ? undefined : target.detail].filter(Boolean).join(', ');
}
