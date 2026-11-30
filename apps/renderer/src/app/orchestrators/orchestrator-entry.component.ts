import { ChangeDetectionStrategy, Component, computed, DestroyRef, effect, inject, untracked } from '@angular/core';
import type { OrchestratorPage, OrchestratorSummary } from '@elevenex/shared';
import { ELEVENEX_BRIDGE } from '../backend/backend-client.service';
import { ButtonComponent, IconComponent } from '../ui';
import { WorkspaceStore } from '../workspace/workspace.store';
import { OrchestratorWindow } from './orchestrator-window';

@Component({
  selector: 'ex-orchestrator-entry', imports: [ButtonComponent, IconComponent], changeDetection: ChangeDetectionStrategy.OnPush,
  template: `<button exButton class="orchestrators" variant="ghost" size="sm" [disabled]="workspace.offline()" (click)="workspace.orchestratorsOpen.set(true)">
    <ex-icon name="agent" [size]="15" />Orchestrators
    @if (needsYou()) { <small>Needs you</small> }
    <ex-icon name="chevron-right" [size]="12" /></button>`,
  styles: `:host,button { width: 100%; } button { justify-content: flex-start; } ex-icon:last-child { margin-left: auto; }
    small { color: var(--attention); font-size: var(--text-caption-size); }`,
})
export class OrchestratorEntryComponent {
  protected readonly workspace = inject(WorkspaceStore);
  private readonly bridge = inject(ELEVENEX_BRIDGE);
  private readonly inbox = new OrchestratorWindow<OrchestratorPage<OrchestratorSummary>>();
  protected readonly needsYou = computed(() => !!this.inbox.value()?.items.length);
  constructor() {
    effect(() => {
      const scope = this.workspace.scopeId(), project = this.workspace.activeProject(), offline = this.workspace.offline();
      untracked(() => this.inbox.connect(scope && !offline ? scope + ':' + project : '', scope && !offline
        ? () => this.bridge.workspaceOrchestrators(scope, { projectId: project === 'all' ? null : Number(project), needsYou: true }) : undefined));
    });
    let seen = this.workspace.orchestratorInboxRevision();
    effect(() => {
      const revision = this.workspace.orchestratorInboxRevision();
      if (revision !== seen) { seen = revision; untracked(() => void this.inbox.refresh()); }
    });
    inject(DestroyRef).onDestroy(() => this.inbox.connect(''));
  }
}
