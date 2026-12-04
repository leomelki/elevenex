import { _IdGenerator } from '@angular/cdk/a11y';
import { CdkMenu, CdkMenuItem, CdkMenuTrigger } from '@angular/cdk/menu';
import { NgTemplateOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  afterRenderEffect,
  computed,
  inject,
  input,
  output,
  signal,
  viewChild,
  viewChildren,
} from '@angular/core';
import type { TaskArtefact, TaskArtefactAddress, TaskArtefactView } from '@elevenex/shared';
import {
  ButtonComponent,
  DropdownComponent,
  DropdownItemComponent,
  DropdownMenuComponent,
  DropdownRadioComponent,
  IconButtonComponent,
  IconComponent,
  ProgressLineComponent,
  SkeletonComponent,
  TooltipDirective,
  type DropdownOption,
} from '../ui';
import { ArtefactChartComponent } from './artefact-chart.component';
import { ArtefactFormatMarkComponent } from './artefact-format-mark.component';
import { ArtefactFrameComponent, type ArtefactFrameStatus } from './artefact-frame.component';
import { ArtefactMarkdownComponent } from './artefact-markdown.component';
import {
  ARTEFACT_FORMAT_LABELS,
  ARTEFACT_ZOOM_MAX,
  ARTEFACT_ZOOM_MIN,
  artefactKey,
  artefactPartLabel,
  artefactVersionLabel,
  artefactVersionOrdinal,
  boundQuote,
  clampZoom,
  formatArtefactBytes,
  formatArtefactFullTime,
  formatArtefactTime,
  groupArtefacts,
  readChartPart,
  safeArtefactFrameUrl,
  safeArtefactImageUrl,
  sameArtefact,
  stepZoom,
  viewMatches,
  type ArtefactReference,
} from './artefact-model';
import { ArtefactOutlineComponent, type ArtefactOutlineChoice } from './artefact-outline.component';

/** Zoom is remembered per artefact for this many artefacts. */
const ZOOM_MEMORY = 50;

interface HeldReference extends ArtefactReference {
  /** The document the selection was made in; a new artefact or revision drops it. */
  readonly document: string;
}

/**
 * The Artefacts side view: a folder switcher, a collapsible outline from 720px, one viewport
 * and a token toolbar. Presentational: the owner supplies pages and the open view,
 * and applies selection, paging, retry, mention and copy intents.
 */
@Component({
  selector: 'ex-artefacts',
  imports: [
    CdkMenuTrigger,
    NgTemplateOutlet,
    ArtefactChartComponent,
    ArtefactFormatMarkComponent,
    ArtefactFrameComponent,
    ArtefactMarkdownComponent,
    ArtefactOutlineComponent,
    ButtonComponent,
    DropdownComponent,
    DropdownItemComponent,
    DropdownMenuComponent,
    DropdownRadioComponent,
    IconButtonComponent,
    IconComponent,
    ProgressLineComponent,
    SkeletonComponent,
    TooltipDirective,
  ],
  templateUrl: './artefacts.component.html',
  styleUrl: './artefacts.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(keydown)': 'keydown($event)' },
})
export class ArtefactsComponent {
  readonly items = input<readonly TaskArtefact[]>([]);
  readonly selected = input<TaskArtefactAddress | null>(null);
  readonly document = input<TaskArtefactView | null>(null);
  readonly loading = input(false);
  readonly error = input<string | null>(null);
  readonly more = input(false);
  readonly canMention = input(false);
  /** The code block whose Copy just succeeded, for its check mark. */
  readonly copiedCode = input<string | null>(null);
  /** The loaded window has moved past the newest artefacts; offer a way back. */
  readonly olderWindow = input(false);
  /** Short host feedback, such as 'Reference copied'; announced politely. */
  readonly notice = input<string | null>(null);
  /** The loaded page of the open artefact's versions, latest first. Entries for another artefact are ignored. */
  readonly versions = input<readonly TaskArtefact[]>([]);
  readonly versionsMore = input(false);
  readonly versionsLoading = input(false);
  readonly versionsError = input<string | null>(null);

  readonly selectedChange = output<TaskArtefactAddress>();
  readonly loadMore = output<void>();
  /**
   * Version paging: `false` asks for the first page (opening the menu without a
   * current page for the open artefact, or Try again); `true` asks for the next page.
   */
  readonly loadVersions = output<boolean>();
  readonly latestRequested = output<void>();
  readonly retry = output<void>();
  readonly mentionRequested = output<ArtefactReference>();
  readonly copyRequested = output<ArtefactReference>();
  readonly codeCopyRequested = output<string>();

