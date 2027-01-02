import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, Injector, afterNextRender, afterRenderEffect, computed, effect, inject, input, output, untracked, viewChild, type AnimationCallbackEvent } from '@angular/core';
import { ChatComponent, ComposerComponent, type ComposerSubmission } from '../conversation';
import { LeadStore } from '../leads/lead.store';
import type { Machine } from '../machines';
import { firstExchange } from '../session-chat/session-chat-first-message';
import { SessionWelcomeComponent } from '../session-chat/session-welcome.component';
import { ButtonComponent, FoldComponent } from '../ui';
import { WorkspaceStore } from '../workspace/workspace.store';
import { StartHandover } from './start-handover';
import { StartPlaceComponent } from './start-place.component';
import type { StartPlace } from './start-place';
import { StartStore } from './start.store';

/** The chat that every piece of work begins in. Typing works before the machine does, and the message shows as
 * soon as it is sent. The owner mounts the real conversation behind it and takes it away. */
@Component({
  selector: 'ex-start-chat',
  imports: [ChatComponent, ComposerComponent, SessionWelcomeComponent, StartPlaceComponent, ButtonComponent, FoldComponent],
  templateUrl: './start-chat.component.html',
  styleUrls: ['./start-chat.component.css', '../session-chat/session-start-layout.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(keydown)': 'key($event)', '(dragover)': 'dragOver($event)', '(drop)': 'drop($event)', '(dragleave)': 'composer()?.dragLeave($event)' },
})
export class StartChatComponent {
  protected readonly start = inject(StartStore);
  protected readonly workspace = inject(WorkspaceStore);
  private readonly leads = inject(LeadStore);
  readonly machine = input.required<Machine>();
  readonly active = input(true);
  readonly reconnectAction = input('Try again');
  readonly reconnectRequested = output<void>();
  readonly left = output<void>();

  protected readonly message = this.start.message;
  protected readonly exchanges = computed(() => { const message = this.message(); return message ? [firstExchange(message)] : []; });
  protected readonly choosing = computed(() => { const message = this.message(); return !message || !!message.error && !!message.editable; });
  protected readonly loading = computed(() => !this.start.options() && !this.start.older() && !this.start.optionsError() && !this.start.agents.cards().length);
  protected readonly note = computed(() => this.start.options() && !this.start.options()!.providers.length
    ? `No agent is installed on ${this.machine().name}. Install Claude Code or Codex there.` : '');
  /** Said instead of the place while the machine is not there. */
  protected readonly notice = computed<{ readonly text: string; readonly action?: string; readonly run?: () => void } | null>(() => {
    const machine = this.machine(), ask = { action: this.reconnectAction(), run: () => this.reconnectRequested.emit() };
    if (this.workspace.canRead()) {
      const error = !this.workspace.loading() && !this.workspace.projects().length && this.workspace.error() || this.start.optionsError();
      return error ? { text: error, action: 'Try again', run: () => { void this.workspace.refresh(); this.start.reload(); } } : null;
    }
    if (machine.conn === 'fail') return { text: machine.error?.smartAppControl ? machine.error.step : `${machine.name} could not be reached. ${this.sentence(machine.error?.step ?? machine.last)}`, ...ask };
    if (this.start.trouble()) return { text: `${machine.name} could not be reached yet. ${this.sentence(this.start.trouble())} Trying again…` };
    return this.workspace.scopeId() && !machine.busy ? { text: `${machine.name} is offline. Your message goes out when it is back.`, ...ask } : { text: `Connecting to ${machine.name}…` };
  });
  readonly composer = viewChild(ComposerComponent);
  private readonly picker = viewChild(StartPlaceComponent);
  private readonly welcome = viewChild(SessionWelcomeComponent, { read: ElementRef<HTMLElement> });
  private readonly field = viewChild(ComposerComponent, { read: ElementRef<HTMLElement> });
  private readonly root = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly injector = inject(Injector);
  private readonly motion = new StartHandover();
  private welcomed?: DOMRect;
  private frame?: number;

