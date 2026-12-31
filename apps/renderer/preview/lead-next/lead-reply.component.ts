import { ChangeDetectionStrategy, Component, ElementRef, afterRenderEffect, computed, inject, input, output, signal, viewChild } from '@angular/core';
import { AgentMarkComponent, MarkdownComponent } from '../../src/app/conversation';
import { AutoHeightDirective, IconButtonComponent, IconComponent } from '../../src/app/ui';
import { LeadStore } from '../../src/app/leads/lead.store';
import { WorkerGlyphComponent } from '../../src/app/leads/worker-glyph.component';
import { DoingLineComponent } from './doing-line.component';
import { LeadViews, LiveClock, NextLeadStore } from './lead-next.store';
import { LiveClockComponent } from './live-clock.component';

/** What somebody asked, what the lead does about it, and what it says. In that order, in one place. */
@Component({
  selector: 'ex-lead-reply', changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AgentMarkComponent, AutoHeightDirective, DoingLineComponent, IconButtonComponent, IconComponent, LiveClockComponent, MarkdownComponent, WorkerGlyphComponent],
  template: `<section [class.waiting]="waiting()" aria-label="The lead’s answer">
    <span class="face"><ex-agent-mark appearance="tinted" [harness]="harness()" mark="L" />@if (waiting()) { <svg viewBox="0 0 36 36" aria-hidden="true"><rect x="1.5" y="1.5" width="33" height="33" rx="10" pathLength="100" /></svg> }</span>
    <div class="said">
      <p class="you"><span>{{ text() }}</span>@if (waiting() && talk(); as asked) { <ex-live-clock [since]="asked.at" /> }</p>
      <div exAutoHeight><div role="status">
        @if (waiting()) { <div class="now"><ex-doing-line [text]="talk()?.doing || doing() || 'Reading your message'" />@if (long()) { <small animate.enter="soft">You can leave. The answer comes to your Desk.</small> }</div> }
        @else { <div #words class="words" [class.whole]="whole()" [class.cut]="cut() && !whole()"><ex-markdown [source]="reply()" [linksEnabled]="false" /></div>
          @if (cut()) { <button type="button" class="more" (click)="whole.set(!whole())">{{ whole() ? 'Less' : 'More' }}</button> } }
        @if (tasks().length) {
          <div class="tasks">@for (row of tasks(); track row.worker.task) {
            <button type="button" class="chip" (click)="leads.open(row.worker)"><ex-worker-glyph [mark]="row.mark" [size]="13" />{{ row.worker.name }}<ex-icon name="chevron-right" [size]="11" /></button>
          }</div>
        }
      </div></div>
    </div>
    <div class="tools">
      <ex-icon-button icon="chat" size="sm" label="Open the conversation" (pressed)="opened.emit()" />
      <ex-icon-button icon="x" size="sm" label="Dismiss" (pressed)="dismissed.emit()" />
    </div>
  </section>`,
  styles: `
    :host { display: block; }
    section { display: flex; align-items: flex-start; gap: var(--space-3); padding: 11px var(--space-2) 11px var(--space-3); border-radius: var(--radius-md); background: var(--surface-raised); box-shadow: inset 0 0 0 1px var(--line), var(--shadow-raised); }
    .face { position: relative; display: grid; flex: none; margin: 1px 0 0 1px; }
    ex-agent-mark { --agent-mark-size: 28px; border-radius: 8px; }
    .face svg { position: absolute; inset: -4px; width: 36px; height: 36px; overflow: visible; }
    .face rect { fill: none; stroke: var(--accent); stroke-width: 1.8; stroke-linecap: round; stroke-dasharray: 22 78; }
    .said { flex: 1; min-width: 0; }
    p { margin: 0; }
    .you { display: flex; align-items: baseline; gap: var(--space-2); min-width: 0; color: var(--ink-muted); font-size: 12.5px; line-height: var(--text-ui-line); }
    .you span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .now, .words { font-size: var(--text-body-size); line-height: var(--text-body-line); overflow-wrap: anywhere; }
    .now { display: flex; align-items: baseline; gap: var(--space-3); }
    .now ex-doing-line { flex: 0 1 auto; }
    .now small { flex: 1 0 auto; color: var(--ink-muted); font-size: 12px; text-align: right; }
    .words { max-height: 88px; overflow: hidden; }
    .words.cut { mask-image: linear-gradient(#000 55%, transparent); }
    .words.whole { max-height: min(40vh, 320px); overflow: auto; overscroll-behavior: contain; scrollbar-width: thin; }
    .more { padding: 2px 0; border: 0; background: none; color: var(--accent); font: inherit; font-size: 12.5px; font-weight: var(--text-ui-weight); cursor: pointer; }
    .tasks { display: flex; flex-wrap: wrap; gap: 6px; padding-top: var(--space-2); }
    .chip { display: inline-flex; align-items: center; gap: 7px; height: 27px; padding: 0 7px 0 9px; border: 0; border-radius: var(--radius-sm); background: color-mix(in oklab, var(--ink) 6%, transparent); color: inherit; font: inherit; font-weight: var(--text-ui-weight); cursor: pointer; transition: background-color var(--dur-fast); }
    .chip:hover { background: color-mix(in oklab, var(--ink) 11%, transparent); }
    .chip > ex-icon { color: var(--ink-muted); }
    .tools { display: flex; flex: none; align-items: center; gap: 2px; }
    @media (prefers-reduced-motion: no-preference) {
      .face rect { animation: round 1.6s linear infinite; animation-play-state: var(--ex-live-play-state, running); }
      .words, .soft { animation: soft var(--dur-slow) var(--ease-out); }
      .chip { animation: chip var(--dur-deliberate) var(--ease-spring); }
      @keyframes round { to { stroke-dashoffset: -100; } }
      @keyframes soft { from { opacity: 0; filter: blur(3px); } }
      @keyframes chip { from { opacity: 0; transform: translateY(6px) scale(.94); } }
    }
    @container session-chat (max-width: 560px) { .now small { display: none; } }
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
  protected readonly leads = inject(LeadStore) as NextLeadStore;
  private readonly views = inject(LeadViews);
  private readonly clock = inject(LiveClock);
  protected readonly waiting = computed(() => !this.reply());
  protected readonly talk = computed(() => { const talk = this.views.latest(this.leads.current()?.task); return talk?.text === this.text() ? talk : undefined; });
  protected readonly long = computed(() => { const talk = this.talk(); return !!talk && this.clock.now() - talk.at > 3500; });
  /** What the lead did about it is worth more than what it says about it. */
  protected readonly tasks = computed(() => { const ids = this.talk()?.tasks ?? []; return this.leads.rows().filter(row => ids.includes(row.worker.task)); });
  protected readonly whole = signal(false);
  protected readonly cut = signal(false);
  private readonly words = viewChild<ElementRef<HTMLElement>>('words');
  constructor() {
    afterRenderEffect(() => {
      this.reply(); this.whole();
      const box = this.words()?.nativeElement;
      if (box && !this.whole()) this.cut.set(box.scrollHeight > box.clientHeight + 4);
    });
  }
}
