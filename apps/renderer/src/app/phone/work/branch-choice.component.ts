import { ChangeDetectionStrategy, Component, computed, effect, inject, input, signal } from '@angular/core';
import { WORKSPACE_BRANCH_NAME_LIMIT, WORKSPACE_BRANCH_REF_LIMIT, type WorkspaceBranch, type WorkspaceRepository } from '@elevenex/shared';
import { branchFromTitle, shortBranchName, validBranchName } from '../../tasks';
import { IconComponent } from '../../ui';
import { PhoneWorkspace } from '../phone-workspace';
import type { StartDraft } from './start-draft';
import { WorkFocus } from './work-focus';

@Component({
  selector: 'ex-phone-branch-choice',
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './branch-choice.component.html',
  styleUrl: './branch-choice.component.css',
})
export class BranchChoiceComponent {
  readonly draft = input.required<StartDraft>();
  readonly repository = input.required<WorkspaceRepository>();
  readonly lead = input.required<boolean>();
  readonly title = input.required<string>();
  readonly disabled = input(false);
  protected readonly validName = validBranchName;
  protected readonly suggest = branchFromTitle;
  protected readonly short = shortBranchName;
  protected readonly maxName = WORKSPACE_BRANCH_NAME_LIMIT;
  protected readonly maxQuery = WORKSPACE_BRANCH_REF_LIMIT;
  protected readonly loading = signal(false);
  protected readonly error = signal('');
  protected readonly composing = signal(false);
  protected readonly rows = signal<readonly WorkspaceBranch[]>([]);
  protected readonly query = computed(() => this.draft().search().trim());
  private readonly hub = inject(PhoneWorkspace);
  private readonly focus = new WorkFocus();
  private readonly retry = signal(0);

  constructor() {
    effect(onCleanup => {
      const draft = this.draft(), target = draft.picking(), query = this.query();
      const scope = this.hub.scope(), repoId = this.repository().id;
      this.retry();
      this.rows.set([]);
      this.error.set('');
      this.loading.set(false);
      if (!scope || !target || this.disabled() || this.composing()) return;
      let active = true;
      this.loading.set(true);
      const timer = setTimeout(async () => {
        const name = shortBranchName(query);
        const reply = await this.hub.api.workspaceBranches(scope, { repoId, query: name, limit: 50, includeRemote: true });
        if (!active || this.hub.scope() !== scope || this.repository().id !== repoId ||
            draft.picking() !== target || this.query() !== query) return;
        this.loading.set(false);
        if (!reply.ok) this.error.set(reply.error.message);
        else this.rows.set(name === query ? reply.value :
          reply.value.filter(item => item.ref?.toLowerCase().startsWith(query.toLowerCase())));
      }, 160);
      onCleanup(() => { active = false; clearTimeout(timer); });
    });
  }

  protected again(): void { this.retry.update(value => value + 1); }

  protected search(target: 'existing' | 'base' | null): void {
    if (this.disabled() || target === 'existing' && this.lead()) return;
    this.draft().search.set('');
    this.draft().picking.set(target);
    this.focus.move(target ? 'branch-search' : this.draft().existing() ? 'change-existing' : 'choose-base', 'center');
  }

  protected choose(row: WorkspaceBranch): void {
    const draft = this.draft(), target = draft.picking();
    if (this.disabled() || this.loading() || !this.rows().includes(row) || !target || !this.hub.scope()) return;
    if (target === 'existing') {
      if (row.heldTaskName || this.lead()) return;
      draft.existing.set(row);
      draft.base.set(null);
    } else draft.base.set(row);
    this.search(null);
  }
}
