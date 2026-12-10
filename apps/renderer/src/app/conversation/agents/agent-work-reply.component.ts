import {
  ChangeDetectionStrategy, Component, DestroyRef, ElementRef, afterNextRender, afterRenderEffect, computed, inject, input, output,
  signal, viewChild,
} from '@angular/core';
import { AutoHeightDirective, ButtonComponent, IconButtonComponent, IconComponent, StatusGlyphComponent, TooltipDirective, type Status } from '../../ui';
import { AgentMarkComponent } from '../composer/agent-mark.component';
import { MarkdownComponent } from '../markdown/markdown.component';
import { FileChipComponent } from '../turns/file-chip.component';
import {
  agentControl, agentIdentity, agentSenderSelection, agentSenderTitle,
  type AgentWorkIntent, type AgentWorkReply, type AgentWorkTarget,
} from './agent-work.models';

type Tone = 'accent' | 'done' | 'danger' | 'attention' | 'muted';
const HEADINGS: Readonly<Record<NonNullable<AgentWorkReply['delivery']> | 'reply', { verb: string; tone: Tone; status?: Status }>> = {
  reply: { verb: 'replied', tone: 'accent' },
  message: { verb: 'sent a message', tone: 'accent' },
  assignment: { verb: 'assigned a task', tone: 'accent' },
  completed: { verb: 'finished', tone: 'done', status: 'done' },
  failed: { verb: 'failed', tone: 'danger', status: 'failed' },
  stopped: { verb: 'stopped', tone: 'muted' },
  unavailable: { verb: 'is unavailable', tone: 'muted' },
  decision: { verb: 'needs you', tone: 'attention', status: 'attention' },
};
/** Estimate used until the body is measured, so a short message never flashes a toggle. */
const LONG_TEXT = 360;

/**
 * A message another agent delivered to this turn, from an Elevenex session or
 * a harness subagent. The body reads in place, clamped to a few lines with one
 * control to read the rest; the transcript stays one click away.
 */
