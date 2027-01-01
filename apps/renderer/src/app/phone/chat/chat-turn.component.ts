import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import {
  AgentMarkComponent, agentWorkState, formatDuration,
  sessionAgentTitle, stepVerb, summarizeWork, type ChatExchange,
} from '../../conversation';
import { IconComponent, StatusGlyphComponent } from '../../ui';
import { ChatMediaComponent } from './chat-media.component';
import { ChatMarkdownComponent } from './chat-markdown.component';
import { ChatSession } from './chat-session';

@Component({
  selector: 'ex-phone-chat-turn',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ChatMarkdownComponent, ChatMediaComponent, AgentMarkComponent, IconComponent, StatusGlyphComponent],
  templateUrl: './chat-turn.component.html',
  styleUrl: './chat-turn.component.css',
})
export class ChatTurnComponent {
  readonly turn = input.required<ChatExchange>();
  protected readonly session = inject(ChatSession);
  protected readonly title = sessionAgentTitle;
  protected readonly status = agentWorkState;
  protected readonly duration = formatDuration;
  protected readonly promptLinks = computed(() => /\[[^\]\n]+\]\(/.test(this.turn().prompt));
  protected readonly facts = computed(() => {
    const row = this.turn();
    return summarizeWork(row.steps, row.files ?? [], row.filesTotal, row.deferredWork, row.sharedChanges, row.filesDiff);
  });
  protected readonly diff = computed(() => this.turn().filesDiff ?? this.facts().find(item => item.kind === 'files')?.diff);
  protected readonly summary = computed(() => this.facts().filter(item => item.kind !== 'files').map(fact => fact.label).join(' · '));
  protected readonly failure = computed(() => this.facts().some(item => item.tone === 'danger'));
  protected readonly now = computed(() => {
    const turn = this.turn(), step = turn.steps.at(-1);
    if (turn.status !== 'live' || !step || turn.streaming || step.kind === 'say') return '';
    return [stepVerb(step, step.status === 'running'), step.detail || step.title].filter(Boolean).join(' ');
  });
}
