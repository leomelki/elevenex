import { DOCUMENT } from '@angular/common';
import {
  ChangeDetectionStrategy, Component, DestroyRef, ElementRef, Injector, afterNextRender,
  effect, inject, input, signal, untracked, viewChild,
} from '@angular/core';
import { taskAppPrinted, type TaskAppPrinted } from '@elevenex/shared';
import { invalidResponse } from '../../../backend/http/transport';
import { IconComponent } from '../../../ui';
import { ViewerMemory } from '../viewer-memory';
import { ViewerSession } from '../viewer-session';

const retained = 256 * 1024;
const encoder = new TextEncoder();

/** Output cursors count UTF-8 bytes, including text discarded by the engine before a gap. */
export function printed(value: unknown, after: number): TaskAppPrinted {
  const page = taskAppPrinted(value), bytes = encoder.encode(page.text).length;
  if (page.next < after + bytes || !page.gap && page.next !== after + bytes || page.more && !bytes) throw invalidResponse();
  return page;
}

@Component({
  selector: 'ex-phone-app-output',
  imports: [IconComponent],
  templateUrl: './app-output.component.html',
  styleUrl: './app-output.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AppOutputComponent {
  readonly runId = input.required<string>();
  readonly active = input.required<boolean>();
  private readonly session = inject(ViewerSession);
  private readonly place = inject(ViewerMemory).visit(this.session.hub);
  private readonly document = inject(DOCUMENT);
  private readonly injector = inject(Injector);
  private readonly log = viewChild.required<ElementRef<HTMLElement>>('log');
  // Restore a bounded byte range, never cache the text of a task's output across visits.
  private restore = this.place.pausedOutput;
  private cursor = this.restore?.after ?? 0;
  private length = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private pending?: AbortController;
  protected readonly text = signal<string | null>(null);
  protected readonly clipped = signal(this.restore?.clipped ?? false);
  protected readonly paused = signal(false);
  protected readonly failure = signal('');

  constructor() {
    effect(() => {
      const visible = this.session.visible();
      this.active();
      untracked(() => {
        this.stop();
        if (visible && !this.paused()) void this.read();
      });
    });
    const selecting = () => {
      const selection = this.document.getSelection();
      if (selection && !selection.isCollapsed && selection.containsNode(this.log().nativeElement, true)) this.pause();
    };
    this.document.addEventListener('selectionchange', selecting);
    inject(DestroyRef).onDestroy(() => {
      this.document.removeEventListener('selectionchange', selecting);
      this.stop();
    });
  }

  private stop(): void {
    clearTimeout(this.timer);
    this.pending?.abort();
    this.pending = undefined;
  }

  protected pause(): void {
    this.paused.set(true);
    this.restore = undefined;
    this.place.pausedOutput = { after: this.cursor - this.length, until: this.cursor,
      top: this.log().nativeElement.scrollTop, clipped: this.clipped() };
    this.stop();
  }

  protected resume(): void {
    this.restore = this.place.pausedOutput = undefined;
    this.paused.set(false);
    this.failure.set('');
    this.bottom();
    void this.read();
  }

  protected scroll(): void {
    const area = this.log().nativeElement;
    if (this.paused() || area.scrollHeight - area.clientHeight - area.scrollTop > 24) this.pause();
  }

  private bottom(): void {
    const area = this.log().nativeElement;
    area.scrollTop = area.scrollHeight;
  }

  private async read(): Promise<void> {
    if (this.pending || this.paused() || !this.session.visible() || !this.session.current()) return;
    const runId = this.runId(), after = this.cursor;
    const read = this.pending = new AbortController();
    const reply = await this.session.read({ kind: 'apps', runId, output: true, after }, value => printed(value, after), read.signal);
    if (read.signal.aborted || runId !== this.runId() || !this.session.current()) return;
    this.pending = undefined;
    if (!reply.ok) { this.failure.set(reply.error.message); return; }
    const { gap, more } = reply.value, saved = this.restore;
    let { next, text } = reply.value;
    if (saved && !gap && next > saved.until) {
      text = new TextDecoder().decode(encoder.encode(text).subarray(0, saved.until - after));
      next = saved.until;
    }
    this.failure.set('');
    this.cursor = next;
    if (gap || text || this.text() === null) {
      let body = gap ? text : (this.text() ?? '') + text;
      this.length = gap ? encoder.encode(text).length : this.length + next - after;
      if (this.length > retained) {
        const bytes = encoder.encode(body);
        let start = bytes.length - retained;
        while ((bytes[start]! & 0xc0) === 0x80) start++;
        body = new TextDecoder().decode(bytes.subarray(start));
        this.length = bytes.length - start;
        this.clipped.set(true);
      }
      if (gap) this.clipped.set(true);
      this.text.set(body);
      if (!saved) afterNextRender(() => { if (!this.paused()) this.bottom(); }, { injector: this.injector });
    }
    if (saved && (gap || next === saved.until || !more)) {
      this.restore = undefined;
      this.paused.set(true);
      afterNextRender(() => {
        if (!this.paused()) return;
        this.log().nativeElement.scrollTop = gap ? 0 : saved.top;
        this.pause();
      }, { injector: this.injector });
      return;
    }
    // Output has no workspace event. Poll only the selected, visible, following run.
    if (more || this.active()) this.timer = setTimeout(() => void this.read(), more ? 20 : 1000);
  }
}
