import { NgTemplateOutlet } from "@angular/common";
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  afterRenderEffect,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from "@angular/core";
import type {
  BackendResult,
  SessionAgentReference,
  SessionAgentSelection,
  SessionChatAgentPage,
  SessionChatBackgroundWork,
  SessionChatItem,
  SessionChatWorkStatus,
} from "@elevenex/shared";
import { SessionChatClient } from "../backend/session-chat-client.service";
import { ELEVENEX_BRIDGE } from "../backend/backend-client.service";
import {
  ChatScrollComponent,
  AgentMarkComponent,
  agentIdentity,
  sessionAgentTitle,
  MarkdownComponent,
  ToolStepComponent,
  stepIcon,
  type ToolPresentation,
} from "../conversation";
import {
  ButtonComponent,
  ContextMeterComponent,
  FoldComponent,
  IconButtonComponent,
  IconComponent,
  ModalLayerComponent,
  SkeletonComponent,
  StatusBadgeComponent,
  StatusGlyphComponent,
} from "../ui";
import type { ChatSelection } from "./session-chat.store";
import {
  presentSessionTool,
  sessionToolKind,
} from "./session-chat-tools";
import { sessionToolHeading, sessionToolIcon, sessionToolResultHeading } from "./session-tool-heading";
import { hasNotice, noticeView, type NoticeView } from "./session-chat-notice";
import { formatUsage } from "./session-activity-model";
import { sessionWorkStatus } from "./session-work-status";

type StepStatus = "running" | "done" | "failed" | "unknown";
/** Another inspectable agent started by the same turn: a native subagent or a delegated session. */
export interface InspectableAgent {
  /** Native agent ID, or `session:<taskId>:<id>` for a delegated session. */
  readonly agentId: string;
  readonly title: string;
  readonly session?: SessionAgentReference;
}
export function sessionInspectionKey(session: SessionAgentReference): string {
  // The child task is part of the identity, so a refreshed reference cannot reuse a stale target.
  return 'session:' + (session.taskId ?? '') + ':' + session.sessionId;
}
/** Navigation the inspector hands back to its owner for a delegated session. */
export interface SessionAgentNavigation {
  readonly session: SessionAgentReference;
  readonly action: 'open' | 'answer' | 'message';
}
interface AgentRow {
  readonly item: SessionChatItem;
  readonly tool: ToolPresentation | null;
  readonly icon: string;
  readonly verb: string;
  readonly detail: string;
  readonly status: StepStatus;
}
const clock = new Intl.DateTimeFormat(undefined, {
  hour: "numeric",
  minute: "2-digit",
});
const LIVE = new Set(["pending", "running", "waiting"]);
const LIVE_REFRESH_MS = 5000;