@Component({
  selector: 'ex-agent-work-reply',
  imports: [
    AgentMarkComponent, AutoHeightDirective, ButtonComponent, FileChipComponent, IconButtonComponent, IconComponent,
    MarkdownComponent, StatusGlyphComponent, TooltipDirective,
  ],
  templateUrl: './agent-work-reply.component.html',
  styleUrl: './agent-work-reply.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AgentWorkReplyComponent {
  readonly reply = input.required<AgentWorkReply>();
  readonly handoff = input(false);
  readonly active = input(true);
  readonly clamp = input(true);
  readonly controlsDisabled = input(false);
  readonly copiedCode = input<string | null>(null);
  readonly requested = output<AgentWorkIntent>();
  readonly layoutChanging = output<HTMLElement>();
  readonly copyCode = output<string>();
  readonly openLink = output<string>();
  readonly openFile = output<string>();
  protected readonly expanded = signal(false);
  private readonly measured = signal<boolean | undefined>(undefined);
  protected readonly hasText = computed(() => !this.reply().withheld && !!this.reply().text.trim());
  /** Whether the body is taller than its clamp, so a toggle has something to reveal. */
  protected readonly overflowing = computed(() => this.clamp() && this.hasText() &&
    (this.measured() ?? (this.reply().text.length > LONG_TEXT || this.reply().text.split('\n', 7).length > 6)));
  protected readonly clamped = computed(() => this.overflowing() && !this.expanded());
  protected readonly title = computed(() => agentSenderTitle(this.reply().sender));
  protected readonly heading = computed(() => {
    const heading = HEADINGS[this.reply().delivery ?? 'reply'];
    return { ...heading, label: this.title() + ' ' + heading.verb };
  });
  protected readonly selection = computed(() => agentSenderSelection(this.reply().sender));
  protected readonly identity = computed(() => agentIdentity(this.selection()));
  protected readonly decision = computed(() => this.reply().delivery === 'decision');
  protected readonly target = computed((): AgentWorkTarget | undefined => {
    const sender = this.reply().sender;
    return sender.kind === 'session' ? { kind: 'session', session: sender.session } : sender.target;
  });
  protected readonly openLabel = computed(() =>
    this.reply().sender.kind === 'session' ? 'Open transcript of ' + this.title() : 'Inspect ' + this.title());
  /** Native handoffs only fly from a board row of the same agent. */
  protected readonly source = computed(() => {
    const sender = this.reply().sender;
    return sender.kind === 'session' ? String(sender.session.sessionId) : sender.agentId ? 'native:' + sender.agentId : undefined;
  });
  protected readonly hasFooter = computed(() => this.overflowing() || !!this.reply().files?.length || this.reply().truncated);
  protected readonly contentId = 'agent-reply-' + crypto.randomUUID();
  private readonly mark = viewChild<ElementRef<HTMLElement>>('mark');
  private readonly viewport = viewChild<ElementRef<HTMLElement>>('viewport');
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  constructor() {
    // Measure the rendered body against its clamp; widths and late Markdown change it.
    afterRenderEffect(onCleanup => {
      const viewport = this.viewport()?.nativeElement;
      const content = viewport?.firstElementChild;
      if (!this.clamp() || !viewport || !content || typeof ResizeObserver === 'undefined') return;
      const observer = new ResizeObserver(() => {
        // An open body keeps its toggle: its height no longer says whether it fits.
        if (!this.expanded()) this.measured.set(content.getBoundingClientRect().height > viewport.clientHeight + 1);
      });
      observer.observe(content);
      onCleanup(() => observer.disconnect());
    });
    let flight: Animation | undefined;
    const motion = matchMedia('(prefers-reduced-motion: reduce)');
    const stop = () => flight?.cancel();
    motion.addEventListener('change', stop);
    afterNextRender({
      earlyRead: () => {
        const source = this.source();
        if (!this.handoff() || motion.matches || !source) return;
        const viewport = this.host.closest('ex-work-timeline');
        const row = viewport?.querySelector<HTMLElement>('[data-agent-source="' + CSS.escape(source) + '"] [data-agent-mark]');
        const mark = this.mark()?.nativeElement;
        if (!mark || !row?.checkVisibility()) return;
        const visible = row.closest('ex-chat-scroll')?.getBoundingClientRect();
        const from = row.getBoundingClientRect(), to = mark.getBoundingClientRect();
        if (!from.width || !to.width || !visible || from.bottom < visible.top || from.top > visible.bottom) return;
        const move = { x: from.left - to.left, y: from.top - to.top };
        if (Math.abs(move.y) > visible.height) return;
        return { mark, ...move };
      },
      write: movement => {
        if (!movement) return;
        const { mark, x, y } = movement;
        const style = getComputedStyle(mark);
        flight = mark.animate([
          { transform: 'translate(' + x + 'px,' + y + 'px)', opacity: .65 },
          { transform: 'none', opacity: 1 },
        ], { duration: parseFloat(style.getPropertyValue('--dur-glide')) || 360, easing: style.getPropertyValue('--ease-glide').trim() || 'ease-out' });
      },
    });
    inject(DestroyRef).onDestroy(() => {
      motion.removeEventListener('change', stop);
      stop();
    });
  }

  protected toggle(event: Event): void {
    const control = agentControl(event);
    if (control) this.layoutChanging.emit(control);
    this.expanded.update(open => !open);
  }

  /** Keyboard focus never lands on a link hidden under the clamp. */
  protected reveal(event: FocusEvent): void {
    if (!this.clamped() || !(event.target instanceof HTMLElement)) return;
    this.layoutChanging.emit(event.target);
    this.expanded.set(true);
  }

  protected control(event: Event): HTMLElement | undefined {
    return agentControl(event);
  }

  protected open(origin: HTMLElement | undefined): void {
    const target = this.target();
    if (!target) return;
    const { delivery, replyId } = this.reply();
    this.requested.emit({ target, action: target.kind === 'native' ? 'inspect' : delivery === 'decision' ? 'answer' : 'open',
      ...(replyId ? { itemId: replyId } : {}), origin });
  }
}
