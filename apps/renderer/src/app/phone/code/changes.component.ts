import {
  ChangeDetectionStrategy, Component, ElementRef, afterRenderEffect, computed, effect, inject, input, signal, untracked, viewChild,
} from '@angular/core';
import type { TaskReviewComparison } from '@elevenex/shared';
import { ReviewReader } from '../../task-review/review-reader';
import { IconComponent } from '../../ui';
import { PhonePageComponent } from '../navigation/phone-page.component';
import { PhoneWorkspace } from '../phone-workspace';
import { currentCodeScope } from './code-session';
import { safePath } from './code-read';
import { DiffComponent } from './diff.component';
import { caution, injectReviewHistory, ReviewSession, type ChangesRoute } from './review-session';

@Component({
  selector: 'ex-phone-changes',
  changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [ReviewReader],
  imports: [PhonePageComponent, IconComponent, DiffComponent],
  templateUrl: './changes.component.html',
  styleUrls: ['./code.component.css', './changes.component.css'],
  host: { '(keydown)': 'shortcut($event)' },
})
export class ChangesComponent {
  readonly route = input.required<ChangesRoute>();
  protected readonly hub = inject(PhoneWorkspace);
  private readonly surface = viewChild.required(PhonePageComponent);
  private readonly filterField = viewChild<ElementRef<HTMLInputElement>>('field');
  private readonly diff = viewChild(DiffComponent);
  protected readonly filtering = signal(false);
  protected readonly modes = [
    { id: 'uncommitted', title: 'Working tree' },
    { id: 'branch', title: 'Branch' },
    { id: 'last-commit', title: 'Last commit' },
  ] as const;
  protected readonly mode = computed(() => this.route().comparison ?? 'uncommitted');
  protected readonly modeTitle = computed(() => this.modes.find(mode => mode.id === this.mode())!.title);
  protected readonly kinds = { A: 'Added', M: 'Modified', D: 'Deleted', R: 'Renamed' };
  protected readonly review = new ReviewSession(inject(ReviewReader), injectReviewHistory(),
    (path, revision) => this.open(path, revision), () => this.surface().jumpToTop());
  protected readonly warning = computed(() => caution(this.review.path(), this.review.selected()));
  protected readonly wraps = this.review.history.wrap;
  protected readonly canOpen = computed(() => this.review.selected()?.status !== 'D' && safePath(this.review.path()));
  protected readonly canMark = computed(() => !this.review.loading() && !this.review.error() &&
    (!!this.review.selected()?.binary || this.review.content()?.state === 'ready'));
  protected readonly forward = computed(() => {
    const index = this.review.index(), page = this.review.page();
    return !!page && index >= 0 && (index + 1 < page.files.length || page.nextOffset !== null);
  });
  protected readonly backward = computed(() => this.review.index() > 0 ||
    this.review.index() === 0 && this.review.previous().length > 0);
  private readonly scope = computed(() => currentCodeScope(this.hub, this.route()));
  protected composing = false;

  constructor() {
    effect(onCleanup => {
      const route = this.route(), scopeId = this.scope();
      if (!scopeId) return;
      untracked(() => this.review.start({ scopeId, taskId: route.taskId }, route));
      onCleanup(() => this.review.stop());
    });
    afterRenderEffect(() => {
      if (this.filtering()) this.filterField()?.nativeElement.focus();
    });
  }

  protected open(path?: string, revision?: string, comparison = this.mode()): void {
    if (this.hub.nav.route() !== this.route()) return;
    this.hub.nav.open({ screen: 'changes', taskId: this.route().taskId, comparison, path, revision });
  }

  protected switchMode(mode: TaskReviewComparison): void {
    if (mode !== this.mode()) this.open(undefined, undefined, mode);
  }

  protected page(forward: boolean): void {
    this.surface().jumpToTop();
    this.review.move(forward);
  }

  protected workingFile(): void {
    if (!this.canOpen()) return;
    this.hub.nav.open({ screen: 'files', taskId: this.route().taskId, path: this.review.path() });
  }

  protected reload(): void {
    if (this.hub.error()) this.hub.retry();
    else if (this.route().revision) this.open(this.route().path);
    else this.review.refresh();
  }

  protected clearFilter(): void {
    this.filtering.set(false);
    this.review.filter('');
  }

  protected jump(): void { this.diff()?.jump(); }

  protected shortcut(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.isComposing || event.target instanceof HTMLInputElement ||
        !this.review.path() || event.ctrlKey || event.metaKey) return;
    if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      const down = event.key === 'ArrowDown';
      if (down ? this.forward() : this.backward()) this.review.move(down, true);
    } else if (event.key === 'F7') this.diff()?.jump(event.shiftKey);
    else if (!event.altKey && event.key.toLowerCase() === 'v' && this.canMark()) this.review.toggle();
    else return;
    event.preventDefault();
  }
}
