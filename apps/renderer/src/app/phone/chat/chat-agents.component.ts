import { ChangeDetectionStrategy, Component, computed, inject, input, linkedSignal, resource, signal } from '@angular/core';
import type { SessionChatBackgroundWork } from '@elevenex/shared';
import { agentIdentity, agentWorkState, sessionAgentTitle } from '../../conversation';
import { chatExchanges } from '../../session-chat/session-chat-transcript';
import { ButtonComponent, IconComponent, StatusGlyphComponent } from '../../ui';
import { ChatMarkdownComponent } from './chat-markdown.component';
import { ChatSession } from './chat-session';
import { ChatStepComponent } from './chat-step.component';

@Component({
  selector: 'ex-phone-chat-agents',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ChatMarkdownComponent, ChatStepComponent, ButtonComponent, IconComponent, StatusGlyphComponent],
  templateUrl: './chat-agents.component.html',
  styleUrl: './panel-content.css',
})
export class ChatAgentsComponent {
  readonly agentId = input<string>();
  protected readonly session = inject(ChatSession);
  protected readonly chat = this.session.chat;
  protected readonly status = agentWorkState;
  protected readonly title = sessionAgentTitle;
  protected readonly identity = agentIdentity;
  private readonly scope = computed(() => this.session.connected()?.scopeId);
  protected readonly stopping = linkedSignal<string | undefined, SessionChatBackgroundWork | null>({
    source: this.scope, computation: () => null,
  });
  protected readonly canStop = computed(() => {
    const work = this.stopping();
    const current = work && this.chat.state()?.work.running.find(item => item.id === work.id);
    return !!work && !!current?.stoppable && current.agentId === work.agentId && current.startedAt === work.startedAt;
  });
  protected readonly cursors = signal<readonly string[]>([]);
  protected readonly canInspect = computed(() => this.chat.state()?.nativeAgentInspection);
  protected readonly agent = resource({
    params: () => {
      const target = this.session.connected(), agentId = this.agentId(), before = this.cursors().at(-1);
      return target && agentId && this.canInspect() ? { target, agentId, before } : undefined;
    },
    loader: ({ params, abortSignal }) => this.session.read(params.target, abortSignal, input =>
      this.session.client.agent(input.scopeId, { ...input, agentId: params.agentId, before: params.before })),
  });
  protected readonly rows = computed(() => {
    const page = this.agent.value();
    if (!page?.ok) return [];
    // An inspector is not the parent transcript. Never resolve a child record
    // via the parent's deferred detail, image or original-output addresses.
    return chatExchanges(page.value.items.map(item => ({
      ...item, toolDetails: undefined, receipt: undefined, invocation: undefined, truncated: false, media: undefined,
    })), null, new Set());
  });

  protected inspect(id: string): void {
    if (this.canInspect()) this.session.open({ kind: 'native', agentId: id });
  }

  protected page(before: string | null): void {
    this.cursors.update(items => before === null ? items.slice(0, -1) : [...items, before].slice(-64));
  }

  protected latest(): void {
    if (this.cursors().length) this.cursors.set([]);
    else this.agent.reload();
  }

  protected background(work: SessionChatBackgroundWork): void {
    const current = this.chat.state()?.work.running.find(item => item.id === work.id);
    if (work.agentId && current?.agentId === work.agentId && current.canBackground) {
      void this.session.perform({ type: 'background-agent', id: work.agentId });
    }
  }

  protected async stop(work: SessionChatBackgroundWork): Promise<void> {
    if (this.stopping() !== work || !this.canStop()) return;
    if (await this.session.perform({ type: 'stop-background', id: work.id }) && this.stopping() === work) this.stopping.set(null);
  }
}
