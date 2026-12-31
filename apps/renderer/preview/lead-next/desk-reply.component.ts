import { ChangeDetectionStrategy, Component, ElementRef, afterRenderEffect, computed, inject, input, signal, viewChild } from '@angular/core';
import { AgentMarkComponent, MarkdownComponent } from '../../src/app/conversation';
import { AutoHeightDirective, ButtonComponent, IconComponent } from '../../src/app/ui';
import { ago } from '../../src/app/leads/lead-view';
import { LeadStore } from '../../src/app/leads/lead.store';
import { DoingLineComponent } from './doing-line.component';
import type { Talk } from './lead-next.models';
import { LeadViews, LiveClock } from './lead-next.store';
import { LiveClockComponent } from './live-clock.component';

/** An answer that came while somebody was elsewhere. It is read, answered or put away where it stands. */
@Component({
  selector: 'ex-desk-reply', changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AgentMarkComponent, AutoHeightDirective, ButtonComponent, DoingLineComponent, IconComponent, LiveClockComponent, MarkdownComponent],
  template: `@let t = talk();
  <article [class.waiting]="!t.reply">
    <span class="face"><ex-agent-mark appearance="tinted" [harness]="harness()" mark="L" />@if (!t.reply) { <svg viewBox="0 0 38 38" aria-hidden="true"><rect x="1.5" y="1.5" width="35" height="35" rx="11" pathLength="100" /></svg> } @else if (t.state === 'answered') { <i class="dot"></i> }</span>
    <div class="body">
      <p class="head"><button type="button" class="from" (click)="open()">{{ title() }}</button><span class="asked">{{ t.text }}</span>@if (t.reply) { <time>{{ ago(t.at, clock.now()) }}</time> } @else { <ex-live-clock [since]="t.at" /> }</p>
      <div exAutoHeight><div>
        @if (t.reply) { <div class="words"><ex-markdown [source]="t.reply" [linksEnabled]="false" /></div> } @else { <ex-doing-line class="words" [text]="t.doing" /> }
        @if (writing()) {
          <div class="field"><textarea #box rows="1" aria-label="Reply to the lead" placeholder="Reply" [value]="text()" (input)="text.set(box.value)" (keydown)="keyed($event)"></textarea><button type="button" class="send" aria-label="Send" [disabled]="!text().trim()" (click)="send()"><ex-icon name="push" [size]="14" /></button></div>
        }
      </div></div>
    </div>
    @if (t.state === 'answered' && !writing()) {
      <div class="acts"><button exButton size="sm" (click)="writing.set(true)">Reply</button><button exButton size="sm" variant="ghost" (click)="views.see(t.goal)"><ex-icon name="check" [size]="13" />Got it</button></div>
    }
  </article>`,
  styles: `
    :host { display: block; min-width: 0; }
    article { display: flex; align-items: flex-start; gap: var(--space-3); padding: 11px var(--space-4) 11px 19px; border-radius: var(--radius-md); transition: background-color var(--dur-fast); }
    article:not(.waiting) { background: var(--surface-raised); box-shadow: inset 0 0 0 1px var(--line), var(--shadow-raised); }
    .face { position: relative; display: grid; flex: none; }
    ex-agent-mark { --agent-mark-size: 30px; border-radius: 9px; }
    .face svg { position: absolute; inset: -4px; width: 38px; height: 38px; }
    .face rect { fill: none; stroke: var(--accent); stroke-width: 1.8; stroke-linecap: round; stroke-dasharray: 22 78; }
    .dot { position: absolute; top: -3px; right: -3px; width: 10px; height: 10px; border: 2px solid var(--surface-raised); border-radius: 50%; background: var(--accent); }
    .body { flex: 1; min-width: 0; }
    p { margin: 0; }
    .head { display: flex; align-items: baseline; gap: var(--space-2); min-width: 0; color: var(--ink-muted); font-size: 12.5px; line-height: 17px; }
    .from { flex: 0 1 auto; overflow: hidden; max-width: 24ch; padding: 0; border: 0; background: none; color: inherit; font: inherit; font-weight: var(--text-ui-weight); text-overflow: ellipsis; white-space: nowrap; cursor: pointer; }
    .from:hover { color: var(--ink); }
    .asked { flex: 1 1 0; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .asked::before { content: '“'; } .asked::after { content: '”'; }
    .words { font-size: var(--text-body-size); line-height: var(--text-body-line); overflow-wrap: anywhere; }
    .acts { display: flex; flex: none; align-self: center; gap: var(--space-2); margin-right: calc(-1 * var(--space-1)); }
    .acts [data-variant="ghost"] { color: var(--ink-muted); }
    .acts [data-variant="ghost"]:hover { color: var(--ink); }
    .field { display: flex; align-items: flex-end; gap: var(--space-2); margin-top: var(--space-2); padding: 5px 5px 5px var(--space-3); border-radius: var(--radius-sm); background: var(--surface-sunken); box-shadow: inset 0 0 0 1px var(--line); }
    .field:focus-within { box-shadow: inset 0 0 0 1.5px var(--accent); }
    textarea { flex: 1; min-width: 0; max-height: 140px; padding: 3px 0; border: 0; outline: 0; background: none; resize: none; field-sizing: content; font: var(--text-body-size) / 20px var(--font-sans); }
    .send { display: grid; flex: none; place-items: center; width: 26px; height: 26px; padding: 0; border: 0; border-radius: var(--radius-sm); background: var(--accent); color: var(--on-accent); cursor: pointer; transition: opacity var(--dur-fast); }
    .send:disabled { opacity: .4; }
    @media (prefers-reduced-motion: no-preference) {
      .face rect { animation: round 1.6s linear infinite; animation-play-state: var(--ex-live-play-state, running); }
      .dot { animation: pop var(--dur-deliberate) var(--ease-spring); }
      .words, .acts, .field { animation: soft var(--dur-slow) var(--ease-out); }
      @keyframes round { to { stroke-dashoffset: -100; } }
      @keyframes soft { from { opacity: 0; filter: blur(3px); } }
      @keyframes pop { from { transform: scale(0); } }
    }
  `,
})
export class DeskReplyComponent {
  readonly talk = input.required<Talk>();
  readonly title = input('');
  readonly harness = input<string>();
  protected readonly views = inject(LeadViews);
  protected readonly clock = inject(LiveClock);
  private readonly leads = inject(LeadStore);
  protected readonly ago = ago;
  protected readonly writing = signal(false);
  protected readonly text = signal('');
  private readonly box = viewChild<ElementRef<HTMLTextAreaElement>>('box');
  private readonly card = computed(() => this.leads.cards().find(card => card.task === this.talk().goal));
  constructor() { afterRenderEffect(() => { if (this.writing()) this.box()?.nativeElement.focus({ preventScroll: true }); }); }
  protected open(): void { const card = this.card(); if (card) void this.leads.open(card); }
  protected send(): void {
    const text = this.text().trim();
    if (!text) return;
    const goal = this.talk().goal;
    this.views.see(goal);
    this.views.tell(goal, text);
  }
  protected keyed(event: KeyboardEvent): void {
    if (event.isComposing) return;
    if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); this.send(); }
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); this.writing.set(false); }
  }
}
