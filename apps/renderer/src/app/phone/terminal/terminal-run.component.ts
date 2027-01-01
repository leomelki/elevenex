import {
  ChangeDetectionStrategy, Component, DestroyRef, ElementRef, Injector, afterNextRender, afterRenderEffect,
  computed, inject, input, output, signal, untracked, viewChild,
} from '@angular/core';
import type { TaskTerminal, TaskTerminalOperation, TaskTerminalSize } from '@elevenex/shared';
import { TerminalStylePolicy } from '../../task-terminal/terminal-style-nonce';
import type { TerminalSurface } from '../../task-terminal/terminal-surface';
import { ButtonComponent, IconComponent, StatusGlyphComponent } from '../../ui';
import { PhoneWorkspace } from '../phone-workspace';
import { isCurrent, sameAudience, terminalStatus, visibleText, type TerminalPlace, type TerminalRequest } from './terminal-actions';
import { reviewPaste } from './terminal-input';
import { TerminalKeyboardComponent } from './terminal-keyboard.component';
import type { RunNotes } from './terminal-memory';
import { TerminalShareComponent } from './terminal-share.component';
import { PhoneTerminalStream } from './terminal-stream';
import { TerminalTextComponent, historyText } from './terminal-text.component';

const panels = {
  live: 'Terminal', controls: 'Terminal controls', history: 'Output history',
  context: 'Recent context', paste: 'Review paste', share: 'Share terminal',
};

@Component({
  selector: 'ex-phone-terminal-run',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    ButtonComponent, IconComponent, StatusGlyphComponent, TerminalKeyboardComponent,
    TerminalTextComponent, TerminalShareComponent,
  ],
  templateUrl: './terminal-run.component.html',
  styleUrl: './terminal-run.component.css',
  host: {
    '(document:visibilitychange)': 'visibility()',
    '(window:pagehide)': 'suspend()',
    '(window:pageshow)': 'visibility()',
    '(window:blur)': 'blur()',
    '(window:focus)': 'foreground.set(true)',
    '(keydown.escape)': 'escape($event)',
  },
})
export class TerminalRunComponent {
  readonly place = input.required<TerminalPlace>();
  readonly row = input.required<TaskTerminal>();
  readonly notes = input.required<RunNotes>();
  readonly reviewing = input(false);
  readonly windowsBuild = input<number | null>(null);
  readonly request = output<TerminalRequest>();
  readonly closed = output<void>();
  readonly showList = output<void>();
  readonly rowChange = output<TaskTerminal>();
  protected readonly hub = inject(PhoneWorkspace);
  private readonly destroy = inject(DestroyRef);
  private readonly injector = inject(Injector);
  private readonly styles = inject(TerminalStylePolicy);
  private readonly host = viewChild<ElementRef<HTMLElement>>('screen');
  private readonly heading = viewChild.required<ElementRef<HTMLElement>>('heading');
  private readonly keyboard = viewChild(TerminalKeyboardComponent);
  protected readonly stream = signal<PhoneTerminalStream | null>(null);
  protected readonly foreground = signal(true);
  protected readonly mode = signal<keyof typeof panels>('live');
  protected readonly panels = panels;
  protected readonly problem = signal('');
  protected readonly receipt = signal('');
  private receiptTimer?: ReturnType<typeof setTimeout>;
  protected readonly loadFailed = signal(false);
  protected readonly history = signal({ text: '', clipped: false });
  protected readonly scrolled = signal(false);
  protected readonly bracketed = signal(false);
  private readonly pasteFor = signal<TaskTerminal | null>(null);
  protected readonly sharingChanged = computed(() => {
    const seen = this.pasteFor();
    return !!seen && !sameAudience(this.row(), seen);
  });
  protected readonly applicationCursor = signal(false);
  protected readonly status = computed(() => terminalStatus(this.row()));
  protected readonly chat = computed(() => {
    const { taskId, agent } = this.row();
    const last = this.hub.nav.lastThread(taskId);
    return !agent || last?.sessionId === agent.sessionId ? last :
      { screen: 'thread' as const, taskId, sessionId: agent.sessionId };
  });
  protected readonly mayType = computed(() => !this.reviewing() && this.foreground() && this.row().alive &&
    this.row().agent?.keyboard !== 'agent' && !!this.stream()?.writable());
  protected readonly visibleText = visibleText;
  private readonly selected = computed(() => isCurrent(this.hub, this.place()));
  private resizeTimer?: ReturnType<typeof setTimeout>;
  private surface?: TerminalSurface;
  private starting = false;
  private origin?: HTMLElement;
  private drag?: { y: number; height: number };
  private readonly listeners = new AbortController();

