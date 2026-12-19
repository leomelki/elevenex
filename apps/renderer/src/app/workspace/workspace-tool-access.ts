import { Injectable, computed, inject, linkedSignal } from '@angular/core';
import type { CodeTarget } from '@elevenex/shared';
import type { PanelPlace, PanelTool } from '../workbench/panel-navigation';
import type { PanelToolIntent } from './panel-tool-intents';
import { WorkspacePanelNavigation } from './workspace-panel-navigation';
import { WorkspaceStore } from './workspace.store';

interface ToolDetail {
  readonly comparison?: 'branch';
  readonly path?: string;
  readonly tabId?: string;
  readonly returnId?: string;
  readonly terminalId?: number;
}

/** One-shot resource links and review context never carry across places or backend leases. */
@Injectable()
export class WorkspaceToolAccess {
  readonly nav = inject(WorkspacePanelNavigation);
  private readonly workspace = inject(WorkspaceStore);
  private readonly identity = computed(() => JSON.stringify([this.workspace.scopeId(), this.workspace.activeProject(),
    this.nav.contextKey(), this.nav.taskId(), this.nav.tool()]));
  readonly detail = linkedSignal<string, ToolDetail>({ source: this.identity, computation: () => ({}) });
  readonly target = computed<CodeTarget | null>(() => {
    const task = this.nav.task(), scopeId = this.workspace.scopeId();
    return task && scopeId ? { scopeId, taskId: task.id } : null;
  }, { equal: (a, b) => a?.scopeId === b?.scopeId && a?.taskId === b?.taskId });
  readonly chat = computed(() => this.nav.chatMatches() ? this.workspace.selected() : null);
  readonly tabLink = computed(() => {
    const target = this.target(), tabId = this.detail().tabId;
    const returnId = this.detail().returnId;
    return target && tabId ? { ...target, tabId, ...(returnId ? { returnId } : {}) } : null;
  });
  readonly appLink = computed(() => this.match(this.workspace.appLink()));
  consumeApp(link: CodeTarget & { readonly runId: string }): void {
    if (link === this.workspace.appLink()) this.workspace.appLink.set(null);
  }
  readonly terminalLink = computed(() => {
    const target = this.target(), terminalId = this.detail().terminalId;
    return target && terminalId ? { ...target, terminalId } : this.match(this.workspace.terminalLink());
  });
  private match<T extends CodeTarget>(link: T | null): T | null {
    const target = this.target();
    return link && target?.scopeId === link.scopeId && target.taskId === link.taskId ? link : null;
  }
  consumeTerminal(): void {
    if (this.detail().terminalId !== undefined) this.detail.update(value => ({ ...value, terminalId: undefined }));
    else this.workspace.terminalLink.set(null);
  }
  consumeTab(): void { this.detail.update(value => ({ ...value, tabId: undefined, returnId: undefined })); }
  visit(place: PanelPlace, detail: ToolDetail = {}): void {
    this.nav.visit(place);
    this.detail.set(detail);
  }
  tool(tool: PanelTool): void {
    this.visit({ taskId: this.nav.taskId(), tool });
  }
  selectTarget(taskId: number | null): void {
    if (!this.nav.targets().some(row => row.id === taskId)) return;
    this.visit({ taskId, tool: this.nav.tool() });
  }
  openIntent(intent: PanelToolIntent): void {
    if (intent.scopeId !== this.workspace.scopeId() || intent.projectId !== this.workspace.activeProject()) return;
    const { taskId, tool } = intent;
    this.visit({ taskId, tool }, {
      comparison: tool === 'changes' ? 'branch' : undefined, path: intent.path,
      tabId: tool === 'browser' ? intent.tabId : undefined,
    });
  }
}