  private readonly injector = inject(Injector);
  private readonly viewport = viewChild<ElementRef<HTMLElement>>('viewport');
  private readonly versionTrigger = viewChild('versionTrigger', { read: CdkMenuTrigger });
  private readonly versionMenu = viewChild('versionMenuSurface', { read: CdkMenu });
  private readonly versionRows = viewChildren('versionRow', { read: CdkMenuItem });
  private readonly versionPendingRow = viewChild('versionPendingRow', { read: CdkMenuItem });
  private readonly versionRetryRow = viewChild('versionRetryRow', { read: CdkMenuItem });
  /** After Show more: the open artefact and how many versions were already listed. */
  private readonly versionResume = signal<{ readonly key: string; readonly count: number } | null>(null);
  private reopeningVersions = false;
  private readonly zooms = signal<ReadonlyMap<string, number>>(new Map());
  private readonly held = signal<HeldReference | null>(null);
  private readonly viewportSize = signal({ width: 0, height: 0 });
  private readonly image = signal<{ readonly src: string; readonly width: number; readonly height: number } | null>(null);
  protected readonly frameStatus = signal<ArtefactFrameStatus>('opening');
  protected readonly zoomNotice = signal('');
  protected readonly outlineId = inject(_IdGenerator).getId('ex-artefact-outline-');
  protected readonly outlineOpen = signal(true);
  private pan: { x: number; y: number; left: number; top: number; pointer: number } | null = null;

  protected readonly formats = ARTEFACT_FORMAT_LABELS;
  protected readonly zoomMin = ARTEFACT_ZOOM_MIN;
  protected readonly zoomMax = ARTEFACT_ZOOM_MAX;
  protected readonly time = formatArtefactTime;
  protected readonly fullTime = formatArtefactFullTime;
  protected readonly bytes = formatArtefactBytes;
  protected readonly key = artefactKey;

  protected readonly groups = computed(() => groupArtefacts(this.items()));
  /** Folder order flattened, for ⌥↑ / ⌥↓. */
  private readonly order = computed(() => this.groups().flatMap(group => group.items));
  /** Only a view for the current selection is shown; anything else is stale. */
  protected readonly view = computed(() => {
    const view = this.document();
    return viewMatches(view, this.selected()) ? view : null;
  });
  protected readonly current = computed<TaskArtefact | null>(() => {
    const selected = this.selected();
    return this.view()?.artefact ?? this.items().find(item => sameArtefact(item, selected)) ?? null;
  });
  /** The catalogue entry for the open artefact, carrying its latest revision. */
  protected readonly latest = computed(() => {
    const current = this.current();
    return current ? this.items().find(item => sameArtefact(item, current)) ?? null : null;
  });
  protected readonly olderRevision = computed(() => {
    const view = this.view();
    const latest = this.latest();
    return view && latest && latest.revision > view.artefact.revision
      ? { shown: artefactVersionOrdinal(view.artefact), latest: artefactVersionOrdinal(latest) } : null;
  });

  /** The supplied version page, only while it belongs to the open artefact. */
  protected readonly currentVersions = computed(() => {
    const current = this.current();
    return current ? this.versions().filter(version => sameArtefact(version, current)) : [];
  });
  /** The newest revision known from either the catalogue or the version page. */
  protected readonly latestRevision = computed(() =>
    Math.max(this.latest()?.revision ?? 0, this.currentVersions()[0]?.revision ?? 0) || null);
  /** The revision being read: the open view, else the requested one, else the latest. */
  protected readonly shownRevision = computed(() =>
    this.view()?.artefact.revision ?? this.selected()?.revision ?? this.latestRevision());
  private readonly shownVersion = computed(() => {
    const revision = this.shownRevision();
    if (revision === null) return null;
    return this.view()?.artefact
      ?? this.currentVersions().find(version => version.revision === revision)
      ?? (this.latest()?.revision === revision ? this.latest() : null)
      ?? { revision };
  });
  /** The toolbar always shows the ordinal; a supplied name is in its tooltip and accessible name. */
  protected readonly versionOrdinal = computed(() => {
    const shown = this.shownVersion();
    return shown ? artefactVersionOrdinal(shown) : '';
  });
  protected readonly versionName = computed(() => {
    const shown = this.shownVersion();
    return shown ? artefactVersionLabel(shown) : '';
  });
  protected readonly versionAccessibleName = computed(() => {
    const older = this.shownRevision() !== this.latestRevision();
    return `Version ${this.versionName()}${older ? ', not the latest' : ''}. Choose a version`;
  });
  /** No first page for this artefact yet, or a newer revision arrived after it. */
  private readonly versionsStale = computed(() => {
    const first = this.currentVersions()[0];
    return !first || first.revision < (this.latest()?.revision ?? 0);
  });
  private readonly documentKey = computed(() => {
    const current = this.current();
    return current ? `${artefactKey(current)}@${this.view()?.artefact.revision ?? current.revision}` : '';
  });
  protected readonly currentFolder = computed(() => this.current()?.folder.join(' / ') ?? '');
  protected readonly parts = computed(() => this.current()?.parts ?? []);
  protected readonly partOptions = computed<readonly DropdownOption[]>(() => {
    const options = [{ id: '', label: 'Whole artefact' }, ...this.parts()];
    const part = this.part(), view = this.view();
    if (view && part && !options.some(option => option.id === part)) {
      options.push({ id: part, label: artefactPartLabel(view, part) ?? part });
    }
    return options;
  });
  protected readonly part = computed(() => this.current() ? this.selected()?.part ?? null : null);
  protected readonly reference = computed<ArtefactReference | null>(() => {
    const held = this.held();
    return held && held.document === this.documentKey() ? held : null;
  });

