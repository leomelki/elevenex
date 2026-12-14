import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { ProjectRailComponent } from '../tasks';
import { WorkspacePanelHistory } from './workspace-panel-history';
import { WorkspaceStore } from './workspace.store';

@Component({
  selector: 'ex-workspace-project-rail',
  imports: [ProjectRailComponent],
  template: `<ex-project-rail [projects]="store.projects()" [activeId]="store.activeProject()" [all]="store.allProjectActivity()" (selectProject)="select($event)" (addProject)="store.openNewProject($event)" />`,
  styles: `:host { display: block; height: 100%; }`,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class WorkspaceProjectRailComponent {
  protected readonly store = inject(WorkspaceStore);
  private readonly history = inject(WorkspacePanelHistory, { optional: true });

  protected select(id: string): void {
    if (this.history) this.history.selectProject(id);
    else void this.store.selectProject(id);
  }
}
