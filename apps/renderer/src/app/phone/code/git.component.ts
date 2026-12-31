import {
  ChangeDetectionStrategy, Component, DestroyRef, ElementRef, afterRenderEffect, computed, effect, inject, input, signal, untracked, viewChild,
} from '@angular/core';
import { WORKSPACE_BRANCH_NAME_LIMIT } from '@elevenex/shared';
import { IconComponent } from '../../ui';
import { PhonePageComponent } from '../navigation/phone-page.component';
import type { CodeRoute } from '../navigation/phone-route';
import { PhoneWorkspace } from '../phone-workspace';
import { currentCodeScope, injectCodeSession } from './code-session';
import { CommitComponent } from './commit.component';
import { GitSession } from './git-session';

@Component({
  selector: 'ex-phone-git',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [PhonePageComponent, IconComponent, CommitComponent],
  host: { '(keydown)': 'shortcut($event)' },
  templateUrl: './git.component.html',
  styleUrls: ['./code.component.css', './git.component.css'],
})
export class GitComponent {
  readonly route = input.required<Extract<CodeRoute, { screen: 'git' }>>();
  protected readonly hub = inject(PhoneWorkspace);
  private readonly owner = inject(DestroyRef);
  private readonly root = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly page = viewChild.required(PhonePageComponent);
  private readonly session = injectCodeSession();
  private readonly scope = computed(() => this.hub.task()?.state === 'ready' ? currentCodeScope(this.hub, this.route()) : undefined);
  protected readonly drafts = computed(() => this.session.unsaved().filter(file => file.taskId === this.route().taskId));
  protected readonly record = computed(() => this.session.operations(this.route().taskId));
  protected readonly git = signal<GitSession | null>(null);
  protected readonly titles = { status: 'Git', commit: 'Commit', rename: 'Rename branch', confirm: 'Confirm' };
  protected readonly verb = { commit: 'Commit locally', push: 'Push branch', sync: 'Pull changes', 'rename-branch': 'Rename branch' };
  protected readonly label = { commit: 'Commit', push: 'Push', sync: 'Pull', 'rename-branch': 'Branch rename' };
  protected readonly nameLimit = WORKSPACE_BRANCH_NAME_LIMIT;
  private previous = '';

  constructor() {
    effect(onCleanup => {
      const route = this.route(), scopeId = this.scope(), writes = this.record();
      if (!scopeId) { this.git.set(null); return; }
      const git = new GitSession(this.hub.api, { scopeId, taskId: route.taskId }, writes,
        () => !this.owner.destroyed && this.hub.nav.route() === route && this.scope() === scopeId &&
          this.hub.task()?.state === 'ready', () => this.drafts().length > 0);
      this.git.set(git);
      onCleanup(() => git.stop());
    });
    // A previous visit may still own a write. Read the status once it completes.
    effect(() => {
      const git = this.git();
      if (git && !git.writes.pending()) untracked(() => { if (!git.summary()) void git.refresh(); });
    });
    let last = this.hub.store.shownGit()?.summary;
    effect(() => {
      const status = this.hub.store.shownGit()?.summary, git = this.git();
      if (status && git && status !== last) untracked(() => git.update(status));
      last = status;
    });
    afterRenderEffect(() => {
      const step = this.git()?.step();
      if (!step || this.previous === step) return;
      const previous = this.previous;
      this.previous = step;
      if (!previous || !this.hub.scope()) return;
      this.page().jumpToTop();
      const focus = step === 'rename' ? '[data-focus="branch-name"]' :
        step === 'status' ? '[data-focus="git-refresh"]' : '[data-step-heading]';
      this.root.querySelector<HTMLElement>(focus)?.focus({ preventScroll: true });
    });
  }

  protected changes(path?: string): void {
    this.hub.nav.open({ screen: 'changes', taskId: this.route().taskId, comparison: 'uncommitted', path });
  }

  protected shortcut(event: KeyboardEvent): void {
    const git = this.git();
    if (event.defaultPrevented || event.isComposing || event.key !== 'Escape' || !git || git.step() === 'status') return;
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
    event.preventDefault();
    git.cancel();
  }
}
