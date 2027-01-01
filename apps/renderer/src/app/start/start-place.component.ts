import { A11yModule } from '@angular/cdk/a11y';
import { OverlayModule, type ConnectedPosition } from '@angular/cdk/overlay';
import { ChangeDetectionStrategy, Component, ElementRef, afterNextRender, computed, inject, Injector, input, linkedSignal, output, signal, viewChild } from '@angular/core';
import type { FoundRepository } from '@elevenex/shared';
import { FolderSuggestionsComponent, type FolderEntry, type FolderProvider } from '../projects';
import { FittedHighlightDirective, IconComponent, KbdComponent } from '../ui';
import { findRepositories, folderPlace, isLocation, repositoryPlace, samePlace, type PlaceLine, type StartPlace } from './start-place';

interface PlaceRow { readonly key: string; readonly place: StartPlace; readonly name: string; readonly detail: string }

/** One sentence that says where it starts. Its name opens the other places. */
@Component({
  selector: 'ex-start-place',
  imports: [A11yModule, OverlayModule, FolderSuggestionsComponent, FittedHighlightDirective, IconComponent, KbdComponent],
  templateUrl: './start-place.component.html',
  styleUrl: './start-place.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class StartPlaceComponent {
  readonly line = input.required<PlaceLine>();
  readonly place = input<StartPlace | null>(null);
  readonly repositories = input<readonly FoundRepository[]>([]);
  /** Shown where the machine cannot be searched. */
  readonly projects = input<readonly { readonly id: string; readonly name: string }[]>([]);
  readonly searching = input(false);
  readonly machine = input('this machine');
  readonly listFolders = input<FolderProvider>();
  readonly disabled = input(false);
  readonly chosen = output<StartPlace>();
  readonly closed = output<void>();

  protected readonly open = signal(false);
  protected readonly query = signal('');
  /** The folder field, for what is not in the list. */
  protected readonly adding = signal(false);
  protected readonly location = signal('');
  protected readonly id = 'start-places-' + crypto.randomUUID();
  protected readonly positions: ConnectedPosition[] = [
    { originX: 'start', originY: 'top', overlayX: 'start', overlayY: 'bottom', offsetY: -6, offsetX: -12 },
    { originX: 'start', originY: 'bottom', overlayX: 'start', overlayY: 'top', offsetY: 6, offsetX: -12 },
  ];
  protected readonly rows = computed<readonly PlaceRow[]>(() => {
    const words = this.query().toLowerCase().trim();
    return this.repositories().length || !this.projects().length
      ? findRepositories(this.repositories(), this.query()).map(row => ({ key: row.path, place: repositoryPlace(row), name: row.name, detail: row.path }))
      : this.projects().filter(row => row.name.toLowerCase().includes(words)).map(row => ({ key: row.id, place: { kind: 'project', id: Number(row.id), name: row.name }, name: row.name, detail: '' }));
  });
  protected readonly more = computed(() => this.repositories().length > this.rows().length && !this.query());
  protected readonly at = linkedSignal<readonly PlaceRow[], number>({ source: this.rows, computation: rows => this.query() ? 0 : Math.max(0, rows.findIndex(row => this.current(row))) });
  protected readonly label = computed(() => { const { before, name, after } = this.line(); return `${before} ${name}${after && ' ' + after}. Choose another place`; });
  private readonly injector = inject(Injector);
  private readonly root = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly trigger = viewChild<ElementRef<HTMLButtonElement>>('trigger');
  private readonly folders = viewChild(FolderSuggestionsComponent);

  show(): void {
    if (this.disabled()) return;
    this.query.set(''); this.location.set('');
    this.adding.set(!this.repositories().length && !this.projects().length);
    this.open.set(true);
    // The trap only keeps the focus inside. Where it goes afterwards depends on how the menu was left.
    if (this.adding()) this.add(); else afterNextRender(() => { this.searchField()?.focus(); this.reveal(); }, { injector: this.injector });
  }
  protected close(restore = true): void {
    if (!this.open()) return;
    this.open.set(false);
    if (restore) this.trigger()?.nativeElement.focus({ preventScroll: true });
  }
  protected outside(event: MouseEvent): void {
    // The folders open a list of their own above this one.
    if (event.target instanceof Element && event.target.closest('.cdk-overlay-pane')) return;
    this.close(false);
  }
  protected current(row: PlaceRow): boolean { return samePlace(row.place, this.place()); }
  protected search(text: string): void {
    if (isLocation(text)) this.add(text.trim()); else this.query.set(text);
  }
  protected add(text = ''): void {
    this.location.set(text); this.adding.set(true);
    afterNextRender(() => {
      const field = this.folders()?.inputElement()?.nativeElement;
      field?.focus(); field?.setSelectionRange(text.length, text.length);
    }, { injector: this.injector });
  }
  protected back(): void {
    this.adding.set(false);
    afterNextRender(() => this.searchField()?.focus(), { injector: this.injector });
  }
  protected pick(place: StartPlace): void {
    this.open.set(false); this.chosen.emit(place);
    afterNextRender(() => this.closed.emit(), { injector: this.injector });
  }
  protected folder(entry: FolderEntry): void { this.pick(folderPlace(entry)); }
  protected key(event: KeyboardEvent): void {
    const rows = this.rows(), last = rows.length;
    if (event.isComposing) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      // The way to add one comes after the last of them.
      this.at.update(at => (at + (event.key === 'ArrowDown' ? 1 : -1) + last + 1) % (last + 1));
      afterNextRender(() => this.reveal(), { injector: this.injector });
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const row = rows[this.at()];
      if (row) this.pick(row.place); else this.add(this.query());
    }
  }
  protected escape(event: Event): void {
    if (event.defaultPrevented) return;
    event.preventDefault(); event.stopPropagation();
    if (this.adding() && this.rows().length) this.back(); else this.close();
  }
  private searchField(): HTMLElement | null { return this.root.ownerDocument.getElementById(this.id + '-search'); }
  private reveal(): void { this.root.ownerDocument.getElementById(`${this.id}-${this.at()}`)?.scrollIntoView({ block: 'nearest' }); }
}
