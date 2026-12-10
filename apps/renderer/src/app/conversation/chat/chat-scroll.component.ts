import {
  afterNextRender,
  afterRenderEffect,
  contentChildren,
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  effect,
  inject,
  Injector,
  input,
  output,
  signal,
  viewChild,
  ElementRef,
} from "@angular/core";
import {
  ButtonComponent,
  IconComponent,
  TooltipDirective,
} from "../../ui";
import { MessageComponent } from "./message.component";
import { ChatSendScroll } from "./chat-send-scroll";
import type { ChatHistoryRequest } from "../conversation.models";
interface Reminder {
  readonly id: string;
  readonly text: string;
  readonly sender?: string;
}
interface ReadingAnchor {
  readonly element: Element;
  readonly top: number;
  readonly rowId: string | null;
  readonly anchorId: string | null;
}
/** Resting on the reminder this long reads as intent; passing over it doesn't.
 * The capsule's charge transition in CSS lasts exactly as long. */
const PEEK_DELAY = 320;
const SCROLL_SETTLE_MS = 100;
const READER_HISTORY_MARGIN = 64;
const historyMargin = (height: number) => Math.min(480, height * 0.75);

/** Find the first ordered edge below a reading line. Most frames retain the
 * same neighbors. Check their live bounds, then binary-search only on a jump. */
function firstBelow(elements: ArrayLike<Element>, edge: 'top' | 'bottom', line: number, previous: number): number {
  const below = (index: number) => elements[index]!.getBoundingClientRect()[edge] > line;
  const hint = Math.min(previous, elements.length);
  let low = 0, high = elements.length;
  if (hint > 0 && below(hint - 1)) high = hint - 1;
  else if (hint < high && !below(hint)) low = hint + 1;
  else return hint;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (below(mid)) high = mid;
    else low = mid + 1;
  }
  return low;
}

