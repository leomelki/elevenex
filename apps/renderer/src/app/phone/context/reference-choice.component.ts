import { DOCUMENT } from '@angular/common';
import {
  ChangeDetectionStrategy, Component, DestroyRef, ElementRef, Injector, afterNextRender, effect, inject, input, signal, viewChild,
} from '@angular/core';
import type { ChatSelection } from '../../session-chat/session-chat.store';
import type { PagePosition } from '../navigation/phone-navigation';
import { PhoneWorkspace } from '../phone-workspace';
import { DraftHandoff, sameWorkspace, type TextReference } from './draft-context';
import { ThreadChoiceComponent } from './thread-choice.component';

/** A short-lived choice within the current page. No content goes into route state. */
export class ReferenceVisit {
  private readonly hub = inject(PhoneWorkspace);
  private readonly handoff = inject(DraftHandoff);
  private readonly injector = inject(Injector);
  private readonly element = inject<ElementRef<HTMLElement>>(ElementRef);
  readonly visit = signal<ReturnType<ReferenceVisit['snapshot']> | null>(null);

  constructor() {
    effect(() => {
      const visit = this.visit();
      if (visit && this.hub.nav.route() === visit.route &&
          (!sameWorkspace(this.hub, visit.target) || this.hub.error())) this.cancel();
    });
  }

  private snapshot(context: TextReference, origin: HTMLElement, returnPosition?: PagePosition) {
    const { nav } = this.hub, task = this.hub.task(), scopeId = this.hub.scope();
    if (!scopeId || task?.state !== 'ready' || this.hub.error() || !origin.isConnected) return null;
    const { projectId, repoId, branchName } = task;
    const target = { scopeId, taskId: task.id, projectId, repoId, branchName };
    const position = { ...nav.position(nav.key()), top: origin.closest('main')?.scrollTop ?? 0 };
    return { context, route: nav.route(), task, target, focus: origin.dataset['focus'], position,
      returnPosition: returnPosition ?? position };
  }

  open(context: TextReference, origin: HTMLElement, returnPosition?: PagePosition): void {
    if (!this.visit()) this.visit.set(this.snapshot(context, origin, returnPosition));
  }

  cancel(): void {
    const visit = this.visit();
    this.visit.set(null);
    if (!visit) return;
    afterNextRender(() => {
      if (this.visit() || this.hub.nav.route() !== visit.route) return;
      const root = this.element.nativeElement;
      const key = visit.focus;
      const button = Array.from(root.querySelectorAll<HTMLElement>('[data-focus]')).find(el => el.dataset['focus'] === key);
      const main = root.closest('main') ?? root.querySelector('main');
      if (main) main.scrollTop = visit.position.top;
      button?.focus({ preventScroll: true });
    }, { injector: this.injector });
  }

  choose(target: ChatSelection): void {
    const visit = this.visit(), { hub } = this;
    if (!visit || hub.nav.route() !== visit.route || !sameWorkspace(hub, visit.target) ||
        target.scopeId !== visit.target.scopeId || target.taskId !== visit.target.taskId || !this.element.nativeElement.isConnected) return;
    hub.nav.remember(hub.nav.key(), visit.returnPosition);
    this.handoff.review(hub, target, visit.context);
  }
}

@Component({
  selector: 'ex-phone-reference-choice',
  imports: [ThreadChoiceComponent],
  host: { '(keydown.escape)': 'escape($event)' },
  templateUrl: './reference-choice.component.html',
  styleUrl: './reference-choice.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ReferenceChoiceComponent {
  readonly owner = input.required<ReferenceVisit>();
  private readonly heading = viewChild.required<ElementRef<HTMLElement>>('heading');

  constructor() {
    const document = inject(DOCUMENT), life = inject(DestroyRef);
    const view: (Window & { CloseWatcher?: new () => EventTarget & { destroy(): void } }) | null = document.defaultView;
    afterNextRender(() => {
      const heading = this.heading().nativeElement, main = heading.closest('main');
      if (main) main.scrollTop = 0;
      heading.focus({ preventScroll: true });
      const watcher = view?.CloseWatcher && new view.CloseWatcher();
      const cancel = () => this.owner().cancel();
      // The shared page header normally leaves the tool. While this local
      // choice owns the page, its Back button should first return to the source.
      const page = main?.closest('ex-phone-page');
      const back = (event: Event) => {
        if (event.target instanceof Element && event.target.closest('button[aria-label="Back"]')) {
          event.stopPropagation();
          cancel();
        }
      };
      page?.addEventListener('click', back, true);
      watcher?.addEventListener('close', cancel);
      document.addEventListener('visibilitychange', cancel);
      life.onDestroy(() => {
        watcher?.destroy();
        page?.removeEventListener('click', back, true);
        document.removeEventListener('visibilitychange', cancel);
      });
    });
  }

  protected escape(event: Event): void {
    event.preventDefault();
    event.stopPropagation();
    this.owner().cancel();
  }
}
