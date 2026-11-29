import { ChangeDetectionStrategy, Component, ElementRef, computed, inject, input, output, signal } from '@angular/core';
import type { TaskArtefact, TaskArtefactAddress, TaskArtefactPart } from '@elevenex/shared';
import { ButtonComponent, IconComponent, SkeletonComponent } from '../ui';
import { ArtefactFormatMarkComponent } from './artefact-format-mark.component';
import {
  artefactKey,
  formatArtefactFullTime,
  formatArtefactTime,
  sameArtefact,
  type ArtefactFolderGroup,
} from './artefact-model';

/** The person's choice in the outline: an artefact, optionally one of its parts. */
export interface ArtefactOutlineChoice {
  readonly artefact: TaskArtefact;
  readonly part?: string;
}

/**
 * The wide folder outline. One roving tab stop; ↑↓, Home and End move between rows.
 * Parts of the open artefact sit under it on a guide line, like sessions under a task.
 */
@Component({
  selector: 'ex-artefact-outline',
  imports: [ArtefactFormatMarkComponent, ButtonComponent, IconComponent, SkeletonComponent],
  templateUrl: './artefact-outline.component.html',
  styleUrl: './artefact-outline.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(keydown)': 'keydown($event)' },
})
export class ArtefactOutlineComponent {
  readonly groups = input.required<readonly ArtefactFolderGroup[]>();
  readonly selected = input<TaskArtefactAddress | null>(null);
  readonly parts = input<readonly TaskArtefactPart[]>([]);
  readonly count = input(0);
  readonly more = input(false);
  readonly loading = input(false);
  /** The rolling window has moved past the newest artefacts. */
  readonly olderWindow = input(false);
  readonly chosen = output<ArtefactOutlineChoice>();
  readonly loadMore = output<void>();
  readonly latestRequested = output<void>();

  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly focusedKey = signal<string | null>(null);
  protected readonly time = formatArtefactTime;
  protected readonly fullTime = formatArtefactFullTime;
  protected readonly key = artefactKey;

  /** The row that owns the outline's single tab stop. */
  protected readonly tabKey = computed(() => {
    const keys = this.groups().flatMap(group => group.items.flatMap(artefact => [
      artefactKey(artefact),
      ...(this.isSelected(artefact) ? this.parts().map(part => this.partKey(artefact, part.id)) : []),
    ]));
    const focused = this.focusedKey();
    if (focused && keys.includes(focused)) return focused;
    const selected = this.selected();
    return selected && keys.includes(artefactKey(selected)) ? artefactKey(selected) : keys[0] ?? null;
  });

  protected isSelected(artefact: TaskArtefact): boolean {
    return sameArtefact(artefact, this.selected());
  }

  protected partKey(artefact: TaskArtefact, part: string): string {
    return `${artefactKey(artefact)}#${part}`;
  }

  protected folderName(path: readonly string[]): string {
    return path.join(' / ');
  }

  protected rowFocused(key: string): void {
    this.focusedKey.set(key);
  }

  protected keydown(event: KeyboardEvent): void {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) || event.altKey || event.metaKey || event.ctrlKey) return;
    const rows = [...this.host.nativeElement.querySelectorAll<HTMLButtonElement>('[data-outline-key]')];
    if (!rows.length) return;
    event.preventDefault();
    const current = rows.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === 'Home' ? 0
      : event.key === 'End' ? rows.length - 1
        : Math.min(rows.length - 1, Math.max(0, current + (event.key === 'ArrowDown' ? 1 : -1)));
    rows[next]?.focus();
  }
}
