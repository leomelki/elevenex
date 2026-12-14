import { DOCUMENT } from '@angular/common';
import {
  ChangeDetectionStrategy, Component, ElementRef, Injector, OnChanges, Pipe, PipeTransform, SimpleChanges,
  afterNextRender, computed, effect, inject, input, output, signal, viewChild,
} from '@angular/core';
import { ButtonComponent, IconComponent, KbdComponent, ModalLayerComponent } from '../../ui';
import { panelCommands, panelTaskSearchText, searchPanelCommands } from './panel-command-search';
import type { PanelCommandAction, PanelPlace, PanelTarget, PanelTaskSearch, PanelTool, PanelToolItem } from './panel-navigation.models';

/** At most two short labels per visible row; interpolation keeps task-provided text inert. */
@Pipe({ name: 'commandMatch' })
class CommandMatchPipe implements PipeTransform {
  transform(label: string, query: string): readonly { text: string; match: boolean }[] {
    const words = query.trim().split(/\s+/u).filter(Boolean).sort((a, b) => b.length - a.length);
    if (!words.length) return [{ text: label, match: false }];
    const escaped = words.map(word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    return label.split(new RegExp(`(${escaped.join('|')})`, 'iu'))
      .map((text, i) => ({ text, match: i % 2 === 1 }));
  }
}

const PAGE_SIZE = 24;
const SEARCH_DELAY_MS = 180;
const WORKSPACE_MATCH_LIMIT = 24;
interface WorkspaceSearchPage {
  readonly provider: PanelTaskSearch;
  readonly text: string;
  readonly status: 'loading' | 'ready' | 'error';
  readonly tasks: readonly PanelTarget[];
}

@Component({
  selector: 'ex-panel-command-palette',
  imports: [ButtonComponent, CommandMatchPipe, IconComponent, KbdComponent, ModalLayerComponent],
  templateUrl: './panel-command-palette.component.html',
  styleUrl: './panel-command-palette.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PanelCommandPaletteComponent implements OnChanges {
  readonly open = input(false);
  readonly tools = input.required<readonly PanelToolItem[]>();
  readonly targets = input.required<readonly PanelTarget[]>();
  readonly taskId = input.required<number | null>();
  readonly recent = input<readonly PanelPlace[]>([]);
  readonly recentOnly = input(false);
  readonly tool = input<PanelTool>();
  readonly actions = input<readonly PanelCommandAction[]>([]);
  readonly searchTasks = input<PanelTaskSearch | null>(null);
  readonly placeRequested = output<PanelPlace>();
  readonly actionRequested = output<string>();
  readonly closeRequested = output<void>();
  /** The modal has restored focus. It is now safe for a destination to claim it. */
  readonly closed = output<void>();
  protected readonly id = `panel-command-${crypto.randomUUID()}`;
  protected readonly retained = signal(false);
  protected readonly query = signal('');
  private readonly chosenKey = signal<string | null>(null);
  private readonly searchText = computed(() => panelTaskSearchText(this.query()));
  private readonly remote = signal<WorkspaceSearchPage | null>(null);
  private readonly retry = signal(0);
  protected readonly page = computed(() => {
    const remote = this.remote();
    return remote?.text === this.searchText() && remote?.provider === this.searchTasks() ? remote : null;
  });
  private readonly index = computed(() => {
    const local = this.targets(), page = this.page();
    const known = new Set(local.map(task => task.id));
    const additional = (page?.tasks ?? []).filter(task => task.id !== null && !known.has(task.id));
    return panelCommands([...local, ...additional], this.tools(), this.taskId(), this.recent(), this.actions());
  });
  protected readonly matches = computed(() => this.recentOnly() && !this.query().trim()
    ? this.index().filter(row => row.group === 'Recent places') : searchPanelCommands(this.index(), this.query()));
  protected readonly activeIndex = computed(() => {
    const key = this.chosenKey();
    return key ? Math.max(0, this.matches().findIndex(item => item.id === key)) : 0;
  });
  protected readonly pageStart = computed(() => Math.floor(this.activeIndex() / PAGE_SIZE) * PAGE_SIZE);
  protected readonly rows = computed(() => this.matches().slice(this.pageStart(), this.pageStart() + PAGE_SIZE));
  protected readonly chunkSize = PAGE_SIZE;
  private readonly document = inject(DOCUMENT);
  private readonly injector = inject(Injector);
  private readonly field = viewChild<ElementRef<HTMLInputElement>>('field');

  constructor() {
    effect(onCleanup => {
      const provider = this.searchTasks(), text = this.searchText();
      this.retry();
      if (!this.open() || !provider || !text) return;
      const controller = new AbortController();
      const current = () => !controller.signal.aborted && this.open() && this.searchTasks() === provider && this.searchText() === text;
      this.remote.set({ text, provider, status: 'loading', tasks: [] });
      const timer = setTimeout(async () => {
        if (!current()) return;
        try {
          const tasks = await provider(text, controller.signal);
          if (current()) this.remote.set({ text, provider, status: 'ready', tasks: tasks.slice(0, WORKSPACE_MATCH_LIMIT) });
        } catch {
          if (current()) this.remote.set({ text, provider, status: 'error', tasks: [] });
        }
      }, SEARCH_DELAY_MS);
      onCleanup(() => { clearTimeout(timer); controller.abort(); });
    });
  }

  ngOnChanges(changes: SimpleChanges): void {
    if ((changes['open'] || changes['recentOnly']) && this.open()) {
      this.query.set('');
      const previous = this.recentOnly() && this.tool() ? this.matches().find(row =>
        typeof row.destination !== 'string' && (row.destination.taskId !== this.taskId() || row.destination.tool !== this.tool())) : null;
      this.chosenKey.set(previous?.id ?? null);
      this.retained.set(true);
    }
  }

  protected changeQuery(value: string): void {
    this.query.set(value);
    this.chosenKey.set(null);
    this.scrollToActive();
  }

  protected retrySearch(): void {
    this.retry.update(value => value + 1);
    this.field()?.nativeElement.focus();
  }

  protected layerClosed(): void {
    this.retained.set(false);
    this.remote.set(null);
    this.closed.emit();
  }

  protected move(index: number, refocus = false): void {
    const command = this.matches()[index];
    if (!command) return;
    this.chosenKey.set(command.id);
    if (refocus) this.field()?.nativeElement.focus({ preventScroll: true });
    this.scrollToActive();
  }

  protected highlight(id: string): void {
    this.chosenKey.set(id);
  }

  protected pick(destination: PanelPlace | string): void {
    if (!this.open()) return;
    if (typeof destination === 'string') this.actionRequested.emit(destination);
    else this.placeRequested.emit(destination);
  }

  protected inputKey(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.isComposing || event.altKey) return;
    if (event.ctrlKey || event.metaKey) {
      if (event.key === 'Tab' && this.recentOnly() && this.matches().length) {
        const count = this.matches().length;
        this.move((this.activeIndex() + count + (event.shiftKey ? -1 : 1)) % count);
      } else if (event.key.toLowerCase() === 'k' && !event.shiftKey) {
        this.closeRequested.emit();
      } else return;
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (event.shiftKey) return;
    const count = this.matches().length;
    if (!count) return;
    const index = this.activeIndex();
    if (event.key === 'Enter') this.pick(this.matches()[index]!.destination);
    else if (event.key === 'ArrowDown') this.move((index + 1) % count);
    else if (event.key === 'ArrowUp') this.move((index + count - 1) % count);
    else if (event.key === 'PageDown') this.move(Math.min(index + PAGE_SIZE, count - 1));
    else if (event.key === 'PageUp') this.move(Math.max(index - PAGE_SIZE, 0));
    else return;
    event.preventDefault();
    event.stopPropagation();
  }

  private scrollToActive(): void {
    afterNextRender({ write: () => {
      if (this.open()) this.document.getElementById(`${this.id}-${this.activeIndex()}`)?.scrollIntoView?.({ block: 'nearest' });
    } }, { injector: this.injector });
  }
}
