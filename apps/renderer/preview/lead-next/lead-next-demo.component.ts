import { ChangeDetectionStrategy, Component, DOCUMENT, DestroyRef, afterRenderEffect, computed, effect, inject, signal, untracked, viewChild } from '@angular/core';
import { ARTEFACT_CLIENT } from '../../src/app/artefacts';
import { BACKEND_API, BackendClientService, ELEVENEX_BRIDGE } from '../../src/app/backend/backend-client.service';
import { IslandNameComponent, TitleBarComponent, TitleIslandComponent, type Machine } from '../../src/app/machines';
import { MachineWorkspaceComponent } from '../../src/app/machines/application/machine-workspace.component';
import { ButtonComponent, IconComponent, SegmentedComponent } from '../../src/app/ui';
import { COLOR, LeadNextFixture, SAVES, type Scene } from './lead-next-fixture';
import { CLOSED } from './lead-next.store';
import { NextWorkspaceComponent } from './next-workspace.component';

const SCENES = [{ id: 'desk', label: 'Desk' }, { id: 'planning', label: 'Planning' }, { id: 'building', label: 'Building' }, { id: 'failed', label: 'A check failed' }, { id: 'ready', label: 'Ready' }, { id: 'done', label: 'Accepted' }, { id: 'question', label: 'Question' }];

/** Both versions of the same workspace on the same data, and a way to every state. */
@Component({
  selector: 'ex-lead-next-demo', changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ButtonComponent, IconComponent, IslandNameComponent, MachineWorkspaceComponent, NextWorkspaceComponent, SegmentedComponent, TitleBarComponent, TitleIslandComponent],
  providers: [LeadNextFixture, BackendClientService, { provide: BACKEND_API, useExisting: ELEVENEX_BRIDGE }, { provide: ELEVENEX_BRIDGE, useExisting: LeadNextFixture }, { provide: ARTEFACT_CLIENT, useExisting: LeadNextFixture }],
  template: `<div class="controls">
      <ex-segmented label="Version" size="sm" [options]="versions" [value]="version()" (changed)="version.set($event)" />
      <span class="rule"></span>
      <button exButton size="sm" [variant]="fixture.playing() ? 'secondary' : 'primary'" (click)="play()"><ex-icon [name]="fixture.playing() ? 'stop' : 'play'" [size]="12" />{{ fixture.playing() ? 'Stop' : 'Play the whole goal' }}</button>
      <ex-segmented label="Moment" size="sm" [options]="scenes" [value]="fixture.playing() ? '' : place()" (changed)="show($event)" />
      <span class="gap"></span>
      <button exButton size="sm" variant="ghost" (click)="dark.set(!dark())">{{ dark() ? 'Light' : 'Dark' }}</button>
    </div>
    <div class="window" data-modal-window><div class="window-content" data-modal-background>
      <ex-title-bar><ex-title-island label="Machine details"><ex-island-name [machine]="machine" /></ex-title-island></ex-title-bar>
      @if (version() === 'next') { <ex-next-workspace [machine]="machine" [active]="true" /> } @else { <ex-machine-workspace [machine]="machine" [active]="true" /> }
    </div></div>`,
  host: { '[class.scaled]': 'scale() < 1', '[style.zoom]': 'scale() < 1 ? scale() : null', '[style.width.px]': 'scale() < 1 ? view().width / scale() : null', '[style.height.px]': 'scale() < 1 ? view().height / scale() : null' },
  styles: `
    :host { display: flex; flex-direction: column; height: 100%; min-height: 0; }
    .controls { display: flex; flex: none; flex-wrap: wrap; align-items: center; gap: var(--space-2); padding: var(--space-2) var(--space-3); border-bottom: 1px solid var(--line); background: var(--surface-sunken); }
    .rule { width: 1px; height: 18px; background: var(--line); }
    .gap { flex: 1; }
    .window, .window-content { display: flex; flex: 1; flex-direction: column; min-height: 0; }
    ex-next-workspace, ex-machine-workspace { flex: 1; min-height: 0; }
    /* The shell sizes its sidebar by the window, which is not what is scaled here. */
    :host(.scaled) ::ng-deep ex-app-shell .sidebar { flex-basis: var(--sidebar-width); }
  `,
})
export class LeadNextDemoComponent {
  protected readonly fixture = inject(LeadNextFixture);
  private readonly document = inject(DOCUMENT);
  protected readonly machine: Machine = { id: 'local', name: 'This PC', kind: 'local', conn: 'live', color: 'pine' };
  protected readonly versions = [{ id: 'next', label: 'New' }, { id: 'today', label: 'Today' }];
  protected readonly scenes = SCENES;
  readonly version = signal('next');
  readonly dark = signal(!/light/.test(location.search) && (/dark/.test(location.search) || matchMedia('(prefers-color-scheme: dark)').matches));
  /** In a narrow document the whole window gets smaller, so that it still shows a desktop. */
  protected readonly view = signal({ width: innerWidth, height: innerHeight });
  protected readonly scale = computed(() => this.fit ? Math.min(1, this.view().width / 1200) : 1);
  private readonly fit = /fit/.test(location.search) || !!(globalThis as { leadNextFit?: boolean }).leadNextFit;
  private readonly next = viewChild(NextWorkspaceComponent);
  private readonly today = viewChild(MachineWorkspaceComponent);
  private readonly shown = computed(() => this.version() === 'next' ? this.next() : this.today());
  /** A moment that was asked for and is not on screen yet. */
  private readonly wish = signal<Scene | null>('ready');
  protected readonly place = computed(() => this.fixture.scene());

  constructor() {
    const resized = () => this.view.set({ width: innerWidth, height: innerHeight });
    addEventListener('resize', resized);
    inject(DestroyRef).onDestroy(() => removeEventListener('resize', resized));
    effect(() => { this.document.documentElement.dataset['theme'] = this.dark() ? 'dark' : 'light'; });
    effect(() => { this.version(); untracked(() => this.wish.set(this.fixture.scene())); });
    afterRenderEffect(() => {
      const wish = this.wish(), leads = this.shown()?.leads;
      if (!wish || !leads?.known() || leads.workspace.loading() || !leads.workspace.projects().length || !leads.cards().length) return;
      untracked(() => {
        this.wish.set(null);
        if (wish === 'desk') { leads.showDesk(null); return; }
        const task = wish === 'question' ? SAVES : COLOR;
        // Both versions share what the window remembers. Today's page has its Progress beside it, not in the panel.
        void leads.open({ task, session: task * 10 }).then(() => { if (this.version() === 'today') leads.workspace.setPanelOpen(false); });
      });
    });
    effect(() => {
      const closed = this.fixture.closed();
      if (!closed) return;
      untracked(() => { const leads = this.shown()?.leads; leads?.showDesk(null); leads?.answered.set({ task: closed.task, session: closed.task * 10, question: CLOSED, title: closed.title, chosen: 'Closed', undo: true }); this.fixture.closed.set(null); });
    });
  }
  show(scene: string): void { this.fixture.go(scene as Scene); this.wish.set(scene as Scene); }
  play(): void { if (this.fixture.playing()) { this.fixture.stop(); return; } this.fixture.play(); this.wish.set('planning'); }
}
