import { DestroyRef, Injectable, computed, effect, inject, linkedSignal, signal, untracked } from '@angular/core';
import type { WorkOverviewPage, WorkOverviewQuery, WorkSection } from '@elevenex/shared';
import { ELEVENEX_BRIDGE } from '../../backend/backend-client.service';
import { DecisionsStore } from '../../leads/application/decisions.store';
import { LeadsStore } from '../../leads/application/leads.store';
import { WindowVisibilityService } from '../../shell/window-visibility.service';
import { WorkspaceStore } from '../workspace.store';
import { loadedWork } from './loaded-work';

interface Range {
  readonly project: { readonly id: number; readonly name: string } | null;
  readonly section?: WorkSection;
  readonly cursors: readonly string[];
}
interface OverviewContext {
  readonly epoch: number;
  readonly scopeId: string | null;
  readonly includeLeads: boolean;
}
interface ReadingPosition {
  readonly scrollTop: number;
  readonly key?: string;
  readonly index?: number;
}
interface OverviewRequest {
  readonly scopeId: string;
  readonly input: WorkOverviewQuery;
}

const initialRange: Range = { project: null, cursors: [] };
const summaryLimit = 6;
const sectionLimit = 24;

/** One window per machine. The shell can unmount the view without losing the user's place. */
@Injectable()
export class WorkspaceOverviewStore {
  private readonly workspace = inject(WorkspaceStore);
  private readonly leads = inject(LeadsStore);
  private readonly decisions = inject(DecisionsStore);
  private readonly visibility = inject(WindowVisibilityService);
  private readonly bridge = inject(ELEVENEX_BRIDGE);
  readonly offline = this.workspace.offline;
  readonly available = this.workspace.workAvailable;
  readonly reviewAvailable = this.workspace.taskReviewAvailable;
  readonly projects = this.workspace.projects;
  readonly scope = this.workspace.scopeId;
  private readonly context = computed<OverviewContext>(() => ({
    epoch: this.workspace.navigationEpoch(), scopeId: this.scope(), includeLeads: this.leads.enabled(),
  }));
  readonly range = linkedSignal<OverviewContext, Range>({
    source: this.context,
    computation: (next, previous) => {
      if (!previous || previous.source.epoch !== next.epoch) return initialRange;
      // The machine may reconnect under a new lease. Keep the chosen filters, never its old cursor.
      return { ...previous.value, cursors: [] };
    },
  });
  readonly search = linkedSignal({ source: this.workspace.navigationEpoch, computation: () => '' });
  readonly position = linkedSignal({ source: this.context, computation: (): ReadingPosition => ({ scrollTop: 0 }) });
  readonly now = signal(Date.now());
  readonly loading = signal(false);
  private readonly term = computed(() => this.search().trim());
  private readonly request = computed(() => {
    const { project, section, cursors } = this.range();
    const cursor = cursors.at(-1), query = this.term();
    const input: WorkOverviewQuery = {
      includeLeads: this.context().includeLeads,
      ...(project ? { projectId: project.id } : {}),
      ...(section ? { section, limit: sectionLimit } : { limit: summaryLimit }),
      ...(cursor ? { cursor } : {}),
      ...(query ? { query } : {}),
    };
    return { scopeId: this.scope(), input };
  });
  private readonly visible = computed(() => this.workspace.overviewOpen() && !this.visibility.hidden());
  // A remount or regained visibility creates a new read lifetime, even under the same lease.
  private readonly active = computed<OverviewRequest | null>(() => {
    if (!this.visible() || this.offline() || !this.available()) return null;
    const { scopeId, input } = this.request();
    return scopeId ? { scopeId, input } : null;
  });
  private readonly result = linkedSignal({ source: this.request, computation: (): WorkOverviewPage | null => null });
  readonly pending = linkedSignal({ source: this.request, computation: (): WorkOverviewPage | null => null });
  readonly error = linkedSignal({ source: this.request, computation: (): string | null => null });
  readonly page = computed(() => {
    if (this.available() || this.offline()) return this.result();
    const { scopeId, input } = this.request();
    if (!scopeId) return null;
    return loadedWork(this.workspace, input.includeLeads ? this.leads.summaries() : [],
      input.includeLeads ? this.decisions.open() : [], input);
  });

