import { ChangeDetectionStrategy, Component, ElementRef, afterRenderEffect, computed, inject, input, linkedSignal, viewChild } from '@angular/core';
import type { LeadCard, LeadTalk } from '@elevenex/shared';
import { MarkdownComponent } from '../conversation';
import { ProjectMarkComponent } from '../tasks';
import { AutoHeightDirective, ButtonComponent, IconComponent } from '../ui';
import { ago, withoutContext } from './lead-view';
import { unread } from './goal-view';
import { LeadStore } from './lead.store';
import { DoingLineComponent } from './doing-line.component';
import { LiveClockComponent } from './live-clock.component';

@Component({
  selector: 'ex-desk-reply', changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ProjectMarkComponent, AutoHeightDirective, ButtonComponent, DoingLineComponent, IconComponent, LiveClockComponent, MarkdownComponent],
  templateUrl: './desk-reply.component.html', styleUrl: './desk-reply.component.css',
})
export class DeskReplyComponent {
  readonly talk = input.required<LeadTalk>();
  readonly card = input.required<LeadCard>();
  protected readonly leads = inject(LeadStore);
  protected readonly project = computed(() => this.leads.projectFor(this.card()));
  protected readonly ago = ago;
  protected readonly withoutContext = withoutContext;
  protected readonly answered = computed(() => unread(this.talk()));
  protected readonly children = computed(() => this.card().children.filter(child => this.talk().tasks.includes(child.task)));
  protected readonly disabled = computed(() => this.leads.pending(this.card().task) || this.leads.workspace.offline());
  private readonly draft = computed(() => 'reply-' + this.talk().id);
  protected readonly writing = linkedSignal({ source: this.draft, computation: key => !!this.leads.draft(key) });
  protected readonly text = linkedSignal({ source: this.draft, computation: key => this.leads.draft(key) });
  private readonly box = viewChild<ElementRef<HTMLTextAreaElement>>('box');
  private readonly reply = viewChild<unknown, ElementRef<HTMLButtonElement>>('reply', { read: ElementRef });
  constructor() {
    afterRenderEffect(() => { if (this.writing()) this.box()?.nativeElement.focus({ preventScroll: true }); });
  }
  protected update(text: string): void { this.text.set(text); this.leads.write(this.draft(), text); }
  protected async send(): Promise<void> {
    const text = this.text().trim(), goal = this.card(), talk = this.talk(), key = this.draft();
    if (!text || this.disabled() || goal.paused || !await this.leads.tell(goal, text, { replyTo: talk.id })) return;
    if (this.leads.draft(key).trim() === text) this.leads.write(key, '');
    this.writing.set(false);
  }
  protected keyed(event: KeyboardEvent): void {
    if (event.isComposing) return;
    if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); void this.send(); }
    if (event.key === 'Escape') {
      event.preventDefault(); event.stopPropagation(); this.writing.set(false);
      queueMicrotask(() => this.reply()?.nativeElement.focus());
    }
  }
}