/** On-demand child history, stitched into a bounded scrolling window. */
@Component({
  selector: "ex-session-agent",
  imports: [
    NgTemplateOutlet,
    ChatScrollComponent,
    AgentMarkComponent,
    MarkdownComponent,
    ToolStepComponent,
    ButtonComponent,
    ContextMeterComponent,
    FoldComponent,
    IconButtonComponent,
    IconComponent,
    ModalLayerComponent,
    SkeletonComponent,
    StatusBadgeComponent,
    StatusGlyphComponent,
  ],
  templateUrl: "./session-agent.component.html",
  styleUrl: "./session-agent.component.css",
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SessionAgentComponent {
  readonly selection = input.required<ChatSelection>();
  readonly agentId = input.required<string>();
  readonly inline = input(false);
  readonly parentTitle = input('');
  readonly canStop = input(false);
  readonly stopDisabled = input(false);
  readonly canAnswer = input(false);
  readonly backRequested = output<void>();
  readonly stopRequested = output<void>();
  readonly answerRequested = output<void>();
  readonly origin = input<HTMLElement | null>(null);
  readonly provider = input<string>();
  readonly statusHint = input<SessionChatWorkStatus>();
  readonly unreachable = input(false);
  /** The live Activity record, when the agent is still listed; supplies usage. */
  readonly work = input<SessionChatBackgroundWork | null>(null);
  /** Inspectable agents of the turn that started this one, in board order. */
  readonly siblings = input<readonly InspectableAgent[]>([]);
  /** The outcome detail the turn already shows for this agent, such as its failure reason. */
  readonly detailHint = input("");
  readonly titleHint = input("");
  readonly selectionHint = input<SessionAgentSelection>();
  /** A delegated session to read through the scoped transcript API instead of native agent history. */
  readonly session = input<SessionAgentReference | null>(null);
  /** The parent conversation's task; another task marks the session as living elsewhere. */
  readonly parentTaskId = input<number>();
  readonly navigated = output<SessionAgentNavigation>();
  readonly stepped = output<InspectableAgent>();
  readonly copiedCode = input<string | null>(null);
  readonly copyRequested = output<string>();
  readonly linkRequested = output<string>();
  readonly fileLinkRequested = output<string>();
  readonly closed = output<void>();
  readonly open = signal(true);
  readonly page = signal<SessionChatAgentPage | null>(null);
  readonly busy = signal(false);
  readonly error = signal("");
  readonly notice = signal("");
  private readonly newer = signal<readonly { readonly cursor?: string; readonly first?: string }[]>([]);
  readonly hasNewer = computed(() => this.newer().length > 0);
  /** Live and saved records retain the same task title and secondary identity. */
  protected readonly heading = computed(
    () =>
      this.work()?.title ||
      this.page()?.title ||
      this.titleHint() ||
      this.session()?.title ||
      this.page()?.label ||
      "Agent details",
  );
  protected readonly identity = computed(() => {
    const work = this.work();
    return work?.title
      ? (work.agentName ?? work.role ?? "")
      : (this.page()?.agentName ?? "");
  });
  protected readonly agentRole = computed(() => {
    if (!this.work()?.agentName && !this.page()?.agentName) return "";
    const role = this.work()?.role ?? this.page()?.role ?? "";
    // Older harnesses use the task path's final segment as their fallback role.
    const words = role.replace(/[_-]+/g, ' ').toLowerCase();
    return words === this.heading().toLowerCase() ? "" : role;
  });
  protected readonly usage = computed(() => {
    const work = this.work();
    return work ? formatUsage(work) : "";
  });
  protected readonly modelLabel = computed(() => {
    const hint = this.session()?.selection ?? this.selectionHint();
    const model = this.page()?.model || this.work()?.model || hint?.model;
    if (!model) return "";
    const matches = hint?.model?.toLowerCase() === model.toLowerCase();
    return agentIdentity({ provider: hint?.provider ?? "", model: matches ? hint!.model : model,
      effort: this.work()?.effort ?? (matches ? hint?.effort : undefined) });
  });
  protected readonly status = computed(() => {
    const hint = this.statusHint();
    return this.work()?.status ?? (hint === 'unavailable' ? this.page()?.status ?? hint : hint ?? this.page()?.status);
  });
  private readonly latestResult = signal<{ id?: string; text: string; truncated: boolean; reported?: true } | undefined>(undefined);
  protected readonly result = computed(() => LIVE.has(this.status() ?? '') ? undefined : this.latestResult());
  protected readonly resultOpen = signal(false);
  protected readonly resultLong = computed(() => (this.result()?.text.length ?? 0) > 420 ||
    (this.result()?.text.split('\n', 7).length ?? 0) > 6);
  readonly state = computed(() => sessionWorkStatus(this.status()));
  /** A session in another task resolves relative file links against a different workspace. */
  protected readonly elsewhere = computed(() => {
    const taskId = this.session()?.taskId, parent = this.parentTaskId();
    return taskId !== undefined && parent !== undefined && taskId !== parent;
  });
  protected readonly lineage = computed(() => {
    const provider = this.session()?.selection?.provider ?? this.provider();
    const harness = provider ? agentIdentity({ provider }, true) : "";
    if (this.session())
      return (harness ? harness + " session" : "Session") + " started by the parent agent" +
        (this.elsewhere() ? " · in another task" : " · shares this task’s workspace");
    return "Started by the parent agent" + (harness ? " · " + harness + " subagent" : "");
  });
  protected messageSource(item: SessionChatItem): string {
    if (!this.session()) return "Message from the parent agent";
    return item.sender ? "Message from " + sessionAgentTitle(item.sender.session) : "User message";
  }
  /** Agent failure, as opposed to a failure to load its transcript. */
  protected readonly failure = computed(() => this.status() === "error"
    ? this.work()?.detail || this.detailHint() || (this.page()?.availability === 'error' ? '' : this.page()?.message) || "" : undefined);
  protected readonly position = computed(() => this.siblings().findIndex(agent => agent.agentId === this.agentId()));
  protected readonly previous = computed(() => this.position() > 0 ? this.siblings()[this.position() - 1] : undefined);
  protected readonly next = computed(() => {
    const index = this.position();
    return index >= 0 ? this.siblings()[index + 1] : undefined;
  });
  /** Alt+Up/Down mirror the review's previous/next file without closing the inspector. */
  protected navigate(event: KeyboardEvent): void {
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const target = event.key === "ArrowUp" ? this.previous() : event.key === "ArrowDown" ? this.next() : undefined;
    if (!target) return;
    event.preventDefault();
    this.step(target);
  }
  protected openFile(path: string): void {
    if (this.elsewhere()) {
      this.notice.set("Open the session to follow file links from another task.");
      return;
    }
    this.fileLinkRequested.emit(path);
  }
  protected requestNavigation(action: SessionAgentNavigation["action"]): void {
    const session = this.session();
    if (!session || !this.open()) return;
    this.navigated.emit({ session, action });
  }
  protected step(target: InspectableAgent | undefined): void {
    if (target && this.open()) this.stepped.emit(target);
  }
  protected readonly titleId = `session-agent-${crypto.randomUUID()}`;
  protected readonly altKey = inject(ELEVENEX_BRIDGE)?.platform === 'darwin' ? '⌥' : 'Alt+';
  protected readonly pageNotice =
    "Open page previews from the main conversation.";
  /** Long assignments start folded so the transcript keeps the space. */
  readonly assignmentOpen = signal(false);
  private assignmentTouched = false;
  readonly reasoningOpen = signal<ReadonlySet<string>>(new Set());
  readonly loadedAt = signal("");
  /** Typed runtime notices; older untyped system/error rows keep their plain text. */
  protected noticeOf(item: SessionChatItem): NoticeView | undefined {
    return hasNotice(item) ? noticeView(item) : undefined;
  }
  readonly rows = computed((): readonly AgentRow[] => {
    const page = this.page();
    const items = page?.items ?? [];
    const prompt = page?.prompt.trim() ?? "";
    const live = LIVE.has(this.status() ?? "");
    const displayedFailure = this.inline() ? this.failure()?.trim() : undefined;
    const calls = new Set(
      items
        .filter((item) => item.kind === "tool_use")
        .map((item) => item.toolId ?? item.id),
    );
    const results = new Map(
      items
        .filter((item) => item.kind === "tool_result")
        .map((item) => [item.toolId ?? item.id, item]),
    );
    return (
      items
        // The pinned assignment already shows the opening prompt.
        .filter(
          (item, index) => !(index === 0 && page?.before === null && item.kind === "user" && item.text.trim() === prompt) &&
            item.id !== this.result()?.id &&
            !(displayedFailure && item.kind === "error" && item.text.trim() === displayedFailure) &&
            !(item.kind === "assistant" && !item.text.trim()),
        )
        .filter(
          (item) =>
            item.kind !== "tool_result" || !calls.has(item.toolId ?? item.id),
        )
        .map((item): AgentRow => {
          if (item.kind === "tool_use") {
            const result = results.get(item.toolId ?? item.id);
            const finished = !!(result || item.receipt);
            const tool = presentSessionTool(item, result);
            const outcome =
              result?.error || item.receipt?.error || item.error || tool.shell?.failed || tool.shell?.interrupted
                ? "failed"
                : !finished && !live
                  ? "unknown"
                  : undefined;
            return {
              item,
              tool,
              icon: stepIcon({ id: item.id, kind: sessionToolKind(item), icon: sessionToolIcon(item.toolKind) }),
              ...sessionToolHeading(item, tool.summary),
              status: outcome ?? (finished ? "done" : "running"),
            };
          }
          return {
            item,
            tool:
              item.kind === "tool_result"
                ? presentSessionTool({ ...item, input: "" }, item)
                : null,
            icon: "",
            ...(item.kind === "tool_result" ? sessionToolResultHeading(item) : { verb: "", detail: "" }),
            status: item.error ? "failed" : "done",
          };
        })
    );
  });
  private readonly client = inject(SessionChatClient);
  private readonly transcript =
    viewChild<ChatScrollComponent>("transcript");
  private readonly transcriptHeading = viewChild<ElementRef<HTMLElement>>('transcriptHeading');
  private request: { scope: string; id: string; direction?: "before" | "following" | "tail" } | undefined;
  private targetKey = "";
  /** Refresh alone resets position; adjacent pages preserve the visible row. */
  private resetScroll = true;
  readonly windowRevision = signal(0);
  private pages: { cursor: string | undefined; page: SessionChatAgentPage }[] = [];
  private generation = 0;
  constructor() {
    effect(() => {
      const target = this.selection(), id = this.agentId(), offline = this.unreachable();
      untracked(() => void this.load(target, id, undefined, offline));
    });
    // Native harnesses do not all publish child transcript deltas. Only follow
    // the visible, newest page; scrollback and manual navigation own their window.
    effect(cleanup => {
      if (!this.open() || this.unreachable() || this.error() || !this.page() || this.page()?.availability === 'error' ||
          !LIVE.has(this.status() ?? "") || !this.transcript()?.atEnd() || this.hasNewer()) return;
      const timer = setInterval(() => {
        if (!document.hidden && !this.request && this.pages.length && !this.pages.at(-1)?.cursor)
          void this.load(this.selection(), this.agentId(), undefined, false, "tail");
      }, LIVE_REFRESH_MS);
      cleanup(() => clearInterval(timer));
    });
    let priorStatus: SessionChatWorkStatus | undefined;
    let priorId: string | undefined;
    effect(() => {
      const status = this.work()?.status ?? this.statusHint(), id = this.agentId();
      if (priorId === id && priorStatus !== status && status && !LIVE.has(status))
        untracked(() => {
          if (this.open() && !this.unreachable() && !this.hasNewer() && this.transcript()?.atEnd() &&
              (!this.request?.direction || this.request.direction === "tail")) this.refresh();
        });
      priorId = id;
      priorStatus = status;
    });
    afterRenderEffect(() => {
      this.page();
      if (this.resetScroll && this.page()) {
        this.transcript()?.scrollToEnd("instant");
        this.resetScroll = false;
      }
    });
    let focused = '';
    afterRenderEffect(() => {
      if (!this.inline()) return;
      const selection = this.selection();
      const key = `${selection.scopeId}:${selection.sessionId}:${this.agentId()}`;
      const heading = this.transcriptHeading()?.nativeElement;
      if (heading && key !== focused) {
        focused = key;
        heading.focus({ preventScroll: true });
      }
    });
    inject(DestroyRef).onDestroy(() => this.cancel());
  }
  private cancel(): void {
    this.generation++;
    if (this.request) this.client.cancel(this.request.scope, this.request.id);
    this.request = undefined;
  }
  toggleAssignment(): void {
    this.assignmentTouched = true;
    this.assignmentOpen.update((open) => !open);
  }
  close(): void {
    this.open.set(false);
    this.cancel();
  }
  refresh(): void {
    void this.load(
      this.selection(),
      this.agentId(),
      undefined,
      this.unreachable(),
    );
  }
  toggleReasoning(id: string): void {
    this.reasoningOpen.update((open) => {
      const next = new Set(open);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }
  earlier(): void {
    const cursor = this.page()?.before;
    if (!cursor || this.busy() || this.unreachable()) return;
    void this.load(this.selection(), this.agentId(), cursor, false, "before");
  }
  later(): void {
    const next = this.newer().at(-1);
    if (!next || this.busy() || this.unreachable()) return;
    void this.load(this.selection(), this.agentId(), next.cursor, false, "following");
  }
  cancelHistory(): void {
    if (!this.request?.direction || this.request.direction === "tail") return;
    this.cancel();
    this.busy.set(false);
  }
  latest(): void { this.refresh(); }
  /**
   * Reads one bounded raw page of a delegated session and presents it with the
   * native inspector's page shape. Replies for another session or task are stale.
   */
  private async readSession(
    target: ChatSelection,
    session: SessionAgentReference,
    before: string | undefined,
    requestId: string,
  ): Promise<BackendResult<SessionChatAgentPage>> {
    const taskId = session.taskId ?? target.taskId;
    const reply = await this.client.read(target.scopeId, {
      taskId, sessionId: session.sessionId, requestId, ...(before ? { before } : {}),
    });
    if (!reply.ok) return reply;
    const page = reply.value;
    if (page.sessionId !== session.sessionId || page.taskId !== taskId)
      return { ok: false, error: { code: "stale-scope", message: "This session changed. Refresh to read it again." } };
    const items = page.items.filter(item => item.kind !== "user" || item.text.trim());
    const assignment = page.before === null
      ? items.find(item => item.kind === "user" && item.sender?.purpose === "assignment") : undefined;
    const phase = page.state.phase;
    return { ok: true, value: {
      agentId: sessionInspectionKey(session),
      label: session.title || "Session " + session.sessionId,
      status: phase === "idle" ? (page.state.queuePaused ? "paused" : "completed") : phase,
      prompt: assignment?.text ?? "",
      model: page.state.model ?? session.selection?.model ?? null,
      context: page.state.context ?? null,
      items,
      before: page.before,
      availability: items.length ? "available" : phase === "running" ? "starting" : "unavailable",
      message: page.state.error || (items.length || phase === "running" ? "" : "This session has no messages yet."),
    } };
  }
  private async load(
    target: ChatSelection,
    agentId: string,
    before: string | undefined,
    unreachable: boolean,
    direction?: "before" | "following" | "tail",
  ): Promise<void> {
    this.cancel();
    const key = JSON.stringify([target.scopeId, target.taskId, target.sessionId, agentId]);
    if (key !== this.targetKey) {
      this.targetKey = key;
      this.page.set(null);
      this.pages = [];
      this.newer.set([]);
      this.reasoningOpen.set(new Set());
      this.latestResult.set(undefined);
      this.resultOpen.set(false);
      this.assignmentTouched = false;
      this.assignmentOpen.set(false);
      this.loadedAt.set("");
      this.notice.set("");
      this.error.set("");
    }
    if (!this.open() || unreachable) {
      this.busy.set(false);
      return;
    }
    const generation = this.generation,
      requestId = crypto.randomUUID();
    this.request = { scope: target.scopeId, id: requestId, direction };
    this.busy.set(direction !== "tail");
    this.error.set("");
    const session = this.session();
    const result = session
      ? await this.readSession(target, session, before, requestId)
      : await this.client.agent(target.scopeId, {
        taskId: target.taskId,
        sessionId: target.sessionId,
        agentId,
        before,
        requestId,
      });
    if (generation !== this.generation) return;
    this.request = undefined;
    this.busy.set(false);
    if (direction === "tail" && !this.transcript()?.atEnd()) return;
    if (result.ok) {
      if (result.value.agentId !== agentId) {
        this.error.set("This agent changed. Refresh to read it again.");
        return;
      }
      if (result.value.availability === 'error' && this.page()?.items.length) {
        this.error.set(result.value.message || 'Could not refresh this agent’s transcript.');
        return;
      }
      const newer = this.newer().at(-1);
      const movedTail = direction === "following" && !newer?.cursor && newer?.first !== result.value.items[0]?.id;
      if (!before) {
        const rows = result.value.items;
        const boundary = rows.map(item => item.kind).lastIndexOf('user');
        const assistant = rows.slice(boundary + 1).filter(item => item.kind === 'assistant' && item.text.trim());
        const reported = result.value.reportedMessage;
        this.latestResult.set(reported ? { ...reported, reported: true } :
          result.value.history === 'partial' ? undefined :
          assistant.filter(item => item.assistantPhase === 'final').at(-1) ??
          assistant.filter(item => item.assistantPhase !== 'commentary').at(-1));
      }
      if (direction === "tail" && this.pages.at(-1)?.page.items[0]?.id === result.value.items[0]?.id) {
        this.pages[this.pages.length - 1] = { cursor: undefined, page: result.value };
      } else if (!direction || direction === "tail" || movedTail) {
        this.pages = [{ cursor: before, page: result.value }];
        this.newer.set([]);
        this.resetScroll = direction !== "tail";
      } else if (direction === "before") {
        this.pages.unshift({ cursor: before, page: result.value });
        while (this.pages.length > 4) {
          const removed = this.pages.pop()!;
          this.newer.update(cursors => [...cursors, { cursor: removed.cursor, first: removed.page.items[0]?.id }]);
        }
      } else {
        this.pages.push({ cursor: before, page: result.value });
        this.newer.update(cursors => cursors.slice(0, -1));
        while (this.pages.length > 4)
          this.pages.shift();
      }
      const items = [...new Map(this.pages.flatMap(value => value.page.items).map(item => [item.id, item])).values()];
      this.page.set({ ...result.value, items, before: this.pages[0]?.page.before ?? null,
        prompt: this.pages.find(page => !!page.page.prompt)?.page.prompt ?? "" });
      const retained = new Set(items.map(item => item.id));
      this.reasoningOpen.update(ids => new Set([...ids].filter(id => retained.has(id))));
      if (direction && direction !== "tail") this.windowRevision.update(value => value + 1);
      this.loadedAt.set(clock.format(Date.now()));
      // Short assignments read at a glance; long ones stay folded behind their preview.
      if (before === undefined && !this.assignmentTouched)
        this.assignmentOpen.set(!this.result() && result.value.prompt.length <= 480);
    } else this.error.set(result.error.message);
  }
}
