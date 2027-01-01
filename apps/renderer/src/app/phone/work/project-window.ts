import { computed, effect, inject, signal, type WritableSignal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import type { WorkspaceProjectPage } from '@elevenex/shared';
import { projectFace } from '../../projects';
import { PhoneWorkspace } from '../phone-workspace';
import type { WorkPage } from './work-places';

/** Use the live rail when possible. Moving to another page in Projects or in
 * the start form must never move the shared task window underneath Threads. */
export class ProjectWindow {
  private readonly hub = inject(PhoneWorkspace);
  private readonly store = this.hub.store;
  private readonly revision = signal(0);
  private readonly fetched = signal<WorkspaceProjectPage | null>(null);
  private readonly reading = signal(false);
  readonly error = signal('');
  private readonly cursor = computed(() => {
    const page = this.page();
    return page?.scopeId === this.hub.scope() ? page.cursor : undefined;
  });
  private readonly separate = computed(() => !!this.cursor() || this.store.projectPage());
  readonly loading = computed(() => this.separate() ? this.reading() : this.store.loading());
  readonly earlier = computed(() => !!this.cursor());
  readonly next = computed(() => this.separate() ? this.fetched()?.nextCursor : this.store.projectsCursor());
  readonly rows = computed(() => {
    if (!this.separate()) return this.store.projects();
    return this.fetched()?.items.map(item => ({
      ...projectFace({ name: item.name, ...item.appearance }), id: String(item.id),
      ...this.store.activity().projects[item.id] ?? { running: 0, attention: 0 },
    })) ?? [];
  });

  constructor(private readonly page: WritableSignal<WorkPage | null>, active: () => boolean) {
    this.store.leadChanges.pipe(takeUntilDestroyed()).subscribe(change => {
      if (change.projects || change.reset) this.retry();
    });
    effect(onCleanup => {
      const scope = this.hub.scope(), cursor = this.cursor();
      this.revision();
      this.error.set('');
      this.reading.set(false);
      if (!active() || !scope || !this.separate()) return;
      this.reading.set(true);
      let current = true;
      onCleanup(() => current = false);
      void this.hub.api.workspaceProjects(scope, { cursor, limit: 50 }).then(reply => {
        if (!current || this.hub.scope() !== scope || cursor !== this.cursor()) return;
        this.reading.set(false);
        if (reply.ok) this.fetched.set(reply.value);
        else this.error.set(reply.error.message);
      });
    });
  }

  show(cursor?: string | null): void {
    const scopeId = this.hub.scope();
    if (!scopeId) return;
    this.fetched.set(null);
    this.page.set(cursor ? { scopeId, cursor } : null);
  }

  retry(): void { this.revision.update(n => n + 1); }
}
