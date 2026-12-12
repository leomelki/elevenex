import { AgentWorkBoardComponent } from '../agents/agent-work-board.component';
import { AgentWorkReplyComponent } from '../agents/agent-work-reply.component';
import type { AgentWorkIntent, AgentWorkTarget } from '../agents/agent-work.models';
import { IconButtonComponent } from '../../ui';
import { NgTemplateOutlet } from "@angular/common";
import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  Injector,
  type OnChanges,
  type SimpleChanges,
  type TemplateRef,
  afterNextRender,
  computed,
  inject,
  input,
  linkedSignal,
  output,
  signal,
} from "@angular/core";
import {
  AutoHeightDirective,
  FoldComponent,
  IconComponent,
  StatusGlyphComponent,
  TickerComponent,
} from "../../ui";
import type { WorkStep } from "../conversation.models";
import type { ToolContentRequest, ToolDetailsProvider, ToolImageProvider } from "../tool-presentation";
import { MarkdownComponent } from "../markdown/markdown.component";
import { MarkdownMediaComponent } from "../markdown/markdown-media.component";
import type { MarkdownAssetResolver } from "../markdown/markdown-parser";
import { NowLineComponent } from "./now-line.component";
import { ToolStepComponent } from "./tool-step.component";
import {
  isUnfinishedWork,
  workTimelineRows,
  type WorkSection,
  type WorkTimelineRow,
} from "./work-timeline-layout";
import { formatDuration, isProse, stepIcon, stepVerb } from "./work-summary";

// Short inline turns can keep their folds ready. Restoring a long running or
// legacy turn should not create a tool component for every folded receipt.
const EAGER_INLINE_ROWS = 32;

