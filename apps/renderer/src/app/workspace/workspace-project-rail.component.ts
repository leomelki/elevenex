import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { LeadStore } from '../leads/lead.store';
import { ProjectRailComponent } from '../tasks';
import { WorkspaceStore } from './workspace.store';

@Component({
  selector: 'ex-workspace-project-rail',
  imports: [ProjectRailComponent],
  template: `<ex-project-rail [projects]="projects()" [activeId]="store.activeProject()" [all]="all()" (selectProject)="store.selectProject($event)" (addProject)="store.openNewProject($event)" />`,
  styles: `:host { display: block; height: 100%; }`,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class WorkspaceProjectRailComponent {
  protected readonly store = inject(WorkspaceStore);
  private readonly leads = inject(LeadStore, { optional: true });
  /** Open questions of leads wait for a person like a conversation that asks. */
  private readonly questions = computed(() => {
    const counts = new Map<string, number>();
    for (const card of this.leads?.questions() ?? []) counts.set(String(card.project), (counts.get(String(card.project)) ?? 0) + 1);
    return counts;
  });
  protected readonly projects = computed(() => {
    const questions = this.questions();
    return questions.size ? this.store.projects().map(project => questions.has(project.id) ? { ...project, attention: (project.attention ?? 0) + questions.get(project.id)! } : project) : this.store.projects();
  });
  protected readonly all = computed(() => {
    const all = this.store.allProjectActivity(), asked = this.leads?.questions().length ?? 0;
    return asked ? { ...all, attention: all.attention + asked } : all;
  });
}
