import { DatePipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, inject, output } from '@angular/core';
import type { InboxOutcome } from '@elevenex/shared';
import type { Project } from '../tasks';
import { ButtonComponent, DropdownComponent, IconComponent, KbdComponent, SkeletonComponent, TickerComponent, TooltipDirective } from '../ui';
import { InboxLinePipe, ownerLabel } from './inbox-labels';
import { InboxMarkComponent, InboxStatusComponent } from './inbox-marks';
import { InboxStore } from './inbox.store';

@Component({
  selector: 'ex-inbox-sidebar',
  imports: [DatePipe, ButtonComponent, DropdownComponent, IconComponent, InboxMarkComponent, InboxStatusComponent, InboxLinePipe, KbdComponent,
    SkeletonComponent, TickerComponent, TooltipDirective],
  templateUrl: './inbox-sidebar.component.html',
  styleUrl: './inbox-sidebar.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class InboxSidebarComponent {
  readonly workspaceRequested = output<void>();
  readonly selected = output<void>();
  protected readonly store = inject(InboxStore);
  protected readonly ownerLabel = ownerLabel;
  protected readonly options = computed(() => [{ id: 'all', label: 'All projects' },
    ...this.store.projects().map(project => ({ id: project.id, label: project.name }))]);
  protected readonly projects = computed(() => new Map(this.store.projects().map(project => [Number(project.id), project])));
  protected readonly groups = computed(() => {
    const groups = new Map<number, { project: Project; rows: InboxOutcome[] }>();
    const currentProject = this.store.projectId();
    if (currentProject) {
      const project = this.projects().get(currentProject);
      if (project) groups.set(currentProject, { project, rows: [] });
    }
    for (const row of this.store.work().items) {
      if (!row.projectId || row.role === 'main') continue;
      const project = this.projects().get(row.projectId) ?? { id: String(row.projectId), name: row.project };
      if (!groups.has(row.projectId)) groups.set(row.projectId, { project, rows: [] });
      groups.get(row.projectId)!.rows.push(row);
    }
    return [...groups.values()];
  });
  protected readonly queues = computed(() => {
    const { items, attention, ready } = this.store.attention();
    const needsInput = (row: InboxOutcome) => !!row.decisions || row.state === 'recovery';
    return [
      { title: 'Needs you', count: attention, rows: items.filter(needsInput) },
      { title: 'Ready to review', count: ready, rows: items.filter(row => !needsInput(row)) },
    ];
  });
  protected readonly pinned = computed(() => this.store.attention().items.some(row => row.id === this.store.selectedId()));
  protected filter(id: string): void { this.store.filter(id === 'all' ? undefined : Number(id)); }
}