@Component({
  selector: "ex-work-timeline",
  imports: [
    AgentWorkBoardComponent,
    AgentWorkReplyComponent,
    IconButtonComponent,
    NgTemplateOutlet,
    AutoHeightDirective,
    FoldComponent,
    IconComponent,
    StatusGlyphComponent,
    TickerComponent,
    MarkdownComponent,
    MarkdownMediaComponent,
    NowLineComponent,
    ToolStepComponent,
  ],
  templateUrl: "./work-timeline.component.html",
  styleUrl: "./work-timeline.component.css",
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    "(focusin)": "focusChanged($event)",
    "(focusout)": "focusChanged($event)",
  },
})
export class WorkTimelineComponent implements OnChanges {
  readonly steps = input<readonly WorkStep[]>([]);
  readonly live = input(false);
  readonly expanded = input(true);
  readonly compactWork = input(false);
  readonly revealWork = input(false);
  readonly workReady = input(true);
  readonly maxVisible = input(5);
  readonly answer = input<string>();
  readonly answerId = input<string>();
  readonly answerBeforeStepId = input<string>();
  readonly answerTemplate = input<TemplateRef<unknown>>();
  readonly streaming = input(false);
  readonly copiedCode = input<string | null>(null);
  readonly resolve = input<MarkdownAssetResolver>();
  readonly inspectTool = input<ToolDetailsProvider>();
  readonly toolImages = input<ToolImageProvider>();
  readonly openFile = output<string>();
  readonly openLink = output<string>();
  readonly openPage = output<string>();
  readonly copyCode = output<string>();
  readonly contentRequested = output<ToolContentRequest>();
  readonly agentRequested = output<AgentWorkIntent>();
  readonly agentNavigationDisabled = input(false);
  protected openAgent(target: AgentWorkTarget, event: HTMLElement): void {
    this.agentRequested.emit({ target, action: 'open', origin: event });
  }
  readonly layoutChanging = output<HTMLElement>();
  readonly inspectionChanged = output<boolean>();
  readonly openGroups = signal<ReadonlySet<string>>(new Set());
  protected readonly openTools = signal<ReadonlySet<string>>(new Set());
  private readonly inspected = signal<ReadonlySet<string>>(new Set());
  private readonly focused = signal<string | null>(null);
  protected readonly arrivals = signal<ReadonlySet<string>>(new Set());
  protected readonly hydrated = signal<ReadonlySet<string>>(new Set());
  private previousIds: ReadonlySet<string> | undefined;
  private previousLast: string | undefined;
  private previousMessage: string | undefined;
  private runningTools = new Set<string>();
  private readonly settledVisible = signal<ReadonlySet<string>>(new Set());
  private previousSections = new Map<string, readonly string[]>();
  private reportedInspection = false;
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  protected readonly replyId = computed(() => this.answerId() ?? "$answer");
  protected readonly answerHasText = computed(() => /\S/.test(this.answer() ?? ''));
  // Only the first nonblank text creates a section boundary. The body keeps
  // streaming into its existing Markdown view independently of that boundary.
  protected readonly replyStep = computed<WorkStep>(() => ({ id: this.replyId(), kind: 'say' }));
  private readonly replyPosition = computed(() => {
    if (!this.answerHasText() && !this.answerTemplate()) return -1;
    const before = this.answerBeforeStepId();
    const index = before === undefined ? -1 : this.steps().findIndex(step => step.id === before);
    return index < 0 ? this.steps().length : index;
  });
  private readonly ordered = computed<readonly WorkStep[]>(() => {
    const boundary = this.replyPosition();
    if (boundary < 0) return this.steps();
    return [
      ...this.steps().slice(0, boundary),
      this.replyStep(),
      ...this.steps().slice(boundary),
    ];
  });
  private readonly layout = computed(() =>
    workTimelineRows(
      this.ordered(),
      this.live(),
      this.maxVisible(),
      this.expanded(),
      this.settledVisible(),
      this.answerHasText() ? this.replyStep() : undefined,
    ),
  );
  /** Published rows include the latest reply text as well as its section. */
  readonly rows = computed(() => {
    const rows = this.layout(), index = this.replyPosition();
    if (index < 0) return rows;
    const current = rows.slice();
    current[index] = { step: { ...this.replyStep(), text: this.answer() ?? '' } };
    return current;
  });
  protected readonly deferWorkRows = computed(() => this.revealWork() || this.steps().length > EAGER_INLINE_ROWS);
  private readonly mountedWorkRows = linkedSignal({
    source: () => this.layout(),
    computation: (rows, previous): ReadonlySet<string> => {
      const eager = !this.deferWorkRows();
      const inline = !this.revealWork();
      const retained = previous?.value;
      // Inline receipts can retain a loaded player while surrounding history
      // is compacted. Its keyed row must survive even before Worked opens.
      return new Set(rows.filter(row => !isProse(row.step) &&
        (eager || retained?.has(row.step.id) || (inline && row.step.media?.length) || this.visible(row)))
        .map(row => row.step.id));
    },
  });
  protected readonly renderedRows = computed(() => {
    type RenderedRow = { key: string; row: WorkTimelineRow; summary?: WorkSection };
    const mounted = this.mountedWorkRows();
    const rendered: RenderedRow[] = [];
    for (const row of this.layout()) {
      // A window can trim the first tool while the reader is still using its
      // summary. Give the summary its own keyed row and scroll anchor.
      if (row.section?.items[0] === row.step)
        rendered.push({ key: 'section:' + row.section.id, row, summary: row.section });
      if (mounted.has(row.step.id) || isProse(row.step))
        rendered.push({ key: 'step:' + row.step.id, row });
    }
    return rendered;
  });
  private readonly lastMessageId = computed(() => {
    const steps = this.ordered();
    for (let index = steps.length - 1; index >= 0; index--) {
      const step = steps[index]!;
      if (step.kind === "say" && (
        step === this.replyStep()
          ? this.answerHasText() || (this.answer() === undefined && this.answerTemplate())
          : step.text?.trim()
      ))
        return step.id;
    }
    return undefined;
  });
  private readonly pinned = computed(
    () =>
      new Set([
        ...this.inspected(),
        ...(this.focused() ? [this.focused()!] : []),
      ]),
  );
  readonly prose = isProse;
  readonly icon = stepIcon;
  readonly verb = (step: WorkStep): string =>
    stepVerb(step, step.status === "running");
  readonly duration = formatDuration;

