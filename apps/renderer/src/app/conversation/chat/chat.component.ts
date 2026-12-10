import { NgTemplateOutlet } from '@angular/common';
import type { SessionAgentReference } from '@elevenex/shared';
import { AgentAssignmentComponent } from '../agents/agent-assignment.component';
import { AgentWakeMessageComponent } from '../agents/agent-wake-message.component';
import { AgentMarkComponent } from '../composer/agent-mark.component';
import { agentControl, sessionAgentTitle, type AgentWorkIntent } from '../agents/agent-work.models';
import {
  ChangeDetectionStrategy,
  Component,
  TemplateRef,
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
import { ButtonComponent } from '../../ui';
import { MentionComponent } from '../composer/mention.component';
import { ElementProseComponent } from '../element/element-prose.component';
import { MarkdownComponent } from '../markdown/markdown.component';

function navigationState(exchange: ChatExchange): TurnNavigationItem['state'] {
  if (exchange.status === 'live') return 'live';
  if (exchange.status === 'failed') return 'attention';
  return exchange.files?.length ? 'changes' : undefined;
}

function navigationLabel(exchange: ChatExchange): string {
  return exchange.projection?.navigationLabel ??
    (exchange.sender?.startsTurn ? 'Message from ' + sessionAgentTitle(exchange.sender.session) : exchange.prompt);
}

@Component({
  selector: "ex-chat",
  imports: [
    NgTemplateOutlet,
    AgentAssignmentComponent,
    AgentWakeMessageComponent,
    AgentMarkComponent,
    ButtonComponent,
    AttachmentsComponent,
    TurnComponent,
    TurnNavComponent,
    ChatScrollComponent,
    MessageComponent,
    MarkdownComponent,
    MentionComponent,
    ElementProseComponent,
  ],
  templateUrl: "./chat.component.html",
  styleUrl: "./chat.component.css",
  host: { "[class.center-composer]": "centerComposer()" },
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ChatComponent {
  readonly centerComposer = input(false);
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
  /** Owner templates placed by `ChatExchange.projection`; the context is the exchange. */
  readonly exchangeBefore = input<TemplateRef<{ readonly $implicit: ChatExchange }> | null>(null);
  readonly exchangeAfter = input<TemplateRef<{ readonly $implicit: ChatExchange }> | null>(null);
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
  protected requestTurnAgent(turnId: string, intent: AgentWorkIntent): void {
    this.agentRequested.emit({ ...intent, turnId });
  }
  readonly agentNavigationDisabled = input(false);
  protected readonly agentTitle = sessionAgentTitle;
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
    source: () => this.exchanges().filter(exchange => !exchange.projection?.hidden),
    computation: (exchanges, previous) => {
      // Answer chunks update the exchange without changing any CDK marker.
      if (previous && exchanges.length === previous.value.length && exchanges.every((exchange, index) => {
        if (exchange === previous.source[index]) return true;
        const marker = previous.value[index]!;
        return marker.id === exchange.id && marker.label === navigationLabel(exchange) && marker.state === navigationState(exchange);
      })) return previous.value;
      return exchanges.map(exchange => ({ id: exchange.id, label: navigationLabel(exchange), state: navigationState(exchange) }));
    },
  }).asReadonly();
  focusLastMessage(): void {
    const id = this.navigation().at(-1)?.id;
    if (id) this.scroll()?.scrollToMessage(id);
  }
  protected openSender(session: SessionAgentReference, event: Event): void {
    this.agentRequested.emit({ target: { kind: 'session', session }, action: 'return', origin: agentControl(event) });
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
    const target = links.filter(link => !link.disabled && visible(link)).at(-1);
    if (!target) return false;
    scroll.revealAgentAnchor(target);
    return true;
  }
}
