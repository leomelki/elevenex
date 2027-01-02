import { OverlayModule } from "@angular/cdk/overlay";
import { elementMarker, elementMarkersIn, MAX_BROWSER_ELEMENTS, type SessionChatSlashItem } from "@elevenex/shared";
import { SESSION_DRAG_TYPE, readSessionDrag } from '../../tasks';
import {
  ChangeDetectionStrategy,
  afterNextRender,
  Component,
  computed,
  DestroyRef,
  inject,
  Injector,
  input,
  model,
  output,
  signal,
  viewChild,
  ElementRef,
  type OnChanges,
  type SimpleChanges,
} from "@angular/core";
import {
  AutoHeightDirective,
  ButtonComponent,
  IconButtonComponent,
  IconComponent,
  PresenceComponent,
  KeysPipe,
} from "../../ui";
import type {
  AgentConfig,
  AgentHarness,
  ComposerSubmission,
  ConversationMention,
  ConversationAttachment,
  ConversationMode,
  McpServer,
  PermissionChoice,
  QueuedMessage,
  WaitingMessage,
  RecordingState,
} from "../conversation.models";
import { AgentPickerComponent } from "./agent-picker.component";
import { ComposerQueueComponent } from "./composer-queue.component";
import { MentionComponent } from "./mention.component";
import { MentionMenuComponent } from "./mention-menu.component";
import { SlashMenuComponent } from './slash-menu.component';
import { ModeToggleComponent } from "./mode-toggle.component";
import { PermissionPickerComponent } from "./permission-picker.component";
import { AttachmentsComponent } from "../chat/attachments.component";
import { ElementChipComponent } from "../element/element-chip.component";
import { ElementEditorComponent } from "./element-editor.component";
import type { EditorPosition, EditorSelection } from "./element-editor-dom";
import { elementPlace } from "../element/element-geometry";
import { displayElementMentions, elementMentionNames } from "../element/element-mention-text";
import { ToolsMenuComponent } from "./tools-menu.component";
@Component({
  selector: "ex-composer",
  imports: [
    KeysPipe,
    OverlayModule,
    AutoHeightDirective,
    PresenceComponent,
    ButtonComponent,
    IconButtonComponent,
    IconComponent,
    AgentPickerComponent,
    ComposerQueueComponent,
    MentionComponent,
    MentionMenuComponent,
    SlashMenuComponent,
    ModeToggleComponent,
    PermissionPickerComponent,
    ToolsMenuComponent,
    AttachmentsComponent,
    ElementChipComponent,
    ElementEditorComponent,
  ],
  templateUrl: "./composer.component.html",
  styleUrl: "./composer.component.css",
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    "(dragover)": "dragOver($event)",
    "(dragenter)": "dragOver($event)",
    "(document:dragend)": "dropping.set(null)",
    "(dragleave)": "dragLeave($event)",
    "(drop)": "drop($event)",
    "(paste)": "paste($event)",
  },
})
export class ComposerComponent implements OnChanges {
  private readonly destroy = inject(DestroyRef);
  private readonly injector = inject(Injector);
  private readonly sendAnimations = new Set<Animation>();
  readonly wordsLeaving = signal(false);
  readonly sendButton = viewChild<unknown, ElementRef<HTMLButtonElement>>("sendButton", { read: ElementRef });
  readonly draft = model("");