  constructor() {
    afterRenderEffect(() => {
      const host = this.host(), row = this.row(), live = this.mode() === 'live' && !this.reviewing();
      untracked(() => {
        if (host && !this.surface && !this.starting && !this.loadFailed()) void this.load();
        if (!live) this.stopTyping();
        this.surface?.setEnded(!row.alive && row.status !== 'starting');
      });
    });
    this.destroy.onDestroy(() => {
      clearTimeout(this.receiptTimer);
      clearTimeout(this.resizeTimer);
      this.listeners.abort();
      this.stream()?.dispose();
      this.surface?.dispose();
      this.surface = undefined;
    });
  }

  protected async load(): Promise<void> {
    const host = this.host()?.nativeElement;
    if (!host || this.starting || this.surface || !this.current()) return;
    this.starting = true;
    this.loadFailed.set(false);
    try {
      const { TerminalSurface, prepareTerminalFonts } = await import('../../task-terminal/terminal-surface');
      await prepareTerminalFonts();
      if (!this.current() || !host.isConnected || this.host()?.nativeElement !== host) return;
      // WebKit can accept a WebGL context and still paint a blank terminal.
      // Keep xterm read-only. Only the native field and deliberate controls send input.
      const surface = this.surface = new TerminalSurface(
        () => false, size => this.fit(size), () => this.styles.retain(), { renderer: 'dom' },
      );
      surface.localEcho.setEnabled(false);
      const build = this.windowsBuild();
      if (build) surface.terminal.options.windowsPty = { backend: 'conpty', buildNumber: build };
      const stream = new PhoneTerminalStream(this.hub.connection.engine, this.place(), this.row(), this.place().runId!,
        surface, this.notes(), {
          current: () => this.current(),
          row: row => this.rowChange.emit(row),
          closed: () => this.closed.emit(),
          stopTyping: () => this.stopTyping(),
        });
      this.stream.set(stream);
      surface.attach(host);
      const term = surface.terminal;
      if (term.textarea) {
        term.textarea.tabIndex = -1;
        term.textarea.inputMode = 'none';
        term.textarea.setAttribute('aria-label', 'Terminal screen');
        // xterm initializes its cursor on the first focus. Its read-only helper
        // never opens a keyboard or takes focus from a control the person chose.
        if ((document.activeElement === document.body || document.activeElement === this.heading().nativeElement) &&
            !document.hidden && this.mode() === 'live' && !this.reviewing()) {
          term.focus();
          term.blur();
          this.heading().nativeElement.focus({ preventScroll: true });
        }
      }
      const scroll = term.onScroll(position => this.scrolled.set(position !== term.buffer.active.baseY));
      const modes = term.onWriteParsed(() => {
        this.applicationCursor.set(term.modes.applicationCursorKeysMode);
        this.bracketed.set(term.modes.bracketedPasteMode);
        if (!this.row().alive) surface.fit();
      });
      this.destroy.onDestroy(() => { scroll.dispose(); modes.dispose(); });
      this.listen(host);
      if (document.hidden) this.suspend();
      else await stream.connect();
    } catch {
      this.stream()?.dispose();
      this.stream.set(null);
      this.surface?.dispose();
      this.surface = undefined;
      this.loadFailed.set(true);
    } finally { this.starting = false; }
  }

  completed(type: TaskTerminalOperation['type']): void {
    if (this.mode() !== 'live') this.back();
    else afterNextRender(() => {
      if (this.current()) this.heading().nativeElement.focus({ preventScroll: true });
    }, { injector: this.injector });
    if (type !== 'interrupt' && type !== 'rerun') return;
    this.receipt.set(type === 'interrupt' ? 'Interrupt sent' : 'Restarted');
    clearTimeout(this.receiptTimer);
    this.receiptTimer = setTimeout(() => this.receipt.set(''), 3000);
  }

  protected back(): void {
    if (this.mode() === 'live') { this.hub.nav.back(); return; }
    this.mode.set('live');
    this.pasteFor.set(null);
    this.history.set({ text: '', clipped: false });
    afterNextRender(() => {
      if (!this.current()) return;
      this.surface?.fit();
      if (this.origin?.isConnected) this.origin.focus({ preventScroll: true });
      else this.heading().nativeElement.focus();
    }, { injector: this.injector });
  }

  protected escape(event: Event): void {
    if (event.defaultPrevented || this.reviewing() || this.mode() === 'live' ||
        event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement) return;
    event.preventDefault();
    event.stopPropagation();
    this.back();
  }