@Component({
  selector: "ex-chat-scroll",
  imports: [ButtonComponent, IconComponent, TooltipDirective],
  templateUrl: "./chat-scroll.component.html",
  styleUrl: "./chat-scroll.component.css",
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ChatScrollComponent {
  private readonly messageViews = contentChildren(MessageComponent, { descendants: true });
  private readonly mounted = new WeakSet<MessageComponent>();
  private contentReady = false;
  private renderedMessages?: readonly MessageComponent[];
  private paintedTail?: { readonly element: Element; readonly top: number };
  private sendScroll?: ChatSendScroll;
  private arrivingMessages: readonly MessageComponent[] = [];
  readonly historyBefore = input(false);
  readonly historyAfter = input(false);
  readonly historyLoading = input(false);
  readonly initialHistoryPrefetch = input(true);
  readonly historyError = input("");
  readonly historyRevision = input(0);
  readonly historyRequested = output<ChatHistoryRequest>();
  readonly historyCancelled = output<void>();
  readonly latestRequested = output<void>();
  private readingAnchors: readonly ReadingAnchor[] = [];
  private followingEnd = true;
  private lastFollowingTop = 0;
  private previousFollowTop: number | undefined;
  private paintedRevision = 0;
  private historyPending = false;
  private lastHistoryDirection: "before" | "following" = "before";
  private historyBudget = 0;
  private requestedHeight = 0;
  private disclosure?: {
    readonly anchor: HTMLElement;
    readonly turn: Element;
    readonly top: number;
    settledFrames: number;
  };
  private historyIntent: ChatHistoryRequest = { direction: "before", source: "prefetch" };
  private nativeScrollOrigin: number | undefined;
  onViewportWheel(event: WheelEvent): void {
    if (event.defaultPrevented || event.ctrlKey || !event.deltaY || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
    const viewport = this.viewport().nativeElement;
    // Code, tool output and media can own their own scroll area inside a turn.
    // Only use the wheel for history when it can reach the outer viewport.
    let target = event.target instanceof Element ? event.target : null;
    while (target && target !== viewport) {
      const remaining = target.scrollHeight - target.clientHeight;
      if (remaining > 0) {
        const style = getComputedStyle(target);
        const scrollable = style.overflowY === "auto" || style.overflowY === "scroll";
        const canMove = event.deltaY < 0 ? target.scrollTop > 0 : remaining - target.scrollTop > 1;
        if (scrollable && (canMove || style.overscrollBehaviorY === "contain" || style.overscrollBehaviorY === "none")) return;
      }
      target = target.parentElement;
    }
    this.beginHistoryScroll(event.deltaY < 0 ? "before" : "following");
  }
  onViewportPointerDown(event: PointerEvent): void {
    const viewport = this.viewport().nativeElement;
    const gutter = viewport.getBoundingClientRect().left + viewport.clientWidth;
    // A disclosure click must not arm paging. Touch and scrollbar gestures
    // get their direction from the first actual movement of the viewport.
    this.nativeScrollOrigin = undefined;
    if (event.pointerType === "mouse" && event.clientX < gutter) return;
    this.nativeScrollOrigin = viewport.scrollTop;
    this.disclosure = undefined;
    this.interruptSendReveal();
  }
  clearPointerScroll(): void {
    this.nativeScrollOrigin = undefined;
  }
  private beginHistoryScroll(direction: "before" | "following"): void {
    this.deferScrollUpdates();
    this.nativeScrollOrigin = undefined;
    this.disclosure = undefined;
    this.historyIntent = { direction, source: "reader" };
    if (direction !== this.lastHistoryDirection) this.cancelPendingHistory();
    this.historyBudget = 4;
    this.interruptSendReveal();
    if (direction === 'before' && this.viewport().nativeElement.scrollTop > 0)
      this.followingEnd = false;
    if (this.contentReady) this.scheduleMeasure();
  }

  /** Inline evidence grows below its control, even when the reply was pinned
   * to the end. Its layout is also independent of new-message indicators. */
  keepDisclosurePosition(anchor: HTMLElement): void {
    const turn = anchor.closest('ex-turn');
    if (!this.contentReady || !turn || !this.host.contains(anchor)) return;
    const view = this.viewport().nativeElement.getBoundingClientRect();
    const bounds = anchor.getBoundingClientRect();
    if (bounds.bottom <= view.top || bounds.top >= view.bottom) return;
    this.cancelPendingHistory();
    this.historyBudget = 0;
    if (this.disclosure?.anchor === anchor) this.disclosure.settledFrames = 0;
    else this.disclosure = {
      anchor, turn, settledFrames: 0,
      top: bounds.top - view.top,
    };
    this.scheduleMeasure();
  }

  private rememberPosition(): void {
    if (!this.contentReady) return;
    let tail = this.content().nativeElement.lastElementChild;
    // Projection slots can leave a persistent empty decision wrapper at the
    // bottom. Anchoring that wrapper would jump straight over the new exchange.
    while (tail && !tail.matches('ex-turn, [data-user-message]'))
      tail = tail.previousElementSibling;
    this.paintedTail = tail ? { element: tail, top: tail.getBoundingClientRect().top } : undefined;
  }

  private revealArrivals(): void {
    const messages = this.messageViews();
    if (messages === this.renderedMessages) return;
    this.renderedMessages = messages;
    if (this.arrivingMessages.length && this.arrivingMessages.every(message => !message.element.isConnected))
      this.interruptSendReveal();
    const arrivals = messages.filter(message => !this.mounted.has(message));
    if (!arrivals.length) return;
    const fresh = arrivals.filter(message => message.isNew() && message.role() === "user");
    if (fresh.length && (this.followingEnd || fresh.some(message => message.revealOnArrival()))) {
      this.disclosure = undefined;
      this.interruptSendReveal();
      const viewport = this.viewport().nativeElement;
      const anchor = this.paintedTail;
      // A bounded history refresh can remove rows above us in the same render.
      // Preserve the last painted row, including the browser's anchoring offset.
      const from = Math.max(0, anchor?.element.isConnected
        ? viewport.scrollTop + anchor.element.getBoundingClientRect().top - anchor.top
        : viewport.scrollTop);
      const end = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
      this.arrivingMessages = fresh;
      if (Math.abs(end - from) > 1 && !this.reducedMotion() && typeof viewport.animate === "function") {
        const style = getComputedStyle(viewport);
        this.atEnd.set(true);
        this.unread.set(false);
        this.sendScroll = new ChatSendScroll(
          viewport, from,
          parseFloat(style.getPropertyValue("--dur-glide")) || 340,
          style.getPropertyValue("--ease-in-out").trim() || "ease-in-out",
          parseFloat(style.getPropertyValue("--dur-fast")) || 140,
          () => {
            this.sendScroll = undefined;
            this.lastScrollHeight = viewport.scrollHeight;
            this.updatePosition();
            this.scheduleMeasure();
          },
        );
      } else {
        viewport.scrollTop = viewport.scrollHeight;
        this.updatePosition();
      }
      this.lastScrollHeight = viewport.scrollHeight;
    }
    for (const message of arrivals) {
      this.mounted.add(message);
      message.playArrival();
    }
  }

  interruptSendReveal(): void {
    this.sendScroll?.cancel();
    this.sendScroll = undefined;
    for (const message of this.arrivingMessages) message.finishArrival();
    this.arrivingMessages = [];
    if (this.contentReady) this.updatePosition();
  }

  onViewportKey(event: KeyboardEvent): void {
    if (event.target === event.currentTarget &&
      ["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)) {
      this.beginHistoryScroll(["ArrowUp", "PageUp", "Home"].includes(event.key) || (event.key === " " && event.shiftKey)
        ? "before" : "following");
    }
  }
  readonly startAtEnd = input(true);
  readonly reminder = input(true);
  readonly activeExchange = output<string>();
  readonly atEnd = signal(true);
  readonly pin = signal<Reminder | null>(null);
  /** One line at rest; resting the pointer on it (or focusing it) reveals three. */
  readonly peek = signal(false);
  /** The pointer rests on a clipped prompt: the capsule charges before it opens. */
  readonly arming = signal(false);
  private peekTimer: ReturnType<typeof setTimeout> | null = null;
  private surfaceMorph: Animation | null = null;
  readonly unread = signal(false);
  readonly returnLabel = computed(() =>
    this.unread() ? "New messages. Scroll to bottom" : "Scroll to bottom",
  );
  readonly viewport =
    viewChild.required<ElementRef<HTMLDivElement>>("viewport");
  readonly content = viewChild.required<ElementRef<HTMLDivElement>>("content");
  private readonly reminderElement = viewChild<ElementRef<HTMLElement>>("reminderElement");
  private readonly destroy = inject(DestroyRef);
  private readonly injector = inject(Injector);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private messages: HTMLElement[] = [];
  private nextPromptIndex = 0;
  private firstVisibleAnchor = 0;
  private anchors?: NodeListOf<Element>;
  private readonly rows = new WeakMap<Element, NodeListOf<Element>>();
  private scrollbarWidth = -1;
  private frame: number | null = null;
  private scrollSettleTimer?: ReturnType<typeof setTimeout>;
  private publishedActive = "";
  private lastScrollHeight = 0;
  private lastViewportHeight = 0;
  private highlight: Animation | null = null;
  private readonly motion = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null;
  constructor() {
    effect(() => {
      // The owner decides whether its opening window needs filling. Explicit
      // scroll intent replenishes the budget independently of that policy.
      const prefetch = this.initialHistoryPrefetch();
      if (this.historyIntent.source === "prefetch") this.historyBudget = prefetch ? 4 : 0;
      if (this.contentReady) this.scheduleMeasure();
    });
    effect(() => {
      this.reminder();
      this.historyLoading();
      this.historyError();
      if (this.contentReady) this.scheduleMeasure();
    });
    afterRenderEffect(() => {
      const revision = this.historyRevision();
      if (this.contentReady && this.paintedRevision !== revision) {
        const viewport = this.viewport().nativeElement;
        if (this.followingEnd && !this.historyAfter()) {
          // A short tail can prefetch older history while still pinned. Its
          // first partial turn may be replaced when its prompt arrives, so no
          // retained DOM anchor can keep the latest reply in place.
          viewport.scrollTop = viewport.scrollHeight;
        } else {
          // Account for native scroll anchoring instead of adding a height delta
          // twice. This also handles removing content at the opposite edge.
          const retained = this.findReadingAnchor();
          if (retained) {
            const delta = retained.element.getBoundingClientRect().top - retained.top;
            if (Math.abs(delta) >= 0.5) viewport.scrollTop += delta;
          }
        }
        this.paintedRevision = revision;
        this.lastScrollHeight = viewport.scrollHeight;
        this.updatePosition();
        this.scheduleMeasure();
      }
      if (!this.historyLoading() && this.historyPending) {
        this.historyPending = false;
        // Hidden work is not progress towards filling the viewport. Repeated
        // reads here can walk an entire long turn without the reader moving.
        if (this.viewport().nativeElement.scrollHeight <= this.requestedHeight)
          this.historyBudget = 0;
        this.scheduleMeasure();
      }
    });
    afterRenderEffect(() => this.revealArrivals());
    this.destroy.onDestroy(() => {
      clearTimeout(this.scrollSettleTimer);
      this.endPeek();
      this.surfaceMorph?.cancel();
      this.highlight?.cancel();
      this.sendScroll?.cancel();
      for (const message of this.arrivingMessages) message.finishArrival();
    });
    afterNextRender(() => {
      this.contentReady = true;
      this.paintedRevision = this.historyRevision();
      const viewport = this.viewport().nativeElement;
      const content = this.content().nativeElement;
      this.refreshMessages();
      this.atEnd.set(this.startAtEnd());
      this.followingEnd = this.startAtEnd();
      if (this.startAtEnd()) viewport.scrollTop = viewport.scrollHeight;
      this.lastScrollHeight = viewport.scrollHeight;
      this.lastViewportHeight = viewport.clientHeight;
      const resize = new ResizeObserver(() => this.scheduleMeasure());
      resize.observe(content);
      resize.observe(viewport);
      const mutations = new MutationObserver((records) => {
        // The size observer handles growth inside a row. A new Markdown span
        // or tool detail leaves the ordered scroll anchors valid.
        let structureChanged = false;
        let promptsChanged = false;
        for (const record of records) {
          const target = record.target;
          if (!(target instanceof Element) || target.closest('[data-chat-row]')) continue;
          const turn = target.closest('[data-chat-anchor]');
          for (const nodes of [record.addedNodes, record.removedNodes]) {
            for (const node of nodes) {
              if (!(node instanceof Element)) continue;
              if (turn) {
                if (node.matches('[data-chat-row]') || node.querySelector('[data-chat-row]')) {
                  this.rows.delete(turn);
                  structureChanged = true;
                }
                continue;
              }
              if (node.matches('[data-chat-anchor]') || node.querySelector('[data-chat-anchor]')) {
                this.anchors = undefined;
                structureChanged = true;
              }
              if (node.matches('[data-user-message]') || node.querySelector('[data-user-message]'))
                promptsChanged = true;
            }
          }
        }
        if (promptsChanged) this.refreshMessages();
        if (structureChanged || promptsChanged) this.scheduleMeasure();
      });
      mutations.observe(content, { childList: true, subtree: true });
      // These high-frequency events update signals only at actual UI boundaries.
      // A template listener would also mark the view dirty on every event.
      const onScroll = () => this.onScroll();
      const onWheel = (event: WheelEvent) => this.onViewportWheel(event);
      viewport.addEventListener('scroll', onScroll, { passive: true });
      viewport.addEventListener('wheel', onWheel, { passive: true });
      this.destroy.onDestroy(() => {
        viewport.removeEventListener('scroll', onScroll);
        viewport.removeEventListener('wheel', onWheel);
        resize.disconnect();
        mutations.disconnect();
        if (this.frame !== null) cancelAnimationFrame(this.frame);
      });
      this.measure();
    });
  }
  onScroll(): void {
    const viewport = this.viewport().nativeElement;
    const top = viewport.scrollTop;
    if (this.scrollSettleTimer !== undefined) this.deferScrollUpdates();
    if (this.nativeScrollOrigin !== undefined && top !== this.nativeScrollOrigin)
      this.beginHistoryScroll(top < this.nativeScrollOrigin ? "before" : "following");
    // Layout can move the end after the last bottom write or restore its
    // starting offset. Keep following at either position while reconciling.
    const layoutPending = this.followingEnd && !this.historyAfter() && !this.disclosure &&
      (top === this.previousFollowTop || (top === this.lastFollowingTop &&
        (viewport.scrollHeight !== this.lastScrollHeight ||
          viewport.clientHeight !== this.lastViewportHeight)));
    if (!this.sendScroll && !layoutPending) this.updatePosition();
    this.cancelDistantHistory();
    // A held page can resolve before the next animation frame. Keep the latest
    // reader position for that handoff, even during a fast scroll.
    if (this.historyLoading()) this.rememberReadingAnchor();
    this.scheduleMeasure();
  }
  private updatePosition(): void {
    const viewport = this.viewport().nativeElement;
    const height = viewport.scrollHeight;
    const top = viewport.scrollTop;
    const gap = height - top - viewport.clientHeight;
    this.followingEnd = !this.historyAfter() && gap <= 1;
    if (this.followingEnd) this.lastFollowingTop = top;
    else this.previousFollowTop = undefined;
    this.atEnd.set(!this.historyAfter() && gap < 40);
    if (this.atEnd()) this.unread.set(false);
  }
  startPeek(event: PointerEvent): void {
    // Touch has no resting pointer; a tap is a jump, not a peek. A prompt that
    // already fits has nothing to reveal, so it must not promise to open.
    if (event.pointerType !== "mouse" || this.peekTimer !== null || this.peek() || !this.promptClipped()) return;
    this.arming.set(!this.reducedMotion());
    this.peekTimer = setTimeout(() => {
      this.peekTimer = null;
      this.setPeek(true);
    }, PEEK_DELAY);
  }
  /** Keyboard focus opens at once; a click's focus doesn't. */
  peekOnFocus(event: FocusEvent): void {
    if (event.target instanceof HTMLElement && event.target.matches(":focus-visible") && this.promptClipped())
      this.setPeek(true);
  }
  endPeek(): void {
    if (this.peekTimer !== null) clearTimeout(this.peekTimer);
    this.peekTimer = null;
    this.setPeek(false);
  }
  private promptClipped(): boolean {
    const quote = this.reminderElement()?.nativeElement.querySelector<HTMLElement>(".quote");
    return !!quote && quote.scrollHeight > quote.clientHeight + 1;
  }
  private setPeek(open: boolean): void {
    this.arming.set(false);
    if (this.peek() === open) return;
    // Opening releases the charge on a spring; closing settles without bounce.
    if (this.pin() && !this.reducedMotion())
      this.morphSurface(open ? "--dur-deliberate" : "--dur-base", open ? "--ease-spring" : "--ease-out");
    this.peek.set(open);
  }
  scrollToMessage(id: string): void {
    this.disclosure = undefined;
    this.interruptSendReveal();
    const target = this.messages.find(
      (message) => message.dataset["userMessage"] === id,
    ) ?? this.content().nativeElement.querySelector<HTMLElement>(
      `[data-chat-anchor="${CSS.escape(id + ':prompt')}"], [data-chat-anchor="${CSS.escape(id + ':reply')}"]`,
    );
    if (!target) return;
    this.revealAnchor(target);
  }

  revealAgentAnchor(target: HTMLElement): void {
    this.disclosure = undefined;
    this.interruptSendReveal();
    if (target.tabIndex < 0 && !target.hasAttribute('tabindex')) target.tabIndex = -1;
    target.focus({ preventScroll: true });
    this.revealAnchor(target);
  }

  /** Jump to the answer itself. A long turn can place its prompt and work
   * several screens above it. Leave space for the pinned prompt to appear. */
  focusReply(id: string): void {
    const target = this.content().nativeElement.querySelector<HTMLElement>(
      '[data-chat-anchor="' + CSS.escape(id + ':reply') + '"] [data-chat-answer]',
    );
    if (!target) return;
    this.disclosure = undefined;
    this.interruptSendReveal();
    target.focus({ preventScroll: true });
    const reminder = this.reminderElement()?.nativeElement.offsetHeight ?? 0;
    this.revealAnchor(target, Math.max(64, reminder + 16));
  }

  private revealAnchor(target: HTMLElement, inset = 24): void {
    const viewport = this.viewport().nativeElement;
    const top = Math.max(0,
      target.getBoundingClientRect().top -
      viewport.getBoundingClientRect().top +
      viewport.scrollTop - inset);
    if (top < viewport.scrollHeight - viewport.clientHeight - 1)
      this.followingEnd = false;
    if (!this.reducedMotion()) this.deferScrollUpdates();
    viewport.scrollTo({
      top,
      behavior: this.reducedMotion() ? "instant" : "smooth",
    });
    if (!this.reducedMotion()) {
      this.highlight?.cancel();
      this.highlight = target.animate(
        [{ boxShadow: "var(--focus-ring)" }, { boxShadow: "none" }],
        { duration: 700, easing: "ease-out" },
      );
    }
  }
  scrollToEnd(behavior: ScrollBehavior = "smooth"): void {
    this.disclosure = undefined;
    this.interruptSendReveal();
    const viewport = this.viewport().nativeElement;
    // Keep the return control present until native smooth scrolling arrives.
    // Claiming the end early would hide/reveal it on intermediate scroll events.
    if (behavior === "instant" || this.reducedMotion()) {
      viewport.scrollTop = viewport.scrollHeight;
      this.updatePosition();
    } else {
      this.deferScrollUpdates();
      viewport.scrollTo({ top: viewport.scrollHeight, behavior });
    }
  }
  returnToEnd(): void {
    // The control becomes inert at the end. Move focus to the transcript first
    // so keyboard readers retain a useful location after it leaves.
    this.viewport().nativeElement.focus({ preventScroll: true });
    if (this.historyAfter()) this.latestRequested.emit();
    else this.scrollToEnd();
  }
  retryHistory(): void {
    this.viewport().nativeElement.focus({ preventScroll: true });
    this.historyBudget = 4;
    this.historyIntent = { direction: this.lastHistoryDirection, source: "reader" };
    this.requestHistory(this.historyIntent);
  }
  private rememberReadingAnchor(view = this.viewport().nativeElement.getBoundingClientRect()): void {
    if (view.height <= 0) return;
    const { top, bottom } = view;
    const children = this.anchors ??= this.content().nativeElement.querySelectorAll("[data-chat-anchor]");
    // The DOM is bounded by the connected owner's transcript window. Keep the
    // first visible stable row, including a reply whose prompt is off screen.
    this.firstVisibleAnchor = firstBelow(children, 'bottom', top, this.firstVisibleAnchor);
    // A turn may grow above the answer as older work arrives. Anchor the actual
    // visible rows. A reset can fold or evict the first one while its neighbors
    // are still in view.
    const anchors: ReadingAnchor[] = [];
    for (let index = this.firstVisibleAnchor; index < children.length && anchors.length < 6; index++) {
      const turn = children[index]!;
      const bounds = turn.getBoundingClientRect();
      if (bounds.top >= bottom) break;
      const anchorId = turn.getAttribute('data-chat-anchor');
      let rows = this.rows.get(turn);
      if (!rows) {
        rows = turn.querySelectorAll('[data-chat-row]');
        this.rows.set(turn, rows);
      }
      const first = firstBelow(rows, 'bottom', top, 0);
      for (let i = first; i < rows.length; i++) {
        const row = rows[i]!;
        const rect = row.getBoundingClientRect();
        if (rect.top >= bottom || anchors.length >= 6) break;
        if (rect.height > 0 && rect.bottom > top)
          anchors.push({ element: row, top: rect.top, rowId: row.getAttribute('data-chat-row'), anchorId });
      }
      if (!anchors.some(anchor => anchor.anchorId === anchorId) && bounds.height > 0)
        anchors.push({ element: turn, top: bounds.top, rowId: null, anchorId });
    }
    this.readingAnchors = anchors;
  }
  private findReadingAnchor(): ReadingAnchor | undefined {
    const content = this.content().nativeElement;
    for (const anchor of this.readingAnchors) {
      if (anchor.element.isConnected && anchor.element.getBoundingClientRect().height > 0) return anchor;
      const turn = anchor.anchorId
        ? content.querySelector(`[data-chat-anchor="${CSS.escape(anchor.anchorId)}"]`) : null;
      const selector = anchor.rowId ? `[data-chat-row="${CSS.escape(anchor.rowId)}"]` : null;
      // Hydrating a prompt can change the partial turn's outer identity.
      // Generated summary keys (like the default answer key) belong to a turn.
      const local = anchor.rowId === '$answer' || anchor.element.hasAttribute('data-work-section');
      const element = selector
        ? turn?.querySelector(selector) ?? (local ? null : content.querySelector(selector))
        : turn;
      if (element && element.getBoundingClientRect().height > 0) return { ...anchor, element };
    }
    return undefined;
  }
  private requestHistory(intent: ChatHistoryRequest): void {
    if (this.historyLoading() || this.historyPending) return;
    const { direction } = intent;
    this.interruptSendReveal();
    this.rememberReadingAnchor();
    this.lastHistoryDirection = direction;
    this.historyPending = true;
    // A collapsed page may add no scrollable content. Chaining more reads in
    // that case can evict the answer still in view. Overflowing conversations
    // prefetch once per gesture; only an underfilled viewport chains pages.
    const viewport = this.viewport().nativeElement;
    this.requestedHeight = viewport.scrollHeight;
    this.historyBudget = this.requestedHeight > viewport.clientHeight ? 0 : this.historyBudget - 1;
    // Loading above a pinned tail must not relinquish end following. An actual
    // reader scroll updates atEnd normally while the request is pending.
    if (direction === 'following') {
      this.followingEnd = false;
      this.atEnd.set(false);
    }
    this.historyRequested.emit(intent);
  }
  private cancelDistantHistory(): void {
    if (!this.historyPending || !this.historyLoading()) return;
    const { clientHeight: height, scrollTop: top, scrollHeight: contentHeight } = this.viewport().nativeElement;
    const distance = this.lastHistoryDirection === "before" ? top : contentHeight - top - height;
    // A quick reversal during a held read can put the reader inside the part
    // of the window that the pending page would evict. Allow nearby scrolling.
    if (distance <= height + historyMargin(height)) return;
    this.cancelPendingHistory();
  }
  private cancelPendingHistory(): void {
    if (this.historyPending && this.historyLoading()) {
      this.historyPending = false;
      this.historyBudget = 0;
      this.historyCancelled.emit();
    }
  }
  private refreshMessages(): void {
    this.messages = Array.from(
      this.content().nativeElement.querySelectorAll<HTMLElement>(
        "[data-user-message]",
      ),
    );
  }
  private scheduleMeasure(): void {
    if (this.frame !== null) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = null;
      this.measure();
    });
  }
  private measure(): void {
    const viewport = this.viewport().nativeElement;
    const revealing = this.maintainDisclosurePosition(viewport);
    const height = viewport.scrollHeight;
    const top = viewport.scrollTop;
    const contentChanged = height !== this.lastScrollHeight;
    const resized = viewport.clientHeight !== this.lastViewportHeight;
    const restored = top === this.previousFollowTop;
    this.previousFollowTop = undefined;
    if (this.sendScroll) this.sendScroll.reconcile();
    else if (!revealing && (resized || contentChanged || restored) && this.followingEnd) {
      const from = viewport.scrollTop;
      viewport.scrollTop = viewport.scrollHeight;
      if (viewport.scrollTop !== from) this.previousFollowTop = from;
    } else if (height > this.lastScrollHeight && !revealing) this.unread.set(true);
    this.lastScrollHeight = height;
    this.lastViewportHeight = viewport.clientHeight;
    if (!this.sendScroll) this.updatePosition();
    const scrollbar = viewport.offsetWidth - viewport.clientWidth;
    if (scrollbar !== this.scrollbarWidth) {
      // The reminder's scrim stops at the scrollbar instead of fading it.
      this.scrollbarWidth = scrollbar;
      this.host.style.setProperty("--scrollbar-width", `${scrollbar}px`);
    }
    const bounds = viewport.getBoundingClientRect();
    this.measurePrompts(bounds);
    this.rememberPosition();
    this.rememberReadingAnchor(bounds);
    const canPage = this.historyIntent.source === 'prefetch' || this.scrollSettleTimer === undefined;
    if (canPage && !this.historyError() && !this.sendScroll && !revealing && this.historyBudget > 0 && viewport.clientHeight > 0) {
      // Move the bounded window only at its edge. Paging from deeper in the
      // transcript may evict material the reader is about to scroll into.
      const margin = this.historyIntent.source === 'reader'
        ? READER_HISTORY_MARGIN : historyMargin(viewport.clientHeight);
      const underfilled = height <= viewport.clientHeight;
      if (this.historyIntent.direction === "before" && this.historyBefore() && top < margin &&
          (this.historyIntent.source === 'reader' || !this.atEnd() || underfilled))
        this.requestHistory(this.historyIntent);
      else if (this.historyIntent.direction === "following" && this.historyAfter() &&
          height - top - viewport.clientHeight < margin)
        this.requestHistory(this.historyIntent);
    }
  }
  private maintainDisclosurePosition(viewport: HTMLDivElement): boolean {
    const disclosure = this.disclosure;
    if (!disclosure || !disclosure.anchor.isConnected || this.sendScroll) {
      this.disclosure = undefined;
      return false;
    }
    const top = disclosure.anchor.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
    if (Math.abs(top - disclosure.top) > 1) viewport.scrollTop += top - disclosure.top;
    const animating = disclosure.turn.getAnimations?.({ subtree: true }).some(animation =>
      animation.playState !== 'finished' && animation.playState !== 'idle' &&
      Number.isFinite(animation.effect?.getComputedTiming().endTime));
    // Give newly rendered CSS transitions a paint to start. ResizeObserver
    // drives the rest of the movement, including interrupted folds.
    if (animating) disclosure.settledFrames = 0;
    else if (++disclosure.settledFrames < 2) this.scheduleMeasure();
    else this.disclosure = undefined;
    return true;
  }
  private measurePrompts(viewport: DOMRect): void {
    this.nextPromptIndex = firstBelow(this.messages, 'top', viewport.top + 16, this.nextPromptIndex);
    const candidate = this.messages[this.nextPromptIndex - 1];
    const id = candidate?.dataset["userMessage"] ?? "";
    // Wait until the gesture ends before recycling markers under the reader.
    if (this.scrollSettleTimer !== undefined) return;
    if (id !== this.publishedActive) {
      this.publishedActive = id;
      this.activeExchange.emit(id);
    }
    if (!this.reminder()) { this.setReminder(null); return; }
    // Both probes use the same ordered prompts. If a later prompt starts
    // inside the upper reading area, it is still visible and needs no reminder.
    const probe = viewport.top + Math.min(160, Math.max(48, viewport.height * 0.28));
    const retained = this.pin()?.id === id;
    // A small buffer prevents a barely clipped prompt from immediately being
    // repeated. Relax it by 24px on return to avoid flickering at the boundary.
    const distance = Math.min(96, Math.max(48, viewport.height * 0.12));
    const next = this.messages[this.nextPromptIndex];
    const useful = candidate && viewport.height >= 240 &&
      (!next || next.getBoundingClientRect().top > probe) &&
      viewport.top - candidate.getBoundingClientRect().bottom >= distance - (retained ? 24 : 0);
    const sender = candidate?.dataset['agentPrompt'];
    const text = useful && sender ? 'Message from ' + sender : useful
      ? (candidate.querySelector(".content")?.textContent ?? candidate.textContent)?.trim() ?? ""
      : "";
    this.setReminder(text ? { id, text, sender } : null);
  }
  private deferScrollUpdates(): void {
    clearTimeout(this.scrollSettleTimer);
    this.scrollSettleTimer = setTimeout(() => {
      this.scrollSettleTimer = undefined;
      this.scheduleMeasure();
    }, SCROLL_SETTLE_MS);
  }
  private setReminder(reminder: Reminder | null): void {
    if (!reminder && this.reminderElement()?.nativeElement.contains(document.activeElement))
      this.viewport().nativeElement.focus({ preventScroll: true });
    const current = this.pin();
    if (current?.id === reminder?.id && current?.text === reminder?.text) return;
    if (!reminder) this.endPeek();
    this.surfaceMorph?.cancel();
    this.pin.set(reminder);
  }
  /** Ease the capsule between its resting and expanded line clamps. */
  private morphSurface(duration: string, easing: string): void {
    const surface = this.reminderElement()?.nativeElement.querySelector<HTMLElement>(".surface");
    if (!surface || typeof surface.animate !== "function") return;
    // Layout sizes ignore the charge's scale but include a running morph.
    const from = { width: surface.offsetWidth, height: surface.offsetHeight };
    this.surfaceMorph?.cancel();
    afterNextRender(() => {
      const to = { width: surface.offsetWidth, height: surface.offsetHeight };
      if (!surface.isConnected ||
        (Math.abs(to.width - from.width) < 2 && Math.abs(to.height - from.height) < 2)) return;
      const style = getComputedStyle(surface);
      this.surfaceMorph = surface.animate(
        [
          { width: `${from.width}px`, height: `${from.height}px`, overflow: "clip" },
          { width: `${to.width}px`, height: `${to.height}px`, overflow: "clip" },
        ],
        {
          duration: parseFloat(style.getPropertyValue(duration)) || 280,
          easing: style.getPropertyValue(easing).trim() || "ease-out",
        },
      );
    }, { injector: this.injector });
  }
  private reducedMotion(): boolean {
    return this.motion?.matches ?? false;
  }
}