  private pointing = false;
  private running: OverviewRequest | null = null;
  private refreshQueued = false;
  private delay?: ReturnType<typeof setTimeout>;

  constructor() {
    effect(onCleanup => {
      if (!this.visible()) return;
      this.now.set(Date.now());
      const timer = setInterval(() => this.now.set(Date.now()), 30_000);
      onCleanup(() => clearInterval(timer));
    });
    let previous: OverviewRequest | null = null;
    effect(() => {
      const current = this.active();
      if (current) { this.workspace.workspaceRevision(); this.workspace.leadsRevision(); }
      untracked(() => {
        if (previous !== current) {
          this.stop();
          const typing = current?.input.query && current.input.query !== previous?.input.query;
          previous = current;
          if (typing) {
            this.loading.set(true);
            this.delay = setTimeout(() => { this.delay = undefined; this.refresh(); }, 180);
          }
        }
        if (current && !this.delay) this.refresh();
      });
    });
    inject(DestroyRef).onDestroy(() => this.stop());
  }

  private stop(): void {
    clearTimeout(this.delay);
    this.delay = undefined;
    this.running = null;
    this.refreshQueued = false;
    this.loading.set(false);
  }

  filter(text: string): void {
    this.search.set(text);
    if (this.range().cursors.length) this.range.update(range => ({ ...range, cursors: [] }));
    this.position.set({ scrollTop: 0 });
  }

  selectProject(id: string, name: string): void {
    this.changeRange({ ...initialRange, project: id === 'all' ? null : { id: Number(id), name } });
  }

  showSection(section?: WorkSection): void {
    this.changeRange({ project: this.range().project, section, cursors: [] });
  }

  pageBy(direction: -1 | 1): void {
    const { section, cursors } = this.range();
    const next = this.page()?.sections.find(group => group.section === section)?.nextCursor;
    if (!section) return;
    if (direction > 0 && next) this.changeRange({ ...this.range(), cursors: [...cursors.slice(-39), next] });
    if (direction < 0 && cursors.length) this.changeRange({ ...this.range(), cursors: cursors.slice(0, -1) });
  }

  private changeRange(range: Range): void {
    this.position.set({ scrollTop: 0 });
    this.range.set(range);
  }

  /** Don't move a different action under a resting pointer. Only keep the newest deferred update. */
  pointAtRows(pointing: boolean): void {
    this.pointing = pointing;
    if (!pointing) this.showUpdates();
  }

  showUpdates(): void {
    const updated = this.pending();
    if (updated) { this.result.set(updated); this.pending.set(null); }
  }

  refresh(): void {
    const current = this.active();
    if (!current || this.delay) return;
    if (this.running === current) { this.refreshQueued = true; return; }
    this.running = current;
    this.loading.set(true);
    void this.read(current);
  }

  private async read(request: OverviewRequest): Promise<void> {
    const current = () => this.running === request && this.active() === request;
    try {
      const response = await this.bridge.workspaceWorkOverview?.(request.scopeId, request.input);
      if (!current()) return;
      if (!response?.ok) { this.error.set(response?.error.message ?? 'Overview is unavailable.'); return; }
      this.error.set(null);
      const page = response.value, previous = this.result();
      if (this.pointing && previous && !sameTargets(previous, page)) this.pending.set(page);
      else { this.pending.set(null); this.result.set(page); }
    } catch {
      if (current()) this.error.set('Could not load work from this machine.');
    } finally {
      if (current()) {
        this.running = null;
        this.loading.set(false);
        if (this.refreshQueued) { this.refreshQueued = false; this.refresh(); }
      }
    }
  }
}

function sameTargets(a: WorkOverviewPage, b: WorkOverviewPage): boolean {
  return a.sections.length === b.sections.length && a.sections.every((section, index) => {
    const next = b.sections[index];
    return next && next.section === section.section && next.items.length === section.items.length &&
      section.items.every((item, i) => item.key === next.items[i]?.key &&
        JSON.stringify(item.destination) === JSON.stringify(next.items[i]?.destination));
  });
}
