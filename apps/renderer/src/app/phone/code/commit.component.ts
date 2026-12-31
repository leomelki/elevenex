import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import type { WorkspaceCommitFile } from '@elevenex/shared';
import { IconComponent } from '../../ui';
import type { GitSession } from './git-session';

@Component({
  selector: 'ex-phone-commit',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [IconComponent],
  templateUrl: './commit.component.html',
  styleUrls: ['./code.component.css', './commit.component.css'],
})
export class CommitComponent {
  readonly git = input.required<GitSession>();
  readonly diff = output<string>();
  protected composing = false;
  protected readonly labels: Readonly<Record<string, string>> = { A: 'Added', M: 'Modified', U: 'Conflict', D: 'Deleted', R: 'Renamed' };

  protected canPick(file: WorkspaceCommitFile): boolean {
    const selection = this.git().selection;
    return !selection.pending() && !selection.stale() && (selection.selection().includeUnstaged || file.staged);
  }
}
