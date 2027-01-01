import { ChangeDetectionStrategy, Component, ElementRef, afterRenderEffect, computed, input, linkedSignal, output, signal, viewChild } from '@angular/core';
import { AgentMarkComponent, MarkdownComponent } from '../conversation';
import { AutoHeightDirective, IconButtonComponent, IconComponent } from '../ui';
import type { LeadTarget, LeadTalk } from '@elevenex/shared';
import type { WorkerRow } from './lead-view';
import { WorkerGlyphComponent } from './worker-glyph.component';
import { DoingLineComponent } from './doing-line.component';
import { LiveClockComponent } from './live-clock.component';

/** What somebody asked, what the lead does about it, and what it says. In that order, in one place. */
@Component({
  selector: 'ex-lead-reply', changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AgentMarkComponent, AutoHeightDirective, DoingLineComponent, IconButtonComponent, IconComponent, LiveClockComponent, MarkdownComponent, WorkerGlyphComponent],
  templateUrl: './lead-reply.component.html',
  styleUrl: './lead-reply.component.css',
})
export class LeadReplyComponent {
  readonly text = input.required<string>();
  readonly reply = input('');
  readonly streaming = input(false);
  readonly doing = input('');
  readonly harness = input<string>();
  readonly opened = output<void>();
  readonly dismissed = output<void>();
  readonly workerOpened = output<LeadTarget>();
  readonly talk = input<LeadTalk | null>(null);
  readonly rows = input<readonly WorkerRow[]>([]);
  protected readonly waiting = computed(() => !this.talk()?.held && this.talk()?.state !== 'stopped' && !this.reply());
  protected readonly tasks = computed(() => {
    const ids = this.talk()?.tasks ?? [];
    return this.rows().filter(row => ids.includes(row.worker.task));
  });
  protected readonly whole = linkedSignal({ source: computed(() => this.talk()?.id), computation: () => false });
  protected readonly cut = signal(false);
  private readonly words = viewChild<ElementRef<HTMLElement>>('words');
  constructor() {
    afterRenderEffect(onCleanup => {
      const box = this.words()?.nativeElement;
      if (!box || this.whole()) return;
      const update = () => this.cut.set(box.scrollHeight > box.clientHeight + 4);
      this.reply();
      update();
      if (typeof ResizeObserver === 'undefined') return;
      const observer = new ResizeObserver(update);
      observer.observe(box);
      onCleanup(() => observer.disconnect());
    });
  }
}