  protected readonly zoom = computed(() => {
    const current = this.current();
    return current ? this.zooms().get(artefactKey(current)) ?? 1 : 1;
  });
  protected readonly zoomLabel = computed(() => `${Math.round(this.zoom() * 100)}%`);
  protected readonly canZoom = computed(() => !!this.view());

  protected readonly frameUrl = computed(() => {
    const payload = this.view()?.payload;
    return payload?.kind === 'html' ? safeArtefactFrameUrl(payload.url) : null;
  });
  protected readonly imageUrl = computed(() => {
    const payload = this.view()?.payload;
    return payload?.kind === 'image' ? safeArtefactImageUrl(payload.url) : null;
  });
  /** The rendered image size: fitted inside the viewport (never enlarged), then zoomed. */
  protected readonly imageWidth = computed(() => {
    const image = this.image();
    const { width, height } = this.viewportSize();
    if (!image || image.src !== this.imageUrl() || !width || !height) return null;
    const inset = 48;
    const fit = Math.min(1, (width - inset) / image.width, (height - inset) / image.height);
    return Math.max(16, Math.round(image.width * Math.max(fit, 0.01) * this.zoom()));
  });

  constructor() {
    const destroy = inject(DestroyRef);
    const selectionChanged = () => this.nativeSelection();
    document.addEventListener('selectionchange', selectionChanged);
    destroy.onDestroy(() => document.removeEventListener('selectionchange', selectionChanged));

    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(entries => {
        const box = entries.at(-1)?.contentRect;
        if (box) this.viewportSize.set({ width: Math.floor(box.width), height: Math.floor(box.height) });
      });
      let observed: HTMLElement | null = null;
      afterRenderEffect(() => {
        const element = this.viewport()?.nativeElement ?? null;
        if (element === observed) return;
        if (observed) observer.unobserve(observed);
        if (element) observer.observe(element);
        observed = element;
      });
      destroy.onDestroy(() => observer.disconnect());
    }

    // A different artefact or revision starts at its top.
    let shown = '';
    afterRenderEffect(() => {
      const key = this.documentKey();
      if (key === shown) return;
      shown = key;
      const viewport = this.viewport()?.nativeElement;
      if (viewport) {
        viewport.scrollTop = 0;
        viewport.scrollLeft = 0;
      }
    });

    // Reveal the selected part in natively rendered documents.
    let revealed = '';
    afterRenderEffect(() => {
      const view = this.view();
      const part = this.part();
      const target = view && part ? `${this.documentKey()}#${part}` : '';
      if (target === revealed) return;
      revealed = target;
      if (!target || view?.payload.kind !== 'markdown') return;
      const element = this.viewport()?.nativeElement.querySelector<HTMLElement>(`[data-part="${CSS.escape(part!)}"]`);
      if (!element) return;
      const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
      element.scrollIntoView?.({ block: 'start', behavior: reduced ? 'auto' : 'smooth' });
      element.classList.remove('part-flash');
      void element.offsetWidth;
      element.classList.add('part-flash');
    });

