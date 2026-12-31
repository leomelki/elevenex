import { DOCUMENT } from '@angular/common';
import {
  ChangeDetectionStrategy, Component, DestroyRef, ElementRef, afterRenderEffect, computed, inject, input,
  resource, signal, viewChild,
} from '@angular/core';
import {
  markdownArtefactSections, taskArtefactLink, type TaskArtefact, type TaskArtefactAddress,
} from '@elevenex/shared';
import { readChartPart } from '../../../artefacts';
import { MarkdownComponent } from '../../../conversation';
import { IconComponent } from '../../../ui';
import type { ViewerRoute } from '../../navigation/phone-route';
import { ViewerMemory } from '../viewer-memory';
import { ViewerSession } from '../viewer-session';
import { ArtefactImageComponent } from './artefact-image.component';
import { ArtefactListComponent } from './artefact-list.component';
import { artefactDocument } from './artefact-values';
import { highlight, inspectHtml } from './html-reading';
import { PhoneChartComponent } from './phone-chart.component';

type Menu = 'versions' | 'contents' | null;
type Route = Extract<ViewerRoute, { screen: 'artefacts' }>;

@Component({
  selector: 'ex-phone-artefacts',
  providers: [ViewerSession],
  imports: [ArtefactImageComponent, ArtefactListComponent, PhoneChartComponent, IconComponent, MarkdownComponent],
  templateUrl: './artefacts.component.html',
  styleUrl: './artefacts.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ArtefactsComponent {
  readonly route = input.required<Route>();
  private readonly session = inject(ViewerSession);
  protected readonly hub = this.session.hub;
  private readonly place = inject(ViewerMemory).visit(this.hub);
  private readonly article = viewChild<ElementRef<HTMLElement>>('article');
  private readonly mark = viewChild<ElementRef<HTMLElement>>('mark');
  private readonly manualField = viewChild<ElementRef<HTMLTextAreaElement>>('fallback');
  protected readonly data = resource({
    params: () => {
      const { id, taskId, revision, part, page } = this.route();
      return id ? { id, taskId, revision, part, page } : undefined;
    },
    loader: ({ params, abortSignal }) => this.session.read({
      kind: 'artefacts', id: params.id, revision: params.revision,
    }, value => artefactDocument(value, params), abortSignal, 8 * 1024 * 1024),
  });
  protected readonly body = computed(() => {
    const reply = this.data.value();
    return reply?.ok ? reply.value : null;
  });
  protected readonly menu = signal<Menu>(null);
  protected readonly source = signal(!!this.place.source);
  private readonly chosen = signal<string | null | undefined>(this.place.part);
  protected readonly part = computed(() => {
    const chosen = this.chosen();
    return chosen === undefined ? this.route().part ?? null : chosen;
  });
  protected readonly sections = computed(() => {
    const body = this.body();
    if (body?.artefact.format !== 'markdown') return [];
    const sections = markdownArtefactSections(body.content);
    // The title already heads the reader. Preserve the first section's anchor and the exact source for copying.
    const first = sections[0], title = '# ' + body.artefact.title + '\n';
    if (!first?.text.startsWith(title) || !first.text.slice(title.length).trim()) return sections;
    return [{ ...first, text: first.text.slice(title.length).trimStart() }, ...sections.slice(1)];
  });
  protected readonly html = computed(() => {
    const body = this.body();
    return body?.artefact.format === 'html' ? inspectHtml(body.content, this.part() ?? undefined) : null;
  });
  protected readonly reading = computed(() => {
    const html = this.html();
    if (!html || !html.text || this.source()) return highlight(this.body()?.content ?? '', html?.anchor?.source, html?.anchor?.tagEnd);
    return highlight(html.text, html.anchor?.reading);
  });
  protected readonly missingPart = computed(() => {
    const body = this.body(), part = this.part();
    if (!body || !part) return false;
    if (body.chart) {
      const point = readChartPart(part);
      return !point || point.series >= body.chart.series.length || point.label !== null && point.label >= body.chart.labels.length;
    }
    if (body.artefact.format === 'html') return !this.html()?.anchor;
    return !this.sections().some(section => section.part?.id === part);
  });
  protected readonly image = signal<string | null>(null);
  protected readonly picture = computed(() => this.body()?.images.find(file => file.path === this.image()));
  protected readonly copied = signal<string | null>(null);
  protected readonly feedback = signal('');
  protected readonly manual = signal('');
  protected readonly selection = signal('');
  private readonly reveal = signal(0);
  private copiedTimer?: ReturnType<typeof setTimeout>;
  private copyAttempt = 0;

  constructor() {
    const document = inject(DOCUMENT);
    const route = this.hub.nav.route();
    if (route.screen === 'artefacts' && route.part && this.hub.nav.motion() === 'push') {
      // Following an explicit proof or chat link takes precedence over a previous visit's selection.
      this.chosen.set(this.place.part = undefined);
      this.reveal.set(1);
    }
    const selection = () => {
      const selected = document.getSelection(), article = this.article()?.nativeElement;
      if (!article || !this.session.current()) return;
      this.selection.set(selected && !selected.isCollapsed && article.contains(selected.anchorNode) && article.contains(selected.focusNode)
        ? selected.toString().slice(0, 512 * 1024) : '');
    };
    document.addEventListener('selectionchange', selection);
    inject(DestroyRef).onDestroy(() => {
      document.removeEventListener('selectionchange', selection);
      clearTimeout(this.copiedTimer);
    });
    afterRenderEffect(() => {
      const field = this.manualField()?.nativeElement;
      if (field && this.session.current()) {
        field.focus({ preventScroll: true });
        field.select();
        field.scrollIntoView?.({ block: 'nearest' });
      }
    });
    afterRenderEffect(() => {
      const part = this.part(), article = this.article()?.nativeElement, mark = this.mark()?.nativeElement;
      this.source();
      if (!article || !part || this.missingPart() || !this.session.current()) return;
      if (!this.reveal() && this.hub.nav.position(this.hub.nav.key())) return;
      const section = mark ?? article.querySelector<HTMLElement>('[data-current]');
      section?.scrollIntoView?.({ block: 'center', inline: 'nearest' });
    });
  }

  protected open(item: TaskArtefact, page?: string): void {
    this.menu.set(null);
    const { taskId, id, revision } = item;
    this.hub.nav.open({ screen: 'artefacts', taskId, id, revision, page });
  }

  protected toggle(menu: Menu): void {
    this.menu.update(value => value === menu ? null : menu);
  }

  protected openSection(part: string): void {
    const body = this.body(), page = this.route().page;
    if (body && page && page !== body.pages[0]) {
      // Published bundle sections name elements on the entry page only.
      const { taskId, id, revision } = body.artefact;
      this.hub.nav.open({ screen: 'artefacts', taskId, id, revision, part });
    } else this.choose(part);
  }

  protected choose(part: string | null): void {
    this.chosen.set(this.place.part = part);
    this.menu.set(null);
    this.image.set(null);
    this.reveal.update(n => n + 1);
  }

  protected toggleSource(): void {
    this.source.set(this.place.source = !this.source());
    this.reveal.update(n => n + 1);
  }

  protected reference(): string {
    const metadata = this.body()!.artefact;
    const exact: TaskArtefactAddress = { taskId: metadata.taskId, id: metadata.id, revision: metadata.revision,
      page: this.route().page, part: this.part() ?? undefined };
    return taskArtefactLink(exact);
  }

  protected async copy(text: string, label: string, code = false): Promise<void> {
    if (!this.session.current()) return;
    const attempt = ++this.copyAttempt;
    clearTimeout(this.copiedTimer);
    this.manual.set('');
    this.feedback.set('');
    this.copied.set(null);
    try {
      await navigator.clipboard.writeText(text);
      if (attempt !== this.copyAttempt || !this.session.current()) return;
      this.feedback.set(label);
      if (code) this.copied.set(text);
      this.copiedTimer = setTimeout(() => { this.feedback.set(''); this.copied.set(null); }, 2000);
    } catch {
      if (attempt !== this.copyAttempt || !this.session.current()) return;
      this.manual.set(text);
    }
  }
}
