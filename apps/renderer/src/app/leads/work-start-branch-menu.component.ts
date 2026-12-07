import { A11yModule } from '@angular/cdk/a11y';
import { OverlayModule, type ConnectedPosition } from '@angular/cdk/overlay';
import { ChangeDetectionStrategy, Component, ElementRef, computed, input, output, signal, viewChild } from '@angular/core';
import { BranchPickerComponent, branchItems, selectableBranch, type BranchInfo, type BranchRow } from '../tasks';
import { IconComponent } from '../ui';

/**
 * Below the trigger first: the search field then stays put while results load
 * or narrow, since the list grows downward. Above is the fallback near the
 * bottom of the window.
 */
const POSITIONS: ConnectedPosition[] = [
  { originX: 'start', originY: 'bottom', overlayX: 'start', overlayY: 'top', offsetY: 8 },
  { originX: 'start', originY: 'top', overlayX: 'start', overlayY: 'bottom', offsetY: -8 },
];

/** Shown when the draft yields no slug (empty or non-Latin text); the platform names the branch. */
const NEW_BRANCH = 'new branch';

/**
 * WorkStart's Task-mode branch control: a composer-toolbar trigger that opens an
 * anchored, focus-trapped search dialog over the shared `BranchPicker` rows.
 * The first row keeps the new branch named from the draft; existing branches come
 * from the owner's bounded search, which it restarts on every `opened`. Results
 * are hidden while a search is loading so a stale page can never be picked.
 * Escape, a pick or a backdrop click closes it and focus returns to the trigger.
 */
@Component({
  selector: 'ex-work-start-branch-menu',
  imports: [A11yModule, OverlayModule, BranchPickerComponent, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './work-start-branch-menu.component.html',
  styleUrl: './work-start-branch-menu.component.css',
})
export class WorkStartBranchMenuComponent {
  /** The new branch named from the draft; empty when the platform will name it. */
  readonly branch = input.required<string>();
  /** The chosen existing branch, or null for a new branch from `base`. */
  readonly existing = input<string | null>(null);
  readonly base = input.required<string>();
  readonly query = input('');
  readonly results = input<readonly BranchInfo[]>([]);
  readonly loading = input(false);
  readonly error = input<string | null>(null);
  readonly disabled = input(false);

  /** The menu opened: the owner starts a fresh search for an empty query. */
  readonly opened = output<void>();
  readonly closed = output<void>();
  readonly searched = output<string>();
  readonly existingChosen = output<BranchInfo>();
  readonly newChosen = output<void>();

  protected readonly positions = POSITIONS;
  protected readonly open = signal(false);
  protected readonly highlighted = signal(0);
  protected readonly listId = `work-start-branches-${crypto.randomUUID()}`;
  private readonly trigger = viewChild.required<ElementRef<HTMLButtonElement>>('trigger');

  protected readonly label = computed(() => this.existing() ?? (this.branch() || NEW_BRANCH));
  protected readonly accessibleLabel = computed(() => this.existing()
    ? `Branch: ${this.existing()}, existing branch. Change`
    : `Branch: ${this.branch() || 'a new branch'} from ${this.base()}. Change`);
  /** The new-branch row leads while nothing is typed; matches follow once results settle. */
  protected readonly rows = computed<readonly BranchRow[]>(() => {
    const query = this.query().trim();
    // Always reachable, so an existing choice can be undone even when the draft names no branch yet.
    const fresh: BranchRow[] = query ? [] : [{ kind: 'create', name: this.branch() || NEW_BRANCH }];
    if (this.loading() || this.error()) return fresh;
    return [...fresh, ...branchItems(query, this.results())];
  });

  protected show(): void {
    if (this.disabled() || this.open()) return;
    this.open.set(true);
    this.highlighted.set(0);
    this.opened.emit();
  }

  protected close(restoreFocus = true): void {
    if (!this.open()) return;
    this.open.set(false);
    this.closed.emit();
    if (restoreFocus) this.trigger().nativeElement.focus();
  }

  protected searchFor(value: string): void {
    this.highlighted.set(0);
    this.searched.emit(value);
  }

  protected retry(): void { this.searched.emit(this.query()); }

  protected choose(row: BranchRow): void {
    if (this.disabled() || !selectableBranch(row)) return;
    if (row.kind === 'create') this.newChosen.emit();
    else if (row.kind === 'branch') this.existingChosen.emit(row);
    this.close();
  }

  protected key(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.close();
      return;
    }
    const rows = this.rows();
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!rows.length) return;
      const step = event.key === 'ArrowDown' ? 1 : -1;
      let next = this.highlighted();
      for (let tries = 0; tries < rows.length; tries++) {
        next = (next + step + rows.length) % rows.length;
        if (selectableBranch(rows[next]!)) break;
      }
      this.highlighted.set(next);
    } else if (event.key === 'Enter' && event.target instanceof HTMLInputElement) {
      event.preventDefault();
      const row = rows[this.highlighted()];
      if (row) this.choose(row);
    }
  }
}
