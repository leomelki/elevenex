import {
  ChangeDetectionStrategy, Component, ElementRef, Injector, afterNextRender, computed, effect, inject, input,
  linkedSignal, output, signal, untracked, viewChild,
} from '@angular/core';
import type { InboxCommand, InboxDecision, InboxEvent, InboxOutcome } from '@elevenex/shared';
import type { SessionDraft } from '../session-chat/session-chat-draft';
import { ButtonComponent, DropdownComponent, IconComponent, SegmentedComponent, TooltipDirective, type DropdownOption } from '../ui';
import { InboxActions, target } from './inbox-actions';
import { ownerLabel } from './inbox-labels';
import { InboxStore } from './inbox.store';

type Destination = DropdownOption & (
  | { kind: 'main' }
  | { kind: 'new'; projectId: number; repoId?: number }
  | { kind: 'decision'; row: InboxOutcome; decisionId: number }
  | { kind: 'project' | 'outcome' | 'agent' | 'result'; row: InboxOutcome; resultId?: number }
);
const main: Destination = { id: 'main', kind: 'main', label: 'Main', detail: 'Ask across projects' };
type Contact = DropdownOption & ({ route: 'new' } | { route: 'project' | 'agent'; row: InboxOutcome });

/** A change of recipient is explicit. Never reinterpret writing after a live handoff or a new result. */
@Component({
  selector: 'ex-inbox-composer',
  imports: [ButtonComponent, DropdownComponent, IconComponent, SegmentedComponent, TooltipDirective],
  templateUrl: './inbox-composer.component.html',
  styleUrl: './inbox-composer.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class InboxComposerComponent {
  readonly decision = input<InboxDecision>();
  readonly result = input<InboxEvent>();
  readonly navigated = output<void>();
  protected readonly store = inject(InboxStore);
  protected readonly actions = inject(InboxActions);
  private readonly injector = inject(Injector);
  private readonly editor = viewChild.required<ElementRef<HTMLTextAreaElement>>('editor');
  protected readonly options = computed<readonly Destination[]>(() => {
    const place = this.store.place(), row = this.store.summary();
    if (place?.kind === 'new') {
      const projectId = place.projectId, repoId = this.store.repositoryId();
      const project = this.store.projects().find(item => Number(item.id) === projectId);
      return [{ id: 'new:' + projectId + ':' + (repoId ?? 'default'), kind: 'new', projectId, repoId,
        label: project?.name ?? 'New goal', detail: 'Start a separate goal' }, main];
    }
    if (!row || row.role === 'main') return [main];
    const destinations: Destination[] = [];
    const key = [row.id, row.ownerId, row.generation].join(':'), owner = ownerLabel(row);
    const decision = this.decision(), result = this.result();
    if (decision) destinations.push({ id: key + ':decision:' + decision.id, kind: 'decision', row, decisionId: decision.id,
      label: 'Decision · ' + owner, detail: decision.question });
    if (result) destinations.push({ id: key + ':result:' + result.id, kind: 'result', row, resultId: result.id,
      label: 'Result #' + result.id + ' · ' + owner, detail: row.title });
    if (row.role === 'lead') destinations.push({ id: key + ':project', kind: 'project', row, label: row.project + ' · ' + row.owner, detail: 'Whole project' });
    destinations.push({ id: key + ':goal', kind: 'outcome', row, label: row.title, detail: 'Goal · ' + owner },
      { id: key + ':agent', kind: 'agent', row, label: row.owner, detail: 'Direct message' }, main);
    return destinations;
  });
  // Routes are deliberately separate from sendable destinations. Switching recipients
  // opens the addressed work and restores its own draft, leaving Main's writing alone.
  private readonly contacts = computed<readonly Contact[]>(() => {
    if (this.store.place()?.kind !== 'main' && this.store.active()?.role !== 'main') return [];
    const contacts: Contact[] = [];
    if (this.store.projects().length) contacts.push({ id: 'start', route: 'new', label: 'New goal', detail: 'Choose a project' });
    for (const row of this.store.work().items) {
      if (!row.projectId || !['active', 'ready', 'accepted'].includes(row.state)) continue;
      const id = 'contact:' + [row.id, row.ownerId, row.generation].join(':');
      if (row.role === 'lead') contacts.push({ id, row, route: 'project', label: row.project + ' · ' + row.owner, detail: 'Whole project' });
      else if (row.role === 'worker') contacts.push({ id, row, route: 'agent', label: row.owner,
        detail: row.project + ' · ' + (ownerLabel(row) === row.owner ? row.title : 'Direct message') });
    }
    return contacts;
  });
  private readonly defaultKind = computed(() => {
    if (this.store.place()?.kind === 'new') return 'new';
    if (this.store.place()?.kind === 'main' || this.store.active()?.role === 'main') return 'main';
    if (this.store.place()?.kind === 'project') return 'project';
    if (this.decision()) return 'decision';
    if (this.result()) return 'result';
    return 'outcome';
  });
  private readonly chosen = linkedSignal({
    source: () => this.store.place(),
    computation: (): Destination | null => null,
  });
  private readonly intent = linkedSignal({ source: () => this.store.place(), computation: (): 'message' | 'steer' => 'message' });
  protected readonly destination = computed(() => {
    const chosen = this.chosen(), options = this.options();
    return chosen ? options.find(option => option.id === chosen.id) ?? chosen :
      options.find(option => option.kind === this.defaultKind()) ?? options[0]!;
  });
  protected readonly changed = computed(() => !this.options().some(option => option.id === this.destination().id));
  protected readonly recipients = computed(() => this.changed() ? [{ ...this.destination(), disabled: true }, ...this.options()] :
    [...this.options(), ...this.contacts()]);
  protected readonly mode = computed(() => this.destination().kind === 'agent' ? 'message' : this.intent());
  protected readonly intents = computed(() => [
    { id: 'message', label: 'Ask', title: 'Ask a question without changing the goal' },
    { id: 'steer', label: this.destination().kind === 'result' ? 'Request change' : 'Steer', title: 'Change what the owner should do' },
  ]);
  protected readonly hasIntents = computed(() => ['project', 'outcome', 'result'].includes(this.destination().kind));
  private readonly address = computed(() => this.destination().id + (this.hasIntents() ? ':' + this.mode() : ''));
  private readonly bound = signal<{ key: string; draft: SessionDraft } | null>(null);
  protected readonly draft = computed(() => this.bound()?.key === this.address() ? this.bound()?.draft : undefined);
  protected readonly placeholder = computed(() => {
    switch (this.destination().kind) {
      case 'main': return 'Ask about your projects…';
      case 'decision': return 'Write your own answer…';
      case 'new': return 'Describe the result you want…';
      default: return this.mode() === 'steer' ? 'What should change?' : 'Ask a question…';
    }
  });
  protected readonly unavailable = computed(() => {
    const destination = this.destination();
    if (this.changed()) return 'The recipient or version has changed. Choose a destination to continue.';
    if (destination.kind === 'main' && this.store.active()?.state === 'recovery') return 'Review the interruption before sending.';
    if ('row' in destination) {
      if (destination.kind === 'result' && (destination.row.resultId !== destination.resultId || this.result()?.stale))
        return 'Choose the latest result or message the owner about this version.';
      if (destination.row.state === 'stopped') return 'This goal has stopped.';
      if (destination.row.state === 'recovery') return 'Review the interruption before sending.';
      if (destination.row.state === 'paused') return 'Resume work before sending.';
    }
    return '';
  });
  protected readonly disabled = computed(() => {
    const draft = this.draft(), destination = this.destination();
    return !draft?.text().trim() || draft.text().length > 16_384 || draft.restoring() || !!draft.error() ||
      !!draft.retained().length || !!this.unavailable() || this.actions.disabled() || !this.store.place() ||
      (destination.kind === 'new' && !destination.repoId) ||
      (destination.kind === 'main' && (!this.store.mainReady() || (this.store.place()?.kind !== 'main' && !this.chosen() && !this.store.active())));
  });

  constructor() {
    effect(() => {
      const key = this.address();
      this.store.machine();
      untracked(() => this.bound.set({ key, draft: this.actions.draft(key) }));
    });
  }

  focus(kind?: Destination['kind'], steer = false): void {
    if (kind) {
      const destination = this.options().find(item => item.kind === kind);
      if (destination) {
        this.chosen.set(destination);
        this.intent.set(steer ? 'steer' : 'message');
      }
    }
    afterNextRender(() => this.editor().nativeElement.focus({ preventScroll: true }), { injector: this.injector });
  }

  protected select(id: string): void {
    const contact = this.contacts().find(item => item.id === id);
    if (contact || id === main.id) {
      if (!contact) this.store.showMain();
      else if (contact.route === 'new') this.store.newGoal();
      else if (contact.route === 'project' && contact.row.projectId) this.store.showProject(contact.row.projectId);
      else {
        this.store.showOutcome(contact.row.id);
        this.chosen.set(this.options().find(item => item.kind === 'agent') ?? null);
      }
      this.navigated.emit();
      return;
    }
    const destination = this.options().find(item => item.id === id);
    if (!destination) return;
    this.chosen.set(destination);
    this.intent.set('message');
    this.focus();
  }

  protected changeIntent(id: string): void {
    if (id !== 'message' && id !== 'steer') return;
    this.chosen.set(this.destination());
    this.intent.set(id);
  }

  protected edit(value: string): void {
    // Keep this address even if the decision is answered or the owner changes in another window.
    if (!this.chosen()) this.chosen.set(this.destination());
    this.draft()?.setText(value);
  }

  protected keydown(event: KeyboardEvent): void {
    if (event.key !== 'Enter' || event.isComposing || event.shiftKey || event.altKey || event.defaultPrevented) return;
    event.preventDefault();
    if (!event.repeat) this.send();
  }

  protected send(): void {
    const draft = this.draft();
    if (!draft || this.disabled()) return;
    const destination = this.destination(), text = draft.text(), requestId = crypto.randomUUID();
    let command: InboxCommand;
    switch (destination.kind) {
      case 'main': command = { kind: 'main', requestId, text }; break;
      case 'new': command = { kind: 'new', requestId, text, projectId: destination.projectId, repoId: destination.repoId }; break;
      case 'decision':
        command = { kind: 'answer', ...target(destination.row), requestId, text, decisionId: destination.decisionId };
        break;
      default:
        command = { kind: this.mode(), ...target(destination.row), requestId, text,
          ...(destination.kind === 'agent' ? { recipientId: destination.row.ownerId } : {}),
          ...(destination.kind === 'project' && this.mode() === 'steer' ? { projectWide: true } : {}),
          ...(destination.kind === 'result' ? { resultId: destination.resultId } : {}) };
    }
    void this.actions.submit(command, draft).then(() => {
      if (destination.kind === 'decision' && this.draft() === draft && !draft.text() && !draft.retained().length) this.chosen.set(null);
    });
  }
}