  ngOnChanges(changes: SimpleChanges<WorkTimelineComponent>): void {
    const answer = changes.answer;
    if (answer && !answer.firstChange && Object.keys(changes).length === 1 &&
        /\S/.test(answer.previousValue ?? '') === this.answerHasText() &&
        (answer.previousValue === undefined) === (answer.currentValue === undefined)) return;
    const steps = this.ordered();
    this.keepSettledTools(steps);
    const previousLastIndex = steps.findIndex(
      (step) => step.id === this.previousLast,
    );
    const ids = new Set(steps.map((step) => step.id));
    if (this.revealWork() && this.expanded() && this.previousIds) {
      this.hydrated.set(new Set(this.layout()
        .filter(row => !this.previousIds?.has(row.step.id) &&
          (this.visible(row) || (row.section?.items[0] === row.step && this.groupVisible(row.section))))
        .map(row => row.step.id)));
    }
    if (this.previousIds && this.live()) {
      const incoming = steps.filter(
        (step, index) =>
          index > previousLastIndex && !this.previousIds?.has(step.id),
      );
      this.arrivals.update(
        (current) =>
          new Set(
            [...current]
              .filter((id) => ids.has(id))
              .concat(incoming.map((step) => step.id)),
          ),
      );
    }
    this.previousIds = ids;
    this.previousLast = steps
      .filter((step) => step.id !== "$answer")
      .at(-1)?.id;
    // When a saved turn releases its rows, retain only the reader's choices
    // and the section identities needed when those rows are restored.
    if (!this.workReady()) return;
    const retain = (current: ReadonlySet<string>) => {
      const next = new Set([...current].filter(id => ids.has(id)));
      return next.size === current.size ? current : next;
    };
    this.openTools.update(retain);
    this.inspected.update(retain);
    const sections = new Map<string, WorkSection>();
    const byStep = new Map<string, WorkSection>();
    for (const { step, section } of this.layout()) {
      if (!section) continue;
      sections.set(section.id, section);
      byStep.set(step.id, section);
    }
    const active = this.host.nativeElement.ownerDocument.activeElement;
    const focusedGroup = active instanceof HTMLElement && active.matches('.group') &&
      this.host.nativeElement.contains(active)
      ? active.closest<HTMLElement>('[data-work-section]')?.dataset['chatRow'] : undefined;
    this.openGroups.update(current => {
      const next = new Set<string>();
      for (const id of current) {
        // A page can cross a prose boundary or replace the leading section.
        // Carry the disclosure only to a section with surviving work.
        const surviving = this.previousSections.get(id)?.filter(step => byStep.has(step));
        const replacement = surviving?.some(step => byStep.get(step)?.id === id) ? id
          : surviving?.length ? byStep.get(surviving[0]!)!.id : undefined;
        if (!replacement) continue;
        next.add(replacement);
        if (replacement !== id && 'section:' + id === focusedGroup)
          this.restoreGroupFocus(active, replacement);
      }
      return next.size === current.size && [...next].every(id => current.has(id)) ? current : next;
    });
    this.previousSections = new Map([...this.openGroups()].flatMap(id => {
      const section = sections.get(id);
      return section ? [[id, section.items.map(step => step.id)]] : [];
    }));
    this.reportInspection();
  }
  private keepSettledTools(steps: readonly WorkStep[]): void {
    let latestMessage: string | undefined;
    for (let index = steps.length - 1; index >= 0; index--) {
      const step = steps[index]!;
      if (isProse(step) && (step === this.replyStep() ? this.answerHasText() : step.text?.trim())) {
        latestMessage = step.id;
        break;
      }
    }
    const tools = this.live() ? steps.filter(step => !isProse(step) && step.kind !== 'think') : [];
    const limit = this.maxVisible();
    const visible = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : 5;
    const previous = this.settledVisible();
    const next = new Set(tools.slice(-visible).filter(step =>
      !isUnfinishedWork(step) && (this.runningTools.has(step.id) ||
        (latestMessage === this.previousMessage && previous.has(step.id))),
    ).map(step => step.id));
    // Commentary can close a section while its last call is still running.
    // Keep that call in place when its receipt arrives, within the live budget.
    if (next.size !== previous.size || [...next].some(id => !previous.has(id)))
      this.settledVisible.set(next);
    this.runningTools = new Set(tools.filter(isUnfinishedWork).map(step => step.id));
    this.previousMessage = latestMessage;
  }
  activeToolIds(): readonly string[] {
    const tools = this.openTools();
    return tools.size ? this.layout().filter(row => row.step.deferredTool && tools.has(row.step.id) && this.visible(row))
      .map(row => row.step.id) : [];
  }
  private restoreGroupFocus(previous: Element | null, id: string): void {
    afterNextRender(() => {
      const host = this.host.nativeElement;
      const document = host.ownerDocument;
      if (document.activeElement !== document.body && document.activeElement !== previous) return;
      host.querySelector<HTMLButtonElement>(`[data-chat-row="${CSS.escape('section:' + id)}"] .group`)
        ?.focus({ preventScroll: true });
    }, { injector: this.injector });
  }
  protected visible(row: WorkTimelineRow): boolean {
    if (row.step.inlineResult) return true;
    // The outer disclosure owns settled activity, including messages and
    // unfinished receipts. Inner tool and section disclosures stay independent.
    if ((!this.live() || this.compactWork()) && !this.expanded())
      return row.step.id === (this.answerHasText() ? this.replyId() : this.lastMessageId());
    if (!this.expanded() && !isProse(row.step) && !isUnfinishedWork(row.step))
      return false;
    if (
      isProse(row.step) ||
      isUnfinishedWork(row.step) ||
      this.pinned().has(row.step.id)
    )
      return true;
    if (row.section && this.openGroups().has(row.section.id)) return true;
    return this.expanded() && !row.section?.folded.has(row.step.id);
  }
  protected groupVisible(section: WorkSection): boolean {
    return (
      ((this.live() && !this.compactWork()) || this.expanded()) &&
      section.folded.size > 0
    );
  }
  protected groupOpen(row: WorkTimelineRow): boolean {
    return !!row.section && this.openGroups().has(row.section.id);
  }
  toggleGroup(id: string, control: HTMLButtonElement): void {
    const section = this.layout().find((row) => row.section?.id === id)?.section;
    if (!section) return;
    this.layoutChanging.emit(control);
    const wasOpen = this.openGroups().has(id);
    this.openGroups.update((current) => {
      const next = new Set(current);
      if (wasOpen) next.delete(id);
      else next.add(id);
      return next;
    });
    if (wasOpen) {
      this.previousSections.delete(id);
      const ids = new Set(section.items.map((step) => step.id));
      this.inspected.update(
        (current) => new Set([...current].filter((key) => !ids.has(key))),
      );
    } else this.previousSections.set(id, section.items.map(step => step.id));
    this.reportInspection();
  }
  protected toolExpanded(id: string, expanded: boolean): void {
    const update = (current: ReadonlySet<string>) => {
      const next = new Set(current);
      if (expanded) next.add(id);
      else next.delete(id);
      return next;
    };
    this.openTools.update(update);
    this.inspected.update(update);
    this.reportInspection();
  }
  protected focusChanged(event: FocusEvent): void {
    const target =
      event.type === "focusout" ? event.relatedTarget : event.target;
    const element =
      target instanceof Element && this.host.nativeElement.contains(target)
        ? target
        : null;
    this.focused.set(
      element?.closest<HTMLElement>("[data-work-step]")?.dataset["workStep"] ??
        null,
    );
    const groupControl = !!element?.closest(".group");
    if (groupControl) this.focused.set(null);
    this.reportInspection();
  }
  private reportInspection(): void {
    const focused = this.focused();
    // The latest reply stays available with Worked closed. Its controls only
    // need to pin the timeline if a later reply turns it into commentary.
    const inspecting =
      this.inspected().size > 0 ||
      (focused !== null && focused !== this.lastMessageId()) ||
      this.openGroups().size > 0;
    if (inspecting === this.reportedInspection) return;
    this.reportedInspection = inspecting;
    this.inspectionChanged.emit(inspecting);
  }
}
