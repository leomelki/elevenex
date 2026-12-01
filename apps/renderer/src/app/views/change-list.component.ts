import { ScrollingModule, CdkVirtualScrollViewport } from '@angular/cdk/scrolling';
import type { ListRange } from '@angular/cdk/collections';
import { afterRenderEffect, ChangeDetectionStrategy, Component, computed, input, output, viewChild } from '@angular/core';
import { IconComponent } from '../ui';
import { ChangeFile, CHANGE_STATUS_LABEL, fileName, folderName } from './view.models';

type ChangeRow = { readonly id: string; readonly label: string; readonly file?: ChangeFile };

@Component({
  selector: 'ex-change-list',
  host: { '[class.menu]': "appearance() === 'menu'" },
  imports: [IconComponent, ScrollingModule],
  templateUrl: './change-list.component.html',
  styleUrl: './change-list.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ChangeListComponent {
  private readonly prefix = `changes-${crypto.randomUUID()}`;
  readonly items = input<readonly (ChangeFile | undefined)[]>([]);
  readonly active = input<string>();
  readonly activeIndex = input<number>();
  readonly grouped = input(true);
  readonly label = input('Changed files');
  /** `menu` highlights the current row the way menu items do on a raised popover. */
  readonly appearance = input<'list' | 'menu'>('list');
  readonly selected = output<string>();
  readonly activated = output<string>();
  readonly indexSelected = output<number>();
  readonly rangeChange = output<ListRange>();
  protected readonly viewport = viewChild(CdkVirtualScrollViewport);
  protected readonly names = fileName;
  protected readonly folders = folderName;
  protected readonly statuses = CHANGE_STATUS_LABEL;
  protected readonly rows = computed<readonly (ChangeRow | undefined)[]>(() => {
    if (!this.grouped()) return this.items().map(file => file && ({ id: file.id, label: file.path, file }));
    const rows: ChangeRow[] = [];
    let previous = '';
    for (const file of this.items()) {
      if (!file) continue;
      const group = [file.repository, folderName(file.path)].filter(Boolean).join(' / ');
      if (group && group !== previous) rows.push({ id: `folder:${file.id}`, label: group });
      previous = group;
      rows.push({ id: file.id, label: file.path, file });
    }
    return rows;
  });
  protected readonly trackRow = (index: number, row?: ChangeRow): string | number => row?.id ?? index;
  private readonly activeRow = computed(() => !this.grouped() && this.activeIndex() !== undefined
    ? this.activeIndex()! : this.rows().findIndex(row => row?.file && row.file.id === this.active()));
  protected rowId(fileId: string): string { return `${this.prefix}-${encodeURIComponent(fileId)}`; }

  constructor() {
    afterRenderEffect(() => {
      const viewport = this.viewport();
      const index = this.activeRow();
      if (viewport && index >= 0) {
        const top = viewport.measureScrollOffset('top'), height = viewport.getViewportSize();
        const rowTop = index * 32;
        if (rowTop < top) viewport.scrollToIndex(index);
        else if (rowTop + 32 > top + height) viewport.scrollToOffset(rowTop + 32 - height);
      }
    });
    afterRenderEffect(onCleanup => {
      const viewport = this.viewport();
      if (this.grouped() || !viewport) return;
      this.rangeChange.emit(viewport.getRenderedRange());
      const sub = viewport.renderedRangeStream.subscribe(range => this.rangeChange.emit(range));
      onCleanup(() => sub.unsubscribe());
    });
  }
  protected keydown(event: KeyboardEvent): void {
    const items = this.items();
    if (!items.length) return;
    let index = this.activeIndex() ?? items.findIndex(file => file?.id === this.active());
    if (event.key === 'Enter' || event.key === ' ') {
      const file = items[index];
      if (file) { event.preventDefault(); event.stopPropagation(); this.activated.emit(file.id); }
      return;
    }
    if (event.key === 'ArrowDown') index = Math.min(items.length - 1, index + 1);
    else if (event.key === 'ArrowUp') index = Math.max(0, index - 1);
    else if (event.key === 'Home') index = 0;
    else if (event.key === 'End') index = items.length - 1;
    else return;
    event.preventDefault();
    event.stopPropagation();
    const file = items[index];
    if (file) this.selected.emit(file.id);
    else this.indexSelected.emit(index);
  }

  protected select(fileId: string): void {
    // Keep focus on the listbox when virtual rows are replaced during navigation.
    this.viewport()?.elementRef.nativeElement.focus({ preventScroll: true });
    this.selected.emit(fileId);
    this.activated.emit(fileId);
  }
}
