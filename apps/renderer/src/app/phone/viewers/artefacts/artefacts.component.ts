import { DOCUMENT } from '@angular/common';
import {
  ChangeDetectionStrategy, Component, DestroyRef, ElementRef, afterRenderEffect, computed, inject, input,
  resource, signal, viewChild,
} from '@angular/core';
import {
  isTaskArtefactPart, markdownArtefactSections, taskArtefactLink, taskArtefactMarkdownLink, type TaskArtefact, type TaskArtefactAddress,
} from '@elevenex/shared';
import { readChartPart } from '../../../artefacts';
import { MarkdownComponent } from '../../../conversation';
import { IconComponent } from '../../../ui';
import { ReferenceChoiceComponent, ReferenceVisit } from '../../context/reference-choice.component';
import { promptText } from '../../context/reference-text';
import { routePath, type ViewerRoute } from '../../navigation/phone-route';
import { ViewerMemory, type ViewerPlace } from '../viewer-memory';
import { ViewerSession } from '../viewer-session';
import { SaveToFilesComponent } from '../save-to-files.component';
import { ArtefactImageComponent } from './artefact-image.component';
import { ArtefactListComponent } from './artefact-list.component';
import { artefactDocument } from './artefact-values';
import { highlight, inspectHtml, type ReportLink } from './html-reading';
import { PhoneChartComponent } from './phone-chart.component';
import { ReportReaderComponent, type ReportPosition } from './report-reader.component';

type Menu = 'versions' | 'contents' | null;
type Route = Extract<ViewerRoute, { screen: 'artefacts' }>;

@Component({
  selector: 'ex-phone-artefacts',
  providers: [ViewerSession],
  imports: [SaveToFilesComponent, ReferenceChoiceComponent, ArtefactImageComponent, ArtefactListComponent, PhoneChartComponent, IconComponent, MarkdownComponent, ReportReaderComponent],
  templateUrl: './artefacts.component.html',
  styleUrl: './artefacts.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ArtefactsComponent {
  readonly route = input.required<Route>();
  private readonly session = inject(ViewerSession);
  protected readonly hub = this.session.hub;
  private readonly memory = inject(ViewerMemory);
  private readonly place: ViewerPlace & { report?: ReportPosition } = this.memory.visit(this.hub);
  private readonly returning = this.hub.nav.motion() === 'back' || this.hub.nav.motion() === 'tab';
  private readonly article = viewChild<ElementRef<HTMLElement>>('article');
  private readonly mark = viewChild<ElementRef<HTMLElement>>('mark');
  private readonly manualField = viewChild<ElementRef<HTMLTextAreaElement>>('fallback');
  protected readonly data = resource({
    params: () => {
      const { id, taskId, revision, part, page } = this.route();
      return id ? { id, taskId, revision: revision ?? (this.returning ? this.place.report?.revision : undefined), part, page } : undefined;
    },
    loader: async ({ params, abortSignal }) => {
      const reply = await this.session.read({
        kind: 'artefacts', id: params.id, revision: params.revision,
      }, value => artefactDocument(value, params), abortSignal, 8 * 1024 * 1024);
      if (reply.ok && this.session.current() && !abortSignal.aborted) {
        const { revision } = reply.value.artefact;
        if (this.place.report && this.place.report.revision !== revision) {
          this.place.report = undefined;
          this.chosen.set(this.place.part = undefined);
        }
        this.place.report ??= { revision, steps: new Map(), disclosures: new Map() };
      }
      return reply;
    },
  });
  protected readonly body = computed(() => {
    const reply = this.data.value();
    return reply?.ok ? reply.value : null;
  });
  protected readonly references = new ReferenceVisit();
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
    return body?.artefact.format === 'html' ? inspectHtml(body.content, undefined, body, this.route().page) : null;
  });
  protected readonly active = computed(() => this.html()?.anchors.get(this.part() ?? ''));
  protected readonly position = computed(() => this.html() && this.place.report);
  protected readonly reading = computed(() => {
    const html = this.html();
    if (html?.readable && !this.source()) return highlight(html.text);
    return highlight(this.body()?.content ?? '', this.active()?.source, this.active()?.tagEnd);
  });
  protected readonly missingPart = computed(() => {
    const body = this.body(), part = this.part();
    if (!body || !part) return false;
    if (body.chart) {
      const point = readChartPart(part);
      return !point || point.series >= body.chart.series.length || point.label !== null && point.label >= body.chart.labels.length;
    }
    if (body.artefact.format === 'html') return !this.active();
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
  private stepping = false;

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
      const reveal = this.reveal();
      if (this.stepping) { this.stepping = false; return; }
      if (!article || !part || this.missingPart() || !this.session.current()) return;
      if (!reveal && this.hub.nav.position(this.hub.nav.key())) return;
      const section = mark ?? article.querySelector<HTMLElement>('[data-current]');
      if (reveal && this.html() && !this.source()) section?.focus({ preventScroll: true });
      section?.scrollIntoView?.({ block: 'center', inline: 'nearest' });
    });
  }

  protected open(item: TaskArtefact, page?: string, part?: string): void {
    if (!this.session.current()) return;
    this.menu.set(null);
    const { taskId, id, revision } = item;
    const route: Route = { screen: 'artefacts', taskId, id, revision, page, part };
    if (routePath(route) === this.hub.nav.key()) {
      this.choose(part ?? null);
      return;
    }
    if (page || part) this.memory.visit(this.hub, routePath(route)).source = this.source();
    this.hub.nav.open(route);
  }

  protected follow(link: ReportLink): void {
    const body = this.body();
    if (!body || !this.session.current()) return;
    if (link.page && !body.pages.includes(link.page)) return;
    this.open(body.artefact, link.page ?? this.route().page, link.part);
  }

  protected step(part: string | null): void {
    if (!this.session.current() || part === this.part()) return;
    this.stepping = true;
    this.chosen.set(this.place.part = part);
  }

  protected toggle(menu: Menu): void {
    this.menu.update(value => value === menu ? null : menu);
  }

  protected openSection(part: string): void {
    const body = this.body(), page = this.route().page;
    if (body && page && page !== body.pages[0]) {
      // Published bundle sections name elements on the entry page only.
      this.open(body.artefact, undefined, part);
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

  protected ask(button: HTMLButtonElement): void {
    const body = this.body(), part = this.part() ?? undefined, route = this.route();
    if (!body || !this.session.current() || this.hub.nav.route() !== route || this.missingPart() ||
        this.menu() || this.picture() || part !== undefined && !isTaskArtefactPart(part)) return;
    const { artefact, chart } = body;
    if (artefact.taskId !== route.taskId || artefact.id !== route.id ||
        route.revision !== undefined && artefact.revision !== route.revision) return;
    const point = chart && part && readChartPart(part);
    const label = artefact.parts.find(item => item.id === part)?.label ??
      (point && point.label !== null ? chart?.series[point.series]?.label + ' · ' + chart?.labels[point.label] : part);
    const title = promptText(label ? artefact.title + ' — ' + label : artefact.title);
    const reference = taskArtefactMarkdownLink({ ...artefact, part, page: route.page }, title);
    const quote = promptText(this.selection().slice(0, 320).replace(/[\uD800-\uDBFF]$/, '')).replace(/[\p{Cc}\s]+/gu, ' ').trim();
    this.references.open({ kind: 'report', reference, excerpt: quote ? '> ' + quote : undefined }, button);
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