  constructor() {
    this.start.watched.update(count => count + 1);
    untracked(() => this.start.refresh());
    const destroy = inject(DestroyRef);
    destroy.onDestroy(() => {
      this.start.watched.update(count => count - 1);
      this.motion.dispose();
      if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    });
    // Also when somebody asks for a new one while it is open.
    const wanted = computed(() => ({ active: this.active(), asked: this.leads.creating() }), { equal: (a, b) => a.active === b.active && a.asked === b.asked });
    afterRenderEffect(() => { if (wanted().active) untracked(() => this.focus()); });
    effect(() => { if (this.leads.creating()) untracked(() => this.start.refresh()); });
  }

  /** Where the message is painted, for the conversation that goes on with it. */
  messageTop(): number | undefined { return this.root.querySelector('ex-message')?.getBoundingClientRect().top; }
  /** The caret moves with the field that takes over. */
  caret(): readonly [number, number] | null {
    const field = this.composer()?.textarea()?.nativeElement;
    return field && field === field.ownerDocument.activeElement ? [field.selectionStart, field.selectionEnd] : null;
  }

  /** Somebody asked to write, wherever the focus is now. */
  write(): void { this.composer()?.focusEditor(); }

  /** An opening view can still be inert for a frame or two. */
  private focus(tries = 8): void {
    const document = this.root.ownerDocument, now = document.activeElement;
    if (this.frame !== undefined) { cancelAnimationFrame(this.frame); this.frame = undefined; }
    // Somebody is at work in here already, or somewhere else.
    if (this.root.contains(now) || now instanceof HTMLElement && now.closest('[role="dialog"], [role="menu"], input, textarea, [contenteditable="true"]')?.checkVisibility()) return;
    this.composer()?.focusEditor();
    if (!this.root.contains(document.activeElement) && tries > 0) this.frame = requestAnimationFrame(() => this.focus(tries - 1));
  }

  protected submit({ text, sendOrigin }: ComposerSubmission): void {
    if (this.start.placeNeeded()) { this.picker()?.show(); return; }
    const before = this.field()?.nativeElement.getBoundingClientRect();
    this.welcomed = this.welcome()?.nativeElement.getBoundingClientRect();
    if (!this.start.submit(text, sendOrigin)) return;
    this.composer()?.writeDraft('');
    this.settle(before);
  }
  protected edit(): void {
    const before = this.field()?.nativeElement.getBoundingClientRect();
    this.start.edit();
    this.composer()?.writeDraft(this.start.draft());
    this.composer()?.focusEditor();
    this.settle(before);
  }
  protected focusMessage(): void { this.root.querySelector<HTMLElement>('ex-message')?.focus({ preventScroll: true }); }
  protected act(): void { this.start.act(); this.composer()?.focusEditor(); }
  protected choose(place: StartPlace): void { this.start.choose(place); }
  protected detach(id: string): void { this.start.detach(id); this.composer()?.focusEditor(); }
  protected pick(card: string): void { this.start.agents.choose(card); this.composer()?.focusEditor(); }
  protected leaveWelcome(event: AnimationCallbackEvent): void {
    if (event.target instanceof HTMLElement) this.motion.leave(event.target, this.root, this.welcomed, event.animationComplete);
    else event.animationComplete();
  }
  /** The composer travels to its new place. */
  private settle(before: DOMRect | undefined): void {
    afterNextRender(() => {
      const field = this.field()?.nativeElement;
      if (field && before) this.motion.glide(field, before.top - field.getBoundingClientRect().top);
    }, { injector: this.injector });
  }
  private sentence(text = ''): string { return text && !/[.!?]$/u.test(text) ? text + '.' : text; }

  protected key(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.isComposing) return;
    if (event.key === 'Escape') {
      if (!this.leads.creating()) return;
      event.preventDefault(); event.stopPropagation();
      this.left.emit();
    } else if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && !this.message()) {
      // A Mac writes another sign with Alt, and not every keyboard says which key it was.
      const card = this.start.agents.cards()[Number(/^Digit([1-9])$/u.exec(event.code)?.[1] ?? event.key) - 1];
      if (card?.id) { event.preventDefault(); this.pick(card.id); }
    }
  }
  protected dragOver(event: DragEvent): void { if (!event.defaultPrevented && event.dataTransfer?.types.includes('Files')) this.composer()?.dragOver(event); }
  protected drop(event: DragEvent): void { if (!event.defaultPrevented && event.dataTransfer?.types.includes('Files')) this.composer()?.drop(event); }
}
