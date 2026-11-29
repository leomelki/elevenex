import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  effect,
  inject,
  input,
  output,
  signal,
  ElementRef,
  viewChild,
  afterRenderEffect,
} from "@angular/core";
import { OpensWhenBackComponent } from "../machines";
import type { SessionChatContent } from "@elevenex/shared";
import { SessionChatClient } from "../backend/session-chat-client.service";
import {
  ButtonComponent,
  IconButtonComponent,
  ModalLayerComponent,
} from "../ui";
import type { ChatSelection } from "./session-chat.store";

/** A bounded text reader for long messages and tool output. */
@Component({
  selector: "ex-session-chat-content",
  imports: [
    OpensWhenBackComponent,
    ModalLayerComponent,
    ButtonComponent,
    IconButtonComponent,
  ],
  templateUrl: "./session-chat-content.component.html",
  styleUrl: "./session-chat-content.component.css",
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SessionChatContentComponent {
  readonly selection = input.required<ChatSelection>();
  readonly itemId = input.required<string>();
  readonly toolOutput = input(false);
  readonly unreachable = input<string>();
  readonly reconnectRequested = output<void>();
  readonly closed = output<void>();
  readonly copyRequested = output<string>();
  readonly open = signal(true);
  readonly previousOffsets = signal<readonly number[]>([]);
  readonly offset = signal(0);
  readonly page = signal<SessionChatContent | null>(null);
  readonly canReturnToLoaded = computed(() => this.page()?.itemId === this.itemId());
  readonly visiblePage = computed(() => {
    const page = this.page();
    return page?.itemId === this.itemId() && page.part === "text" && page.offset === this.offset() ? page : null;
  });
  readonly busy = signal(true);
  readonly error = signal("");
  private readonly client = inject(SessionChatClient);
  private request: { scope: string; id: string } | undefined;
  private generation = 0;
  private readonly content = viewChild<ElementRef<HTMLElement>>('content');
  private positionPage = '';
  constructor() {
    afterRenderEffect(() => {
      const page = this.visiblePage();
      const content = this.content()?.nativeElement;
      if (!page || !content) return;
      const key = `${page.itemId}:${page.part}:${page.offset}`;
      if (key !== this.positionPage) content.scrollTop = 0;
      this.positionPage = key;
    });
    effect(() => {
      void this.load(
        this.selection(),
        this.itemId(),
        this.offset(),
      );
    });
    inject(DestroyRef).onDestroy(() => this.cancel());
  }
  private cancel(): void {
    this.generation++;
    if (this.request) this.client.cancel(this.request.scope, this.request.id);
    this.request = undefined;
  }
  close(): void {
    this.open.set(false);
    this.cancel();
  }
  next(): void {
    const next = this.page()?.nextOffset;
    if (next != null) {
      this.previousOffsets.update((offsets) => [...offsets, this.offset()]);
      this.offset.set(next);
    }
  }
  previous(): void {
    const offsets = this.previousOffsets();
    const offset = offsets.at(-1);
    if (offset !== undefined) {
      this.offset.set(offset);
      this.previousOffsets.set(offsets.slice(0, -1));
    }
  }
  returnToLoaded(): void {
    const page = this.page();
    if (page && this.canReturnToLoaded()) {
      this.offset.set(page.offset);
    }
  }
  reload(): void {
    void this.load(
      this.selection(),
      this.itemId(),
      this.offset(),
    );
  }
  private async load(
    target: ChatSelection,
    itemId: string,
    offset: number,
  ): Promise<void> {
    this.cancel();
    if (!this.open() || this.unreachable()) {
      this.busy.set(false);
      return;
    }
    const generation = this.generation,
      requestId = crypto.randomUUID();
    this.request = { scope: target.scopeId, id: requestId };
    this.busy.set(true);
    this.error.set("");
    const result = await this.client.content(target.scopeId, {
      taskId: target.taskId,
      sessionId: target.sessionId,
      itemId,
      part: "text",
      offset,
      requestId,
    });
    if (generation !== this.generation) return;
    this.request = undefined;
    this.busy.set(false);
    if (result.ok) this.page.set(result.value);
    else this.error.set(result.error.message);
  }
}
