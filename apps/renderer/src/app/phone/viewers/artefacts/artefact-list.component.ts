import { ChangeDetectionStrategy, Component, ElementRef, Injector, afterNextRender, computed, inject, input, output, resource, signal, viewChild } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import type { TaskArtefact, TaskArtefactFormat } from '@elevenex/shared';
import { IconComponent } from '../../../ui';
import { ViewerMemory } from '../viewer-memory';
import { ViewerSession } from '../viewer-session';
import { artefactPage } from './artefact-values';

const icons: Record<TaskArtefactFormat, string> = { image: 'eye', text: 'file', markdown: 'plan', chart: 'actions', html: 'globe' };
const formats: Record<TaskArtefactFormat, string> = { image: 'Image', text: 'Text', markdown: 'Markdown', chart: 'Chart', html: 'HTML' };

@Component({
  selector: 'ex-phone-artefact-list',
  imports: [IconComponent],
  templateUrl: './artefact-list.component.html',
  styleUrl: './artefact-list.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ArtefactListComponent {
  readonly versions = input<TaskArtefact>();
  readonly opened = output<TaskArtefact>();
  private readonly session = inject(ViewerSession);
  private readonly place = inject(ViewerMemory).visit(this.session.hub);
  private readonly injector = inject(Injector);
  private readonly heading = viewChild.required<ElementRef<HTMLElement>>('heading');
  private readonly cursor = signal(this.place.page);
  protected readonly old = computed(() => this.cursor() !== undefined);
  protected readonly collapsed = signal(new Set(this.place.collapsed));
  protected readonly changed = signal(false);
  protected readonly icons = icons;
  protected readonly formats = formats;
  protected readonly page = resource({
    params: () => ({ id: this.versions()?.id, after: this.cursor() }),
    loader: ({ params, abortSignal }) => this.session.read({
      kind: 'artefacts', id: params.id, versions: !!params.id, after: params.after,
    }, value => artefactPage(value, this.session.target.taskId, params.id, params.after), abortSignal),
  });
  protected readonly groups = computed(() => {
    const reply = this.page.value();
    if (!reply?.ok) return [];
    const folders = new Map<string, { key: string; title: string; items: TaskArtefact[] }>();
    for (const item of reply.value.items) {
      const path = this.versions() ? [] : item.folder;
      const key = path.length ? JSON.stringify(path) : '';
      const group = folders.get(key) ?? { key, title: path.join(' / '), items: [] };
      group.items.push(item);
      folders.set(key, group);
    }
    return [...folders.values()].sort((a, b) => Number(!!a.key) - Number(!!b.key));
  });

  constructor() {
    this.session.hub.store.leadChanges.pipe(takeUntilDestroyed()).subscribe(change => {
      if (change.reset || change.artefacts.includes(this.session.target.taskId)) this.changed.set(true);
    });
  }

  protected toggle(key: string): void {
    const next = new Set(this.collapsed());
    if (!next.delete(key)) next.add(key);
    this.collapsed.set(next);
    this.place.collapsed = [...next];
  }

  protected move(direction: 'latest' | 'previous' | 'older'): void {
    const previous = [...this.place.previous ?? []];
    if (direction === 'older') {
      const reply = this.page.value();
      if (!reply?.ok || !reply.value.next) return;
      previous.push(this.cursor());
      this.place.page = reply.value.next;
    } else {
      this.place.page = direction === 'previous' ? previous.pop() : undefined;
      if (!this.place.page) previous.length = 0;
    }
    this.place.previous = previous.slice(-24);
    this.place.collapsed = [];
    this.collapsed.set(new Set());
    this.changed.set(false);
    if (this.cursor() === this.place.page) this.page.reload();
    else this.cursor.set(this.place.page);
    afterNextRender(() => {
      const heading = this.heading().nativeElement;
      heading.focus({ preventScroll: true });
      heading.scrollIntoView({ block: 'start', inline: 'nearest' });
    }, { injector: this.injector });
  }

  private readonly date = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  protected when(timestamp: string): string { return this.date.format(new Date(timestamp)); }
}
