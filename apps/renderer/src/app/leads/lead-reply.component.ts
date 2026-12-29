import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import { AgentMarkComponent, MarkdownComponent } from '../conversation';
import { AutoHeightDirective, ButtonComponent, IconButtonComponent } from '../ui';

/** What you said to the lead and what it says back, where you said it. The conversation keeps both. */
@Component({
  selector: 'ex-lead-reply',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AgentMarkComponent, AutoHeightDirective, ButtonComponent, IconButtonComponent, MarkdownComponent],
  template: `<section aria-label="The lead’s answer">
    <ex-agent-mark appearance="tinted" [harness]="harness()" mark="L" [class.waiting]="!reply()" />
    <div class="said">
      <p class="you">{{ text() }}</p>
      <div exAutoHeight><div role="status">
        @if (reply()) { <div class="words"><ex-markdown [source]="reply()" [streaming]="streaming()" [linksEnabled]="false" /></div> }
        @else { <p class="thinking">{{ doing() || 'Reading your message' }}</p> }
      </div></div>
    </div>
    <div class="tools">
      <button exButton size="sm" variant="ghost" (click)="opened.emit()">Conversation</button>
      <ex-icon-button icon="x" size="sm" label="Dismiss" (pressed)="dismissed.emit()" />
    </div>
  </section>`,
  styles: `
    :host { display: block; }
    section { display: flex; align-items: flex-start; gap: var(--space-3); padding: 10px var(--space-2) 10px var(--space-3); border-radius: var(--radius-md); background: var(--surface-raised); box-shadow: inset 0 0 0 1px var(--line), var(--shadow-raised); }
    ex-agent-mark { --agent-mark-size: 26px; border-radius: var(--radius-sm); }
    .said { flex: 1; min-width: 0; }
    p { margin: 0; }
    .you { overflow: hidden; color: var(--ink-muted); font-size: 12.5px; line-height: var(--text-ui-line); text-overflow: ellipsis; white-space: nowrap; }
    .words { max-height: min(34vh, 240px); overflow: auto; overscroll-behavior: contain; scrollbar-width: thin; animation: words var(--dur-slow) var(--ease-out); }
    .words, .thinking { font-size: var(--text-body-size); line-height: var(--text-body-line); overflow-wrap: anywhere; }
    .thinking { overflow: hidden; color: var(--ink-muted); text-overflow: ellipsis; white-space: nowrap; }
    .waiting { animation: breathe 1.4s ease-in-out infinite alternate; animation-play-state: var(--ex-live-play-state, running); }
    .tools { display: flex; flex: none; align-items: center; gap: 2px; }
    .tools button { color: var(--ink-muted); }
    @keyframes words { from { opacity: 0; filter: blur(3px); } }
    @keyframes breathe { to { opacity: .55; } }
    @media (prefers-reduced-motion: reduce) { .words, .waiting { animation: none; } }
  `,
})
export class LeadReplyComponent {
  readonly text = input.required<string>();
  readonly reply = input('');
  readonly streaming = input(false);
  readonly doing = input('');
  readonly harness = input<string>();
  readonly opened = output<void>();
  readonly dismissed = output<void>();
}
