import {
  ChangeDetectionStrategy, Component, DestroyRef, ElementRef, afterRenderEffect, computed, inject, input,
  output, signal, untracked, viewChild, viewChildren,
} from '@angular/core';
import type { WorkSection } from '@elevenex/shared';
import { describeAge, formatAge } from '../../leads';
import { ProjectMarkComponent } from '../../tasks';
import {
  ButtonComponent, DropdownComponent, IconButtonComponent, IconComponent, ProgressLineComponent,
  SkeletonComponent, StatusGlyphComponent, TickerComponent, TooltipDirective,
} from '../../ui';
import { sectionTitles, type OverviewRow, type WorkspaceOverviewTarget } from './overview.models';
import { overviewRow } from './overview-rows';
import { WorkspaceOverviewStore } from './workspace-overview.store';

export type { WorkspaceOverviewTarget } from './overview.models';

@Component({
  selector: 'ex-workspace-overview',
  imports: [
    ButtonComponent, DropdownComponent, IconButtonComponent, IconComponent, ProgressLineComponent, ProjectMarkComponent,
    SkeletonComponent, StatusGlyphComponent, TickerComponent, TooltipDirective,
  ],
  templateUrl: './workspace-overview.component.html',
  styleUrl: './workspace-overview.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class WorkspaceOverviewComponent {
  readonly resumeLabel = input('');
  readonly busy = input(false);
  readonly error = input<string | null>(null);
  readonly resumeRequested = output<void>();
  readonly openRequested = output<WorkspaceOverviewTarget>();
  protected readonly store = inject(WorkspaceOverviewStore);
  protected readonly blocked = computed(() => this.busy() || this.store.offline());
  protected readonly formatAge = formatAge;
  protected readonly describeAge = describeAge;
  protected readonly sectionTitles = sectionTitles;
  protected readonly notice = signal('');
  protected readonly clipped = signal<HTMLElement | null>(null);
  protected readonly projectChoices = computed(() => {
    const projects = new Map(this.store.projects().map(p => [p.id, p.name]));
    for (const section of this.store.page()?.sections ?? [])
      for (const item of section.items) projects.set(String(item.destination.projectId), item.projectName);
    const selected = this.store.range().project;
    if (selected && !projects.has(String(selected.id))) projects.set(String(selected.id), selected.name);
    return [{ id: 'all', label: 'All projects' }, ...Array.from(projects, ([id, label]) => ({ id, label }))];
  });
  protected readonly filtering = computed(() => this.store.search().trim().length > 0);
  protected readonly sections = computed(() => {
    const scope = this.store.scope();
    if (!scope) return [];
    const marks = new Map(this.store.projects().map(p => [Number(p.id), p]));
    const expanded = !!this.store.range().section;
    return (this.store.page()?.sections ?? []).map(group => {
      const visible = expanded || this.filtering() ? group.items : group.items.slice(0, 4);
      return {
        id: group.section,
        count: group.count,
        exact: group.countExact,
        more: !expanded && (visible.length < group.items.length || !!group.nextCursor),
        next: !!group.nextCursor,
        rows: visible.map(item => overviewRow(item, scope, marks.get(item.destination.projectId), this.store.reviewAvailable())),
      };
    }).filter(group => expanded || group.more || group.rows.length);
  });
  protected readonly matchCount = computed(() => this.sections().reduce((sum, group) => sum + group.rows.length, 0));
  private readonly viewport = viewChild.required<ElementRef<HTMLElement>>('viewport');
  private readonly search = viewChild.required<ElementRef<HTMLInputElement>>('search');
  private readonly buttons = viewChildren<ElementRef<HTMLButtonElement>>('rowButton');
  private lastRow?: HTMLButtonElement;
  private firstRender = true;

  constructor() {
    // Restore once on entry. If a live update removes the focused row, use its neighbour.
    // Leaving for the sidebar, menus, or a text field always wins over a late refresh.
    afterRenderEffect(() => {
      const buttons = this.buttons();
      untracked(() => {
        const search = this.search().nativeElement;
        const document = search.ownerDocument;
        const position = this.store.position();
        if (this.firstRender) {
          this.firstRender = false;
          this.viewport().nativeElement.scrollTop = position.scrollTop;
        } else if (!this.lastRow || this.lastRow.isConnected || document.activeElement !== document.body) return;
        this.lastRow = undefined;
        if (search.closest('[inert], [hidden]')) return;
        const restored = position.key ? buttons.find(b => b.nativeElement.dataset['overviewKey'] === position.key)
          ?? buttons[Math.min(position.index ?? 0, buttons.length - 1)] : null;
        const target = restored?.nativeElement ?? search;
        target.focus({ preventScroll: true });
        if (restored) target.scrollIntoView?.({ block: 'nearest' });
      });
    });
    inject(DestroyRef).onDestroy(() => this.store.pointAtRows(false));
  }

  protected measure(text: HTMLElement): void {
    this.clipped.set(text.scrollWidth > text.clientWidth || text.scrollHeight > text.clientHeight ? text : null);
  }

  protected selectProject(id: string): void {
    const project = this.projectChoices().find(p => p.id === id);
    if (project) {
      this.viewport().nativeElement.scrollTop = 0;
      this.store.selectProject(id, project.label);
    }
  }

  protected retry(): void {
    this.search().nativeElement.focus();
    this.store.refresh();
  }

  protected rememberScroll(): void {
    const scrollTop = this.viewport().nativeElement.scrollTop;
    this.store.position.update(position => ({ ...position, scrollTop }));
  }

  protected filter(text: string): void {
    this.store.filter(text);
    this.viewport().nativeElement.scrollTop = 0;
    this.notice.set('');
    this.search().nativeElement.focus();
  }

  protected show(section?: WorkSection): void {
    this.viewport().nativeElement.scrollTop = 0;
    this.store.showSection(section);
    this.search().nativeElement.focus();
  }

  protected page(direction: -1 | 1): void {
    this.viewport().nativeElement.scrollTop = 0;
    this.store.pageBy(direction);
    this.search().nativeElement.focus();
  }

  protected focused(button: HTMLButtonElement): void {
    this.lastRow = button;
    this.store.position.set({
      key: button.dataset['overviewKey'],
      index: this.buttons().findIndex(row => row.nativeElement === button),
      scrollTop: this.viewport().nativeElement.scrollTop,
    });
  }

  protected open(row: OverviewRow, button: HTMLButtonElement): void {
    if (this.blocked()) return;
    this.focused(button);
    this.store.showUpdates();
    const latest = this.sections().flatMap(group => group.rows).find(item => item.key === row.key);
    if (!latest || latest.target.scopeId !== row.target.scopeId ||
      JSON.stringify(latest.target.destination) !== JSON.stringify(row.target.destination)) {
      this.notice.set('This item changed. Choose it again to open the latest version.');
      return;
    }
    this.notice.set('');
    this.openRequested.emit(row.target);
  }

  protected move(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const search = this.search().nativeElement;
    const buttons = this.buttons();
    const current = buttons.findIndex(row => row.nativeElement === event.target);
    if (event.target !== search && current < 0) return;
    if (event.key === 'Escape' && this.store.search()) {
      event.preventDefault();
      this.filter('');
      return;
    }
    let next: number;
    if (event.key === 'ArrowDown') next = Math.min(buttons.length - 1, current + 1);
    else if (event.key === 'ArrowUp' && current >= 0) next = current - 1;
    else if (event.key === 'Home' && current >= 0) next = 0;
    else if (event.key === 'End' && current >= 0) next = buttons.length - 1;
    else return;
    event.preventDefault();
    (buttons[next]?.nativeElement ?? search).focus();
  }
}