    // After Show more, focus moves to the first version the new page added, or to Try again.
    afterRenderEffect(() => {
      const resume = this.versionResume();
      if (!resume) return;
      const current = this.current();
      if (!current || artefactKey(current) !== resume.key) {
        this.versionResume.set(null);
        return;
      }
      const retry = this.versionRetryRow();
      const rows = this.versionRows();
      if (this.versionsLoading() || (!retry && rows.length <= resume.count)) return;
      this.versionResume.set(null);
      this.focusVersionRow(retry ?? rows[resume.count]);
    });
  }

  /** Choosing from the catalogue always opens the latest revision. */
  protected choose(artefact: TaskArtefact): void {
    this.selectedChange.emit({ taskId: artefact.taskId, id: artefact.id });
  }

  protected outlineChosen(choice: ArtefactOutlineChoice): void {
    if (choice.part !== undefined && sameArtefact(choice.artefact, this.current())) this.choosePart(choice.part);
    else this.choose(choice.artefact);
  }

  /** A part of the open artefact keeps the revision being read. */
  protected choosePart(part: string | null): void {
    const current = this.current();
    const revision = this.selected()?.revision;
    if (!current) return;
    this.selectedChange.emit({
      taskId: current.taskId,
      id: current.id,
      ...(revision === undefined ? {} : { revision }),
      ...(part ? { part } : {}),
    });
  }

  protected viewLatest(): void {
    const current = this.current();
    if (!current) return;
    const part = this.partIn(this.latest());
    this.selectedChange.emit({ taskId: current.taskId, id: current.id, ...(part ? { part } : {}) });
  }

  /** The selected part, kept only if the target revision still has it. */
  private partIn(target: TaskArtefact | null): string | null {
    const part = this.part();
    return part && (readChartPart(part) || target?.parts.some(candidate => candidate.id === part)) ? part : null;
  }

  protected versionsOpened(): void {
    if (this.versionsStale() && !this.versionsLoading()) this.loadVersions.emit(false);
  }

  /** Opens that exact revision; the newest one follows the latest, like View latest. */
  protected chooseVersion(version: TaskArtefact): void {
    if (version.revision === this.latest()?.revision) {
      this.viewLatest();
      return;
    }
    const part = this.partIn(version);
    this.selectedChange.emit({
      taskId: version.taskId, id: version.id, revision: version.revision, ...(part ? { part } : {}),
    });
  }

  /** Try again repeats the page that failed: the next page once some are listed. */
  protected retryVersions(): void {
    this.requestVersions(this.currentVersions().length > 0);
  }

  /**
   * CDK closes a menu whenever an item triggers, so Show more and Try again reopen
   * it on the pending row, then move focus to the first newly loaded version.
   */
  protected requestVersions(next: boolean): void {
    const current = this.current();
    if (!current || this.versionsLoading()) return;
    this.versionResume.set({ key: artefactKey(current), count: this.currentVersions().length });
    this.reopeningVersions = true;
    this.loadVersions.emit(next);
    afterNextRender(() => {
      this.reopeningVersions = false;
      const trigger = this.versionTrigger();
      if (!trigger || this.versionResume() === null) return;
      trigger.open();
      afterNextRender(() => this.focusVersionRow(this.versionPendingRow() ?? this.versionRows().at(-1)), { injector: this.injector });
    }, { injector: this.injector });
  }

  private focusVersionRow(row: CdkMenuItem | undefined): void {
    const menu = this.versionMenu();
    if (menu && row) menu.setActiveMenuItem(row);
  }

  /** Dismissing the menu abandons a pending focus move, unless Show more is reopening it. */
  protected versionsClosed(): void {
    if (!this.reopeningVersions) this.versionResume.set(null);
  }

  protected readonly versionLabel = artefactVersionLabel;
  protected readonly versionOrdinalOf = artefactVersionOrdinal;

  protected step(direction: 1 | -1): void {
    const order = this.order();
    if (!order.length) return;
    const index = order.findIndex(item => sameArtefact(item, this.selected()));
    const next = order[index < 0 ? 0 : Math.min(order.length - 1, Math.max(0, index + direction))];
    if (next && !sameArtefact(next, this.selected())) this.choose(next);
  }

  protected setZoom(value: number): void {
    const current = this.current();
    if (!current || !this.canZoom()) return;
    const zoom = clampZoom(value);
    if (zoom === this.zoom()) return;
    const viewport = this.viewport()?.nativeElement;
    // Native documents keep the point at the centre of the view while they scale.
    const anchor = viewport && this.view()?.payload.kind !== 'html' ? {
      x: (viewport.scrollLeft + viewport.clientWidth / 2) / Math.max(1, viewport.scrollWidth),
      y: (viewport.scrollTop + viewport.clientHeight / 2) / Math.max(1, viewport.scrollHeight),
    } : null;
    this.zooms.update(previous => {
      const next = new Map(previous);
      next.delete(artefactKey(current));
      next.set(artefactKey(current), zoom);
      while (next.size > ZOOM_MEMORY) next.delete(next.keys().next().value!);
      return next;
    });
    this.zoomNotice.set(`Zoom ${Math.round(zoom * 100)}%`);
    if (!anchor || !viewport) return;
    afterNextRender(() => {
      viewport.scrollLeft = anchor.x * viewport.scrollWidth - viewport.clientWidth / 2;
      viewport.scrollTop = anchor.y * viewport.scrollHeight - viewport.clientHeight / 2;
    }, { injector: this.injector });
  }

  protected zoomBy(direction: 1 | -1): void {
    this.setZoom(stepZoom(this.zoom(), direction));
  }

  protected wheel(event: WheelEvent): void {
    if (!(event.ctrlKey || event.metaKey) || !this.canZoom()) return;
    event.preventDefault();
    // Pinch arrives as small ctrl-wheel deltas; scale smoothly rather than in steps.
    this.setZoom(this.zoom() * Math.exp(-event.deltaY * 0.0025));
  }

  protected keydown(event: KeyboardEvent): void {
    if ((event.ctrlKey || event.metaKey) && !event.altKey && (event.key === '=' || event.key === '+' || event.key === '-')) {
      if (!this.canZoom()) return;
      event.preventDefault();
      this.zoomBy(event.key === '-' ? -1 : 1);
    } else if (event.altKey && !event.ctrlKey && !event.metaKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      event.preventDefault();
      this.step(event.key === 'ArrowUp' ? -1 : 1);
    }
  }

  protected imageLoaded(event: Event): void {
    const element = event.target as HTMLImageElement;
    const src = this.imageUrl();
    if (src && element.naturalWidth && element.naturalHeight) {
      this.image.set({ src, width: element.naturalWidth, height: element.naturalHeight });
    }
  }

  protected panStart(event: PointerEvent): void {
    const viewport = this.viewport()?.nativeElement;
    if (!viewport || event.button !== 0 || viewport.scrollWidth <= viewport.clientWidth && viewport.scrollHeight <= viewport.clientHeight) return;
    event.preventDefault();
    (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
    this.pan = { x: event.clientX, y: event.clientY, left: viewport.scrollLeft, top: viewport.scrollTop, pointer: event.pointerId };
  }

  protected panMove(event: PointerEvent): void {
    const viewport = this.viewport()?.nativeElement;
    if (!this.pan || !viewport || event.pointerId !== this.pan.pointer) return;
    viewport.scrollLeft = this.pan.left - (event.clientX - this.pan.x);
    viewport.scrollTop = this.pan.top - (event.clientY - this.pan.y);
  }

  protected panEnd(): void {
    this.pan = null;
  }

  protected frameSelection(reference: ArtefactReference | null): void {
    this.held.set(reference ? { ...reference, document: this.documentKey() } : null);
  }

  protected chartPart(part: string | null): void {
    this.choosePart(part);
  }

  private nativeSelection(): void {
    const viewport = this.viewport()?.nativeElement;
    const selection = document.getSelection();
    if (!viewport || !selection || this.view()?.payload.kind === 'html') return;
    const inside = !!selection.anchorNode && viewport.contains(selection.anchorNode);
    if (selection.isCollapsed || !selection.rangeCount) {
      // Clicking a toolbar control keeps the quote; only a new caret in the document drops it.
      if (inside) this.held.set(null);
      return;
    }
    if (!inside) {
      this.held.set(null);
      return;
    }
    const quote = boundQuote(selection.toString());
    const start = selection.getRangeAt(0).startContainer;
    const element = start instanceof Element ? start : start.parentElement;
    const part = element?.closest('[data-part]')?.getAttribute('data-part') ?? undefined;
    this.held.set(quote ? { document: this.documentKey(), quote, ...(part && viewport.contains(element) ? { part } : {}) } : null);
  }

  private referenceFor(): ArtefactReference {
    const held = this.reference();
    if (held?.quote || held?.page) {
      const frame = URL.parse(this.frameUrl() ?? '');
      const part = held.part ?? (!held.quote && held.page === frame?.pathname.slice(1) ? this.part() : null);
      return { ...(part ? { part } : {}), ...(held.quote ? { quote: held.quote } : {}), ...(held.page ? { page: held.page } : {}) };
    }
    const part = this.part();
    return part ? { part } : {};
  }

  protected mention(): void {
    if (this.current() && this.canMention()) this.mentionRequested.emit(this.referenceFor());
  }

  protected copy(): void {
    if (this.current()) this.copyRequested.emit(this.referenceFor());
  }
}
