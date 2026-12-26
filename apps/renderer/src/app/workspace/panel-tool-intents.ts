import { DestroyRef, Injectable, inject } from '@angular/core';
import { Subject } from 'rxjs';
import type { TaskToolRequest } from '../tasks/navigation/task-tools';
import { BACKEND_API, ELEVENEX_BRIDGE } from '../backend/backend-client.service';
import { WorkspaceStore } from './workspace.store';
import { TaskToolPreviews } from './task-tool-previews';

export interface PanelToolIntent {
  readonly scopeId: string;
  readonly projectId: string;
  readonly taskId: number;
  readonly tool: TaskToolRequest['tool'];
  readonly path?: string;
  readonly tabId?: string;
}

/** Workspace-owned, synchronous navigation. Nothing is replayed after a machine changes. */
@Injectable()
export class PanelToolIntents {
  private readonly workspace = inject(WorkspaceStore);
  private readonly previews = new TaskToolPreviews(this.workspace, inject(ELEVENEX_BRIDGE), inject(BACKEND_API), inject(DestroyRef));
  readonly browserTasks = this.previews.browserTasks;
  readonly peek = this.previews.peek;
  private readonly bus = new Subject<PanelToolIntent>();
  readonly requests = this.bus.asObservable();

  constructor() { inject(DestroyRef).onDestroy(() => this.bus.complete()); }

  openTask(request: TaskToolRequest): void {
    const taskId = Number(request.taskId);
    const scopeId = this.workspace.scopeId();
    if (!scopeId || this.workspace.offline() || !Number.isSafeInteger(taskId) || taskId < 1) return;
    this.bus.next({ ...request, taskId, scopeId, projectId: this.workspace.activeProject() });
  }
}
