import { ChangeDetectionStrategy, Component, computed, input, model, output, signal } from '@angular/core';
import { folderName, type FolderEntry, type FolderProvider } from '../../projects';
import { completedFolderPath, FolderSuggestionsSource } from '../../projects/folder-suggestions-source';
import { IconComponent } from '../../ui';
import type { ProjectFolder } from './work-places';

/** Use the same abortable suggestions as the desktop combobox, inline so each
 * folder has distinct touch targets for browsing inside and selecting it. */
@Component({
  selector: 'ex-phone-repository-picker',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [IconComponent],
  templateUrl: './repository-picker.component.html',
  styleUrl: './repository-picker.component.css',
})
export class RepositoryPickerComponent {
  readonly provider = input.required<FolderProvider>();
  readonly machine = input.required<string>();
  readonly paths = input.required<readonly string[]>();
  readonly initialize = input(false);
  readonly disabled = input(false);
  readonly query = model.required<string>();
  readonly selected = output<ProjectFolder>();
  protected readonly composing = signal(false);
  protected readonly external = computed(() => /^(?:https?:|git@|ssh:)/i.test(this.query().trim()));
  protected readonly active = computed(() => !this.disabled() && !this.external());
  protected readonly suggestions = new FolderSuggestionsSource({
    query: this.query, provider: this.provider, active: this.active, composing: this.composing,
  });
  protected readonly items = computed(() => this.suggestions.items().filter(item => item.dir && !item.clone));
  protected readonly parent = computed(() => {
    const query = this.query().trim();
    if (query === '~/' || query === '~') return '';
    const trimmed = query.replace(/[\\/]$/, '');
    const end = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
    return end < 0 ? '~/' : trimmed.slice(0, end + 1);
  });

  protected browse(entry: FolderEntry): void {
    if (this.active() && this.suggestions.ready() && this.items().includes(entry)) {
      this.query.set(completedFolderPath(this.query(), entry));
    }
  }

  protected choose(entry: FolderEntry): void {
    if (!this.active() || !this.suggestions.ready() || this.composing() || !this.items().includes(entry) ||
        this.paths().includes(entry.path) || !entry.git && !this.initialize()) return;
    this.selected.emit({ name: entry.name || folderName(entry.path), path: entry.path, ...(!entry.git ? { initialize: true } : {}) });
  }
}