  constructor() {
    this.destroy.onDestroy(() => {
      for (const animation of this.sendAnimations) animation.cancel();
      this.sendAnimations.clear();
    });
  }
  readonly mode = input<ConversationMode>("code");
  readonly agent = input<AgentConfig>();
  readonly agentPurpose = input('');
  readonly harnesses = input<readonly AgentHarness[]>([]);
  readonly hideAgent = input(false);
  readonly agentLocked = input(true);
  /** Show the agent but allow no model or preset change. */
  readonly agentReadOnly = input(false);
  readonly permissionAriaLabel = input("Permissions");
  readonly permissionVisibleLabel = input("");
  readonly settingsDisabled = input(false);
  readonly settingsBusy = input(false);
  readonly modelsRefreshAvailable = input(false);
  readonly modelsLoading = input(false);
  readonly modelsError = input('');
  readonly modelsRefreshRequested = output<void>();
  readonly modeAvailable = input(true);
  readonly showFork = input(true);
  readonly showSavePreset = input(true);
  readonly reasoningAvailable = input(true);
  readonly fastAvailable = input(true);
  readonly canCompact = input(false);
  readonly showSettings = input(true);
  readonly showTools = input(true);
  readonly attachmentsEnabled = input(false);
  readonly attachments = input<readonly ConversationAttachment[]>([]);
  /** Pick again from a staged element's snapshot. */
  readonly elementRepick = output<NonNullable<ConversationAttachment["element"]>>();
  /** Enables browser element picking from the @ menu and element chips. */
  readonly elementPickAvailable = input(false);
  readonly elementPickRequested = output<void>();
  readonly attachmentRemoved = output<string>();
  readonly attachmentRetry = output<string>();
  readonly fileInput = viewChild<ElementRef<HTMLInputElement>>("fileInput");
  chooseFiles(): void {
    if (!this.disabled() && !this.sending())
      this.fileInput()?.nativeElement.click();
  }
  filesChosen(event: Event): void {
    if (!(event.target instanceof HTMLInputElement)) return;
    const files = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (files.length && !this.disabled() && !this.sending())
      this.filesAttached.emit(files);
    this.focusEditor();
  }
  canSend(): boolean {
    return (
      (!!this.draft().trim() || !!this.attachments().length) &&
      this.attachments().every((file) => file.status === "ready")
    );
  }
  readonly showDictation = input(true);
  /** One line that grows with what is written, for a page whose subject is something else. */
  readonly slim = input(false);
  readonly mentionsEnabled = input(true);
  readonly slashScope = input('');
  readonly slashItems = input<readonly SessionChatSlashItem[]>([]);
  readonly slashStatus = input('');
  readonly slashQuery = signal<string | null>(null);
  readonly slashOpen = computed(() => this.slashQuery() !== null);
  /** Drops must belong to the same connected backend generation. */
  readonly sessionMentionScope = input<string>();
  readonly queueDisabled = input<boolean>();
  readonly waitingFor = input<string>();
  readonly waitingAction = input('Reconnect');
  readonly waiting = input<readonly WaitingMessage[]>([]);
  readonly waitingRemoved = output<string>();
  readonly waitingEdited = output<QueuedMessage>();
  readonly waitingEditing = output<string | null>();
  readonly reconnectRequested = output<void>();
  readonly queueEditable = input(true);
  readonly queueReorderable = input(true);
  /** Why the queue does not go on by itself. Resuming it is then offered. */
  readonly queueHeld = input<string | null>(null);
  readonly queueResumed = output<void>();
  readonly permission = input<string>("ask");
  readonly permissionChoices = input<readonly PermissionChoice[]>();
  readonly servers = input<readonly McpServer[]>([]);
  readonly context = input<readonly ConversationMention[]>([]);
  readonly queue = input<readonly QueuedMessage[]>([]);
  readonly mentionItems = input<readonly ConversationMention[]>([]);
  /** Referenced element snapshots render in the writing line; other files keep their tiles. */
  readonly elementFiles = computed(() =>
    this.attachments()
      .filter((file) => file.element && file.marker)
      .sort((a, b) => (a.marker ?? 0) - (b.marker ?? 0)),
  );
  readonly otherFiles = computed(() => this.attachments().filter((file) => !file.element));
  readonly referencedMarkers = computed(() => new Set(elementMarkersIn(this.draft())));
  readonly allMentionItems = computed<readonly ConversationMention[]>(() => [
    ...this.elementFiles().map((file) => ({
      id: file.element!.id,
      kind: "element" as const,
      label: file.element!.label,
      marker: file.marker,
      meta: elementPlace(file.element!.page),
    })),
    ...this.mentionItems(),
  ]);
  readonly elementNames = computed(() => elementMentionNames(this.elementFiles()));
  readonly displayDraft = computed(() => displayElementMentions(this.draft(), this.elementNames()));
  readonly richMode = signal(false);
  readonly elementEditor = viewChild(ElementEditorComponent);
  protected initialEditorPosition?: EditorPosition;
  readonly unreferencedElements = computed(() => this.elementFiles().filter(file => !this.referencedMarkers().has(file.marker!)));
  focusEditor(): void {
    if (this.elementEditor()) this.elementEditor()!.focus();
    else this.textarea()?.nativeElement.focus({ preventScroll: true });
  }
  /** Apply an owner change even when typing and submission share a render cycle. */
  writeDraft(text: string): void {
    if (text !== this.draft()) this.slashQuery.set(null);
    this.draft.set(text);
    const textarea = this.textarea()?.nativeElement;
    if (textarea && textarea.value !== text) textarea.value = text;
    this.elementEditor()?.writeDraft(text);
  }
  private selection(): EditorSelection {
    const editor = this.elementEditor();
    const textarea = this.textarea()?.nativeElement;
    return editor ? editor.selection() : { start: textarea?.selectionStart ?? this.draft().length, end: textarea?.selectionEnd ?? this.draft().length };
  }
  updateRich(state: { readonly text: string; readonly start: number }): void {
    this.wordsLeaving.set(false);
    this.draft.set(state.text);
    this.updateSuggestionQuery(state.text.slice(0, state.start));
  }
  private updateSuggestionQuery(before: string): void {
    const slash = /^\s*\/([\w.:-]{0,160})$/.exec(before);
    const tokenBoundary = /^[\w.:-]*(?:\s|$)/.test(this.draft().slice(before.length));
    this.slashQuery.set(this.slashScope() && tokenBoundary && !this.disabled() && !this.sending() ? slash?.[1] ?? null : null);
    const match = /(?:^|\s)@([^\s@]*)$/.exec(before);
    this.mentionQuery.set(this.mentionsEnabled() ? (match?.[1] ?? null) : null);
  }
  /** Inserts a named element reference at the native caret, spaced from neighbouring words. */
  insertElement(marker: number): void {
    const glyph = elementMarker(marker);
    if (!glyph || this.disabled() || this.sending()) return;
    // A browser pick stages the parent's attachment before Angular passes the
    // new input here. Wait for its label before calculating the native caret.
    if (!this.elementNames().has(marker)) {
      afterNextRender(() => {
        if (this.elementNames().has(marker)) this.insertElement(marker);
      }, { injector: this.injector });
      return;
    }
    const { start, end } = this.selection();
    this.replaceRange(start, end, glyph);
    this.dropAnnouncement.set(`${this.elementNames().get(marker) ?? "Element"} added to your message.`);
  }
  /** Removing a chip also removes its pins, so no marker is left pointing at nothing. */
  removeElement(file: ConversationAttachment): void {
    const glyph = file.marker ? elementMarker(file.marker) : "";
    if (glyph && this.draft().includes(glyph)) {
      // Keep one space where the pin sat between two words.
      const draft = this.draft().replace(new RegExp(`( ?)${glyph}( ?)`, "g"), (_, lead: string, trail: string) => (lead && trail ? " " : ""));
      this.draft.set(draft);
      const element = this.textarea()?.nativeElement;
      if (element) element.value = draft;
    }
    this.attachmentRemoved.emit(file.id);
    afterNextRender(() => this.focusEditor(), { injector: this.injector });
  }
  removeElementById(id: string): void {
    const file = this.elementFiles().find(file => file.id === id);
    if (file) this.removeElement(file);
  }
  requestElementPick(): void {
    if (!this.elementPickAvailable() || this.disabled() || this.sending()) return;
    if (this.elementFiles().length >= MAX_BROWSER_ELEMENTS) {
      this.dropAnnouncement.set(`You can point at up to ${MAX_BROWSER_ELEMENTS} elements in a message.`);
      return;
    }
    this.elementPickRequested.emit();
  }
  /** The @ menu command consumes its query, then starts a pick. */
  pickFromMentions(): void {
    const { start, end } = this.selection();
    const before = this.draft().slice(0, start);
    const query = /(?:^|\s)@[^\s@]*$/.exec(before);
    if (query) this.replaceRange(before.lastIndexOf("@"), end, "", false);
    this.mentionQuery.set(null);
    this.requestElementPick();
  }
  private replaceRange(start: number, end: number, token: string, spaced = true): void {
    const draft = this.draft();
    const before = draft.slice(0, start);
    const after = draft.slice(end);
    const lead = spaced && before && !/\s$/.test(before) ? " " : "";
    const trail = spaced && !/^\s/.test(after) ? " " : "";
    const inserted = before + lead + token + trail;
    const next = inserted + after;
    const editor = this.elementEditor();
    if (editor) { editor.replace(start, end, lead + token + trail); return; }
    this.draft.set(next);
    const element = this.textarea()?.nativeElement;
    if (element) {
      // Set the value before the selection: a later binding would move the caret.
      element.value = next;
      element.setSelectionRange(inserted.length, inserted.length);
      element.focus({ preventScroll: true });
    }
  }
  readonly running = input(false);
  readonly steeringEnabled = input(true);
  readonly disabled = input(false);
  readonly sending = input(false);
  readonly submissionDisabled = input(false);
  readonly clearOnSubmit = input(true);
  readonly stoppable = input(true);
  readonly recording = input<RecordingState | false>(false);
  readonly placeholder = input("Ask anything, or @ to mention");
  readonly editorLabel = input("Message the agent");
  /** Optional text label for the primary button, such as “Start task”. Omit for the icon-only Send. */
  readonly submitLabel = input<string>();
  /**
   * False keeps the standard icon-only Send while `submitLabel` still names the
   * action in its accessible name and tooltip.
   */
  readonly submitLabelVisible = input(true);
  readonly dropping = signal<'session' | 'files' | null>(null);
  readonly dropAnnouncement = signal('');
  readonly mentionQuery = signal<string | null>(null);
  readonly submitted = output<ComposerSubmission>();
  readonly stop = output<void>();
  readonly modeChanged = output<ConversationMode>();
  readonly agentChanged = output<AgentConfig>();
  readonly permissionChanged = output<string>();
  readonly attach = output<void>();
  readonly filesAttached = output<readonly File[]>();
  readonly mentionInserted = output<ConversationMention>();
  readonly contextRemoved = output<string>();
  readonly dictate = output<void>();
  readonly recordingKept = output<void>();
  readonly recordingDiscarded = output<void>();
  readonly serverChanged = output<{ id: string; on: boolean }>();
  readonly manageServers = output<void>();
  readonly queueSteer = output<string>();
  readonly queueRemove = output<string>();
  readonly queueEdited = output<QueuedMessage>();
  readonly queueReordered = output<readonly string[]>();
  readonly focusLastMessage = output<void>();
  readonly forkAgent = output<void>();
  readonly savePreset = output<AgentConfig>();
  readonly compactRequested = output<void>();
  readonly textarea = viewChild<ElementRef<HTMLTextAreaElement>>("textarea");
  readonly agentPicker = viewChild(AgentPickerComponent);
  readonly mentions = viewChild(MentionMenuComponent);
  readonly slashMenu = viewChild(SlashMenuComponent);
  ngOnChanges(changes: SimpleChanges): void {
    if (this.elementFiles().length && !this.richMode()) {
      const textarea = this.textarea()?.nativeElement;
      if (textarea) {
        this.initialEditorPosition = {
          start: textarea.selectionStart,
          end: textarea.selectionEnd,
          focused: textarea.ownerDocument.activeElement === textarea,
          scrollTop: textarea.scrollTop,
        };
      }
      this.richMode.set(true);
    }
    if (this.disabled() || this.sending() || !this.mentionsEnabled()) this.mentionQuery.set(null);
    if (this.disabled() || this.sending() || changes['slashScope']) this.slashQuery.set(null);
    if (this.disabled() || this.sending() || (!this.mentionsEnabled() && this.dropping() === 'session')) this.dropping.set(null);
  }
  update(event: Event): void {
    if (!(event.target instanceof HTMLTextAreaElement)) return;
    this.wordsLeaving.set(false);
    this.draft.set(event.target.value);
    const before = event.target.value.slice(0, event.target.selectionStart);
    this.updateSuggestionQuery(before);
  }
  send(steer = false): void {
    const text = this.draft().trim();
    if (
      !this.canSend() ||
      this.disabled() ||
      this.sending() ||
      this.submissionDisabled() ||
      this.recording()
    )
      return;
    const textarea = this.elementEditor()?.surface()?.nativeElement ?? this.textarea()?.nativeElement;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const intent = this.waitingFor() ? "queue" : this.running() ? (steer && this.steeringEnabled() ? "steer" : "queue") : "send";
    // Both editor surfaces share a padded content origin. Scrolled drafts use
    // the message rise rather than claiming a visible text origin.
    const rect = textarea?.getBoundingClientRect();
    const style = textarea ? getComputedStyle(textarea) : undefined;
    const sendOrigin = intent === "send" && text && rect && style && !textarea?.scrollTop
      ? { left: rect.left + parseFloat(style.paddingLeft), top: rect.top + parseFloat(style.paddingTop), at: performance.now() }
      : undefined;
    if (!reduced) {
      const button = this.sendButton()?.nativeElement;
      if (button?.animate) {
        this.animateSend(button, [{ transform: "scale(.86)" }, { transform: "scale(1)" }], 320, style?.getPropertyValue("--ease-spring").trim() || "ease-out");
        const icon = button.querySelector("ex-icon");
        if (icon) this.animateSend(icon, [{ transform: "none" }, { transform: "translateY(-4px)", offset: .35 }, { transform: "none" }], 300, style?.getPropertyValue("--ease-out").trim() || "ease-out");
      }
    }
    this.wordsLeaving.set(!reduced);
    this.submitted.emit({
      ...(sendOrigin ? { sendOrigin } : {}),
      text,
      intent,
      context: this.context(),
    });
    if (this.clearOnSubmit()) this.draft.set("");
    this.mentionQuery.set(null);
    this.slashQuery.set(null);
    this.focusEditor();
  }
  private animateSend(element: Element, frames: Keyframe[], duration: number, easing: string): void {
    // Repeated sends restart the small press feedback and release old effects.
    for (const previous of this.sendAnimations) {
      if (previous.effect instanceof KeyframeEffect && previous.effect.target === element) previous.cancel();
    }
    const animation = element.animate(frames, { duration, easing });
    this.sendAnimations.add(animation);
    const done = () => this.sendAnimations.delete(animation);
    animation.onfinish = done;
    animation.oncancel = done;
  }
  insertMention(mention: ConversationMention, source: 'picker' | 'drop' = 'picker'): void {
    if (!this.mentionsEnabled() || this.disabled() || this.sending()) return;
    const { start, end } = this.selection();
    const before = this.draft().slice(0, start);
    const query = /(?:^|\s)@[^\s@]*$/.exec(before);
    const queryStart = query ? before.lastIndexOf('@') : start;
    if (mention.kind === 'element') {
      this.replaceRange(queryStart, end, elementMarker(mention.marker ?? 0));
      this.mentionQuery.set(null);
      return;
    }
    const duplicate = mention.kind === 'session' && this.context().some(item => item.kind === mention.kind && item.id === mention.id);
    if (!duplicate && mention.kind === 'session' && this.context().filter(item => item.kind === 'session').length >= 8) {
      this.dropAnnouncement.set('You can mention up to 8 sessions in a message.'); return;
    }
    if (mention.kind !== 'session' || (source === 'picker' && this.mentionQuery() !== null && query)) {
      if (mention.kind === 'session') this.replaceRange(queryStart, end, '', false);
      else this.replaceRange(queryStart, end, `@${mention.label}`);
    }
    this.focusEditor();
    if (!duplicate) this.mentionInserted.emit(mention);
    this.dropAnnouncement.set(duplicate ? `${mention.label} is already mentioned.` : `Added ${mention.label} to message context.`);
    this.mentionQuery.set(null);
  }
  openMentions(): void {
    this.slashQuery.set(null);
    this.mentionQuery.set("");
    this.focusEditor();
  }
  insertSlash(item: SessionChatSlashItem): void {
    const draft = this.draft();
    const match = /^(\s*)\/[\w.:-]*(?=\s|$)/.exec(draft);
    const { start } = this.selection();
    const tokenStart = match?.[1]?.length ?? 0;
    if (this.slashOpen() && match && start > tokenStart && start <= match[0].length) {
      const gap = /^[ \t]*/.exec(draft.slice(match[0].length))?.[0].length ?? 0;
      this.replaceRange(tokenStart, match[0].length + gap, item.token + ' ', false);
    }
    this.slashQuery.set(null);
    this.focusEditor();
  }
  onKey(event: KeyboardEvent): void {
    if (event.isComposing || this.disabled()) return;
    if (this.slashQuery() !== null) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        this.slashQuery.set(null);
        return;
      }
      if (!event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey) {
        this.slashMenu()?.onKey(event);
        if (event.defaultPrevented) return;
      }
      if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
        // Keep a partial slash query in the draft while the catalogue loads.
        event.preventDefault();
        return;
      }
      if (['Tab', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) this.slashQuery.set(null);
    }
    if (
      this.mentionQuery() !== null &&
      ["ArrowUp", "ArrowDown", "Enter", "Tab", "Escape"].includes(event.key)
    ) {
      this.mentions()?.onKey(event);
      return;
    }
    if (
      this.showSettings() &&
      this.modeAvailable() &&
      !this.settingsDisabled() &&
      !this.settingsBusy() &&
      !this.modelsLoading() &&
      event.shiftKey &&
      event.key === "Tab"
    ) {
      event.preventDefault();
      this.modeChanged.emit(this.mode() === "plan" ? "code" : "plan");
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "j") {
      event.preventDefault();
      this.agentPicker()?.openPicker();
      return;
    }
    if (
      (this.showTools() || this.attachmentsEnabled()) &&
      (event.metaKey || event.ctrlKey) &&
      event.key.toLowerCase() === "u"
    ) {
      event.preventDefault();
      if (this.attachmentsEnabled()) this.chooseFiles();
      else this.attach.emit();
      return;
    }
    if (
      this.showDictation() &&
      (event.metaKey || event.ctrlKey) &&
      event.key.toLowerCase() === "d"
    ) {
      event.preventDefault();
      this.dictate.emit();
      return;
    }
    if (
      (event.metaKey || event.ctrlKey) &&
      event.key === "." &&
      this.running() &&
      this.stoppable()
    ) {
      event.preventDefault();
      this.stop.emit();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      this.send(event.altKey);
    }
    if (
      event.key === "ArrowUp" &&
      !this.draft() &&
      !this.attachments().length
    ) {
      event.preventDefault();
      this.focusLastMessage.emit();
    }
  }
  dragOver(event: DragEvent): void {
    if (event.defaultPrevented) return;
    if (this.mentionsEnabled() && event.dataTransfer?.types.includes(SESSION_DRAG_TYPE)) {
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = this.disabled() || this.sending() ? 'none' : 'copy';
      this.dropping.set(this.disabled() || this.sending() ? null : 'session');
      return;
    }
    if (
      (!this.showTools() && !this.attachmentsEnabled()) ||
      !event.dataTransfer?.types.includes("Files") ||
      this.disabled() ||
      this.sending()
    )
      return;
    event.preventDefault();
    event.stopPropagation();
    this.dropping.set('files');
    event.dataTransfer.dropEffect = "copy";
  }
  dragLeave(event: DragEvent): void {
    if (
      event.relatedTarget instanceof Node &&
      event.currentTarget instanceof Node &&
      event.currentTarget.contains(event.relatedTarget)
    )
      return;
    this.dropping.set(null);
  }
  drop(event: DragEvent): void {
    this.dropping.set(null);
    if (event.defaultPrevented) return;
    if (event.dataTransfer?.types.includes(SESSION_DRAG_TYPE)) {
      event.preventDefault();
      event.stopPropagation();
      if (!this.mentionsEnabled() || this.disabled() || this.sending()) return;
      const reference = readSessionDrag(event.dataTransfer, this.sessionMentionScope());
      if (!reference) { this.dropAnnouncement.set('This session cannot be mentioned here.'); return; }
      this.insertMention(this.mentionItems().find(item => item.kind === 'session' && item.id === reference.id)
        ?? { id: reference.id, kind: 'session', label: reference.title }, 'drop');
      return;
    }
    if (
      (!this.showTools() && !this.attachmentsEnabled()) ||
      !event.dataTransfer?.files.length ||
      this.disabled() ||
      this.sending()
    )
      return;
    event.preventDefault();
    event.stopPropagation();
    const entries = Array.from(event.dataTransfer.items ?? []);
    if (entries.some((item) => item.webkitGetAsEntry?.()?.isDirectory)) return;
    this.filesAttached.emit(Array.from(event.dataTransfer.files));
  }
  paste(event: ClipboardEvent): void {
    if (
      (!this.showTools() && !this.attachmentsEnabled()) ||
      !event.clipboardData?.files.length ||
      this.disabled() ||
      this.sending()
    )
      return;
    event.preventDefault();
    this.filesAttached.emit(Array.from(event.clipboardData.files));
  }
}
