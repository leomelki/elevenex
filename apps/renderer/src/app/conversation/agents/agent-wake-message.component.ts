import { NgTemplateOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy, Component, ElementRef, TemplateRef, afterRenderEffect, computed, input, output, signal, viewChild,
} from '@angular/core';
import type { SessionAgentSender } from '@elevenex/shared';
import { AutoHeightDirective, IconButtonComponent, IconComponent, StatusGlyphComponent, type Status } from '../../ui';
import { AgentMarkComponent } from '../composer/agent-mark.component';
import { parseMarkdown, type MarkdownBlock, type MarkdownInline } from '../markdown/markdown-parser';
import { AgentWorkReplyComponent } from './agent-work-reply.component';
import { sessionAgentTitle, type AgentWorkIntent, type AgentWorkReply } from './agent-work.models';

const PREVIEW_LIMIT = 400;
const outcomes = {
  completed: { verb: 'finished', status: 'done' },
  failed: { verb: 'failed', status: 'failed' },
  decision: { verb: 'needs you', status: 'attention' },
} as const;

function inlineText(nodes: readonly MarkdownInline[]): string {
  return nodes.map(node => 'children' in node ? inlineText(node.children) : node.text).join('');
}

function previewText(blocks: readonly MarkdownBlock[]): string {
  return blocks.map(block => {
    switch (block.kind) {
      case 'paragraph':
      case 'heading': return inlineText(block.content);
      case 'code': return '';
      case 'quote': return previewText(block.blocks);
      case 'list': return block.items.map((item, index) =>
        (block.ordered ? (block.start + index) + '. ' : '') + previewText(item.blocks)).join(' ');
      case 'table': return block.headers.map(inlineText).join(' ');
      case 'embed': return block.caption;
      case 'embeds': return block.items.map(item => item.caption).join(' ');
      case 'rule': return '';
    }
  }).join(' ').replace(/\s+/g, ' ').trim();
}

@Component({
  selector: 'ex-agent-wake',
  imports: [AgentMarkComponent, AgentWorkReplyComponent, AutoHeightDirective, IconButtonComponent,
    IconComponent, NgTemplateOutlet, StatusGlyphComponent],
  templateUrl: './agent-wake-message.component.html',
  styleUrl: './agent-wake-message.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '[class.expanded]': 'expanded()', '[attr.data-user-message]': 'messageId()', '[attr.data-agent-prompt]': 'title()' },
})
export class AgentWakeMessageComponent {
  readonly messageId = input.required<string>();
  readonly sender = input.required<SessionAgentSender>();
  readonly text = input.required<string>();
  readonly time = input('');
  readonly richBody = input(false);
  readonly isNew = input(false);
  readonly controlsDisabled = input(false);
  readonly body = input.required<TemplateRef<unknown>>();
  readonly requested = output<AgentWorkIntent>();
  readonly layoutChanging = output<HTMLElement>();
  readonly copyCode = output<string>();
  readonly openLink = output<string>();
  protected readonly expanded = signal(false);
  protected readonly interacted = signal(false);
  protected readonly title = computed(() => sessionAgentTitle(this.sender().session));
  protected readonly heading = computed<{ verb: string; status?: Status }>(() => {
    const updates = this.sender().updates;
    if (updates && updates.length > 1)
      return { verb: `and ${updates.length - 1} others reported` };
    return updates?.[0] ? outcomes[updates[0].outcome] : { verb: 'sent a message' };
  });
  protected readonly headingLabel = computed(() => this.title() + ' ' + this.heading().verb);
  protected readonly marks = computed(() => {
    const sender = this.sender();
    return [sender.session, ...(sender.updates ?? []).map(update => update.session)
      .filter(session => session.sessionId !== sender.session.sessionId)].slice(0, 3);
  });
  protected readonly replies = computed<readonly AgentWorkReply[]>(() => {
    const sender = this.sender();
    return (sender.updates ?? []).map(update => ({
      sender: { kind: 'session', session: update.session.sessionId === sender.session.sessionId ? sender.session : update.session },
      delivery: update.outcome, text: update.reply ?? '', truncated: update.truncated === true,
    }));
  });
  private readonly previewSource = computed(() => this.replies()[0]?.text || this.text());
  private readonly blocks = computed(() => parseMarkdown(this.previewSource().slice(0, PREVIEW_LIMIT)));
  protected readonly preview = computed(() => {
    const text = previewText(this.blocks());
    return (text || 'View message') + (this.previewSource().length > PREVIEW_LIMIT ? '…' : '');
  });
  private readonly overflows = signal(false);
  protected readonly expandable = computed(() => {
    const blocks = this.blocks();
    return this.expanded() || this.overflows() || this.richBody() || this.replies().length > 1 ||
      this.previewSource().length > PREVIEW_LIMIT || blocks.length !== 1 || blocks[0]?.kind !== 'paragraph' ||
      blocks[0].content.some(node => node.kind !== 'text');
  });
  protected readonly longBody = signal(false);
  protected readonly bodyId = 'agent-wake-' + crypto.randomUUID();
  private readonly previewElement = viewChild<ElementRef<HTMLElement>>('previewElement');
  private readonly messageContent = viewChild<ElementRef<HTMLElement>>('messageContent');
  private readonly toggleButton = viewChild<ElementRef<HTMLButtonElement>>('toggleButton');

  constructor() {
    afterRenderEffect(onCleanup => {
      const preview = this.previewElement()?.nativeElement;
      const body = this.messageContent()?.nativeElement;
      const content = preview ?? body;
      if (!content || typeof ResizeObserver === 'undefined') return;
      let frame = 0;
      const measure = () => {
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() => {
          if (preview) this.overflows.set(preview.scrollHeight > preview.clientHeight + 1);
          if (body) this.longBody.set(body.offsetHeight > 264);
        });
      };
      const observer = new ResizeObserver(measure);
      observer.observe(content);
      measure();
      onCleanup(() => {
        observer.disconnect();
        cancelAnimationFrame(frame);
      });
    });
  }

  protected toggle(): void {
    const button = this.toggleButton()?.nativeElement;
    if (!button) return;
    this.layoutChanging.emit(button);
    this.interacted.set(true);
    this.expanded.update(value => !value);
  }

  protected togglePreview(event: PointerEvent): void {
    if (event.button === 0 && !window.getSelection()?.toString()) this.toggle();
  }

  protected collapse(): void {
    this.toggleButton()?.nativeElement.focus({ preventScroll: true });
    this.toggle();
  }

  protected open(origin: HTMLElement): void {
    this.requested.emit({ target: { kind: 'session', session: this.sender().session }, action: 'open', origin });
  }
}
