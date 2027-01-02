import { NgTemplateOutlet } from '@angular/common';
import { AgentAssignmentComponent } from '../agents/agent-assignment.component';
import { ChatRows, isAgentEvent } from '../agents/agent-returns';
import { AgentReturnsComponent } from '../agents/agent-returns.component';
import type { ChatGoal } from '../agents/agent-returns.models';
import type { AgentWorkIntent } from '../agents/agent-work.models';
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  input,
  linkedSignal,
  output,
  signal,
  viewChild,
} from "@angular/core";
import type {
  ChatExchange,
  ChatHistoryRequest,
  TurnAction,
  TurnWorkAction,
  TurnWorkToggle,
  TurnNavigationItem,
} from "../conversation.models";
import type { ToolContentRequest, ToolDetailsProvider, ToolImageProvider } from '../tool-presentation';
import type { MarkdownAssetResolver } from "../markdown/markdown-parser";
import { TurnComponent } from "../turns/turn.component";
import { TurnNavComponent } from "../turns/turn-nav.component";
import { ChatScrollComponent } from "./chat-scroll.component";
import { MessageComponent } from "./message.component";
import { AttachmentsComponent } from "./attachments.component";
import { MentionComponent } from '../composer/mention.component';
import { ElementProseComponent } from '../element/element-prose.component';

function navigationState(exchange: ChatExchange): TurnNavigationItem['state'] {
  if (exchange.status === 'live') return 'live';
  if (exchange.status === 'failed') return 'attention';
  return exchange.files?.length ? 'changes' : undefined;
}

/** What people said. The turns that agents began belong to the message before them, which shows how they are doing. */
function navigationItems(exchanges: readonly ChatExchange[]): TurnNavigationItem[] {
  const items: TurnNavigationItem[] = [];
  for (const exchange of exchanges) {
    const state = navigationState(exchange), last = items.at(-1);
    if (!last || !isAgentEvent(exchange)) items.push({ id: exchange.id, label: exchange.prompt, state });
    else items[items.length - 1] = { ...last, state: state ?? (last.state === 'changes' ? last.state : undefined) };
  }
  return items;
}

@Component({
  selector: "ex-chat",
  imports: [
    NgTemplateOutlet,
    AgentAssignmentComponent,
    AgentReturnsComponent,
    AttachmentsComponent,
    TurnComponent,
    TurnNavComponent,
    ChatScrollComponent,
    MessageComponent,
    MentionComponent,
    ElementProseComponent,
  ],
  templateUrl: "./chat.component.html",
  styleUrl: "./chat.component.css",
  host: { "[class.center-composer]": "centerComposer()", "[class.composer-only]": "composerOnly()" },
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ChatComponent {
  readonly centerComposer = input(false);
  readonly composerOnly = input(false);
  readonly taskId = input<number>();
  readonly historyBefore = input(false);
  readonly historyAfter = input(false);
  readonly historyLoading = input(false);
  readonly initialHistoryPrefetch = input(true);
  readonly historyError = input("");
  readonly historyRevision = input(0);
  readonly historyRequested = output<ChatHistoryRequest>();
  readonly historyCancelled = output<void>();
  readonly latestRequested = output<void>();
  readonly exchanges = input<readonly ChatExchange[]>([]);
  readonly promptEditing = input(false);
  readonly promptEditDisabledReason = input('');
  readonly promptEditRequested = output<string>();
  readonly actions = input<readonly TurnAction[]>(['side-chat', 'fork', 'copy']);
  readonly reach = input<{ readonly machine: string; readonly since: number }>();
  readonly stoppable = input(true);
  readonly retryable = input(true);
  readonly copiedCode = input<string | null>(null);
  readonly toolContentRequested = output<ToolContentRequest>();
  readonly agentRequested = output<AgentWorkIntent>();
  /** Given, this is the talk of a person with a lead. */
  readonly goal = input<ChatGoal>();
  private readonly projection = new ChatRows();
  protected readonly rows = computed(() => this.projection.project(this.exchanges(), this.goal(), this.historyBefore(), this.historyAfter()));
  protected requestTurnAgent(turnId: string, intent: AgentWorkIntent): void {
    this.agentRequested.emit({ ...intent, turnId });
  }
  readonly agentNavigationDisabled = input(false);
  readonly resolve = input<MarkdownAssetResolver>();
  readonly inspectTool = input<ToolDetailsProvider>();
  readonly toolImages = input<ToolImageProvider>();
  readonly turnAction = output<{ id: string; action: TurnAction }>();
  readonly turnWorkToggled = output<TurnWorkToggle & { readonly id: string }>();
  readonly turnWorkHint = output<string>();
  readonly turnWorkHintEnded = output<string>();
  readonly turnWorkRequested = output<{ id: string; action: TurnWorkAction }>();
  readonly openFile = output<string>();
  readonly fileLink = output<string>();
  readonly fileReview = output<{ readonly id: string; readonly path: string }>();
  readonly openLink = output<string>();
  readonly openPage = output<string>();
  readonly copyCode = output<string>();
  readonly review = output<string>();
  readonly stop = output<string>();
  readonly retry = output<string>();
  readonly active = signal("");
  readonly scroll = viewChild(ChatScrollComponent);
  readonly navigation = linkedSignal<readonly ChatExchange[], readonly TurnNavigationItem[]>({
    source: this.exchanges,
    computation: (exchanges, previous) => {
      const items = navigationItems(exchanges), old = previous?.value;
      // Answer chunks update the exchange without changing any CDK marker.
      return old?.length === items.length && items.every((item, index) =>
        item.id === old[index]!.id && item.label === old[index]!.label && item.state === old[index]!.state) ? old : items;
    },
  }).asReadonly();
  focusLastMessage(): void {
    const id = this.exchanges().at(-1)?.id;
    if (id) this.scroll()?.scrollToMessage(id);
  }
  focusAgent(sessionId: number, itemId?: string): boolean {
    const scroll = this.scroll();
    if (!scroll) return false;
    const root = scroll.content().nativeElement;
    const visible = (element?: HTMLElement | null): element is HTMLElement =>
      !!element?.checkVisibility() && !element.closest('[inert], [hidden]');
    if (itemId) {
      const row = root.querySelector<HTMLElement>('[data-chat-row="' + CSS.escape(itemId) + '"]');
      if (visible(row)) {
        scroll.revealAgentAnchor(row);
        return true;
      }
      const reply = this.exchanges().find(exchange => exchange.replyIds?.includes(itemId));
      const turn = reply ? root.querySelector<HTMLElement>('[data-chat-anchor="' + CSS.escape(reply.id + ':reply') + '"]') : null;
      if (visible(turn)) {
        scroll.revealAgentAnchor(turn);
        return true;
      }
    }
    const links = Array.from(root.querySelectorAll<HTMLButtonElement>('[data-agent-session="' + sessionId + '"]'));
    // A folded return has no link of its own. Its line stands for it.
    const line = this.rows().filter(row => row.returns?.some(back => itemId === back.message ||
      back.target.kind === 'session' && back.target.session.sessionId === sessionId)).at(-1);
    const target = links.filter(link => !link.disabled && visible(link)).at(-1) ??
      (line && root.querySelector<HTMLElement>('[data-chat-row="' + CSS.escape(line.exchange.id) + '"]'));
    if (!target) return false;
    scroll.revealAgentAnchor(target);
    return true;
  }
}