  protected show(mode: Exclude<keyof typeof panels, 'live'>): void {
    if (!this.current() || this.reviewing()) return;
    if (this.mode() === 'live') this.origin = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    if (mode === 'history' && this.surface) this.history.set(historyText(this.surface.terminal.buffer.active));
    if (mode === 'paste') this.pasteFor.set(this.row());
    this.stopTyping();
    this.mode.set(mode);
    afterNextRender(() => { if (this.current()) this.heading().nativeElement.focus(); }, { injector: this.injector });
  }

  protected act(operation: TaskTerminalOperation): void {
    if (!this.current() || this.reviewing()) return;
    this.stopTyping();
    this.request.emit({ type: 'act', row: this.row(), operation });
  }

  protected cursor(typing: boolean): void {
    if (this.surface) this.surface.terminal.options.cursorInactiveStyle = typing ? 'block' : 'outline';
  }

  protected latest(): void {
    this.surface?.terminal.scrollToBottom();
    this.scrolled.set(false);
  }

  protected type(keys: string): void {
    if (this.mode() !== 'live' || !this.send(keys)) return;
    this.latest();
  }

  protected paste(text: string): void {
    if (!this.current() || this.mode() !== 'live' || !this.mayType()) return;
    if (text) {
      const error = this.notes().paste() ? 'A paste draft already exists. Open Draft to review it.' : this.notes().save(text);
      if (error) { this.problem.set(error); return; }
    }
    this.show('paste');
  }

  protected pasteReviewed(keys: string): void {
    if (this.mode() !== 'paste' || this.sharingChanged() || !this.surface || !keys ||
        keys !== reviewPaste(this.notes().paste(), this.surface.terminal.modes.bracketedPasteMode).keys ||
        !this.send(keys)) return;
    this.notes().save('');
    this.back();
    this.latest();
  }

  protected blur(): void {
    this.foreground.set(false);
    this.stopTyping();
  }

  protected suspend(): void {
    clearTimeout(this.resizeTimer);
    this.stopTyping();
    this.stream()?.pause();
    this.surface?.detach();
  }

  protected visibility(): void {
    if (document.hidden) { this.suspend(); return; }
    const host = this.host()?.nativeElement;
    this.foreground.set(document.hasFocus());
    if (!this.current() || !host || !this.surface || this.stream()?.phase() !== 'paused') return;
    this.surface.attach(host);
    void this.stream()?.connect();
  }

  private send(data: string): boolean {
    if (!this.current() || document.hidden || !this.mayType()) return false;
    return !!this.stream()?.input(data, this.pasteFor() ?? this.row());
  }

  private stopTyping(): void {
    if (!this.destroy.destroyed) this.keyboard()?.stop();
  }

  private current(): boolean {
    return !this.destroy.destroyed && this.selected();
  }

  private fit(size: TaskTerminalSize): void {
    // Rotation updates the layout width and the visual viewport height separately.
    // Avoid reflowing a running editor for every intermediate keyboard animation frame.
    clearTimeout(this.resizeTimer);
    const host = this.host()?.nativeElement;
    if (!host) return;
    const { clientWidth, clientHeight } = host;
    this.resizeTimer = setTimeout(() => {
      if (!this.current() || document.hidden || !host.isConnected) return;
      // The next ResizeObserver callback may be throttled. Never send an
      // earlier proposal if the keyboard or rotation already changed the box.
      if (clientWidth === host.clientWidth && clientHeight === host.clientHeight) this.stream()?.resize(size);
    }, 64);
  }

  private listen(host: HTMLElement): void {
    const { signal } = this.listeners;
    host.addEventListener('paste', event => {
      event.preventDefault();
      event.stopImmediatePropagation();
      this.paste(event.clipboardData?.getData('text/plain') ?? '');
    }, { capture: true, signal });
    host.addEventListener('click', () => {
      if (this.mayType() && !this.surface?.terminal.hasSelection()) this.keyboard()?.focus();
    }, { signal });
    // xterm renders only the current rows. Scroll its buffer while preserving pinch zoom and horizontal panning.
    host.addEventListener('touchstart', event => {
      const term = this.surface?.terminal, touch = event.touches[0];
      const height = (term?.element?.querySelector('.xterm-screen')?.clientHeight ?? 0) / (term?.rows ?? 1);
      this.drag = touch && event.touches.length === 1 && height > 0 ? { y: touch.clientY, height } : undefined;
    }, { passive: true, signal });
    host.addEventListener('touchmove', event => {
      const touch = event.touches[0], drag = this.drag;
      if (!touch || event.touches.length !== 1) { this.drag = undefined; return; }
      if (!drag || !this.surface || !event.cancelable) return;
      const lines = Math.trunc((drag.y - touch.clientY) / drag.height);
      if (!lines) return;
      event.preventDefault();
      drag.y -= lines * drag.height;
      this.surface.terminal.scrollLines(lines);
    }, { passive: false, signal });
  }
}
