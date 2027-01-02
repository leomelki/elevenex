import { ChangeDetectionStrategy, Component, Injectable, inject, signal } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { ARTEFACT_CLIENT } from '../../src/app/artefacts';
import { BackendClientService, BACKEND_API, ELEVENEX_BRIDGE } from '../../src/app/backend/backend-client.service';
import { MachineAppComponent } from '../../src/app/machines/application/machine-app.component';
import { ButtonComponent } from '../../src/app/ui';
import { ConnectedWorkspaceFixture } from '../connected-workspace-fixture';
import { previewRepositories } from './start-engine-fixture';

export const START_STATES = ['connecting', 'many', 'none', 'sending', 'cloning', 'failed', 'offline', 'older'] as const;
export type StartState = (typeof START_STATES)[number];
const labels: Readonly<Record<StartState, string>> = { connecting: 'Connecting', many: 'Many repositories', none: 'None', sending: 'Sending', cloning: 'Cloning', failed: 'Failed', offline: 'Offline', older: 'Older engine' };

function forget(): void {
  for (const storage of [localStorage, sessionStorage]) for (const key of Object.keys(storage)) if (key.startsWith('elevenex.start.')) storage.removeItem(key);
}

/** The app on its first run, on a machine whose engine this page controls. */
@Injectable()
export class StartFixture extends ConnectedWorkspaceFixture {
  private cloning: (() => void)[] = [];
  private holdsClones = false;

  scene(state: StartState): void {
    this.reset();
    this.empty();
    if (state === 'connecting') this.setLocal({ phase: 'starting', version: null });
    if (state === 'many') this.starts.repositories = previewRepositories(200);
    if (state === 'none') { this.starts.searching = true; this.starts.repositories = []; this.starts.presets = []; this.starts.defaultPreset = null; }
    if (state === 'sending') this.starts.reply = 'held';
    if (state === 'cloning') this.holdsClones = true;
    if (state === 'failed') this.starts.reply = 'refused';
    if (state === 'older') { this.starts.reply = 'older'; this.projectRows = [{ id: 1, name: 'Payments', agentInstructions: '' }]; }
  }
  /** The connection drops after the workspace was open. */
  lose(): void { this.setLocal({ phase: 'stopped', version: null }); }
  cloned(): void { this.holdsClones = false; for (const done of this.cloning.splice(0)) done(); }
  protected override async beforeProject(): Promise<void> { if (this.holdsClones) await new Promise<void>(resolve => this.cloning.push(resolve)); }
}

@Component({
  selector: 'ex-start-window',
  imports: [MachineAppComponent],
  providers: [StartFixture, BackendClientService, { provide: BACKEND_API, useExisting: ELEVENEX_BRIDGE }, { provide: ELEVENEX_BRIDGE, useExisting: StartFixture }, { provide: ARTEFACT_CLIENT, useExisting: StartFixture }],
  template: `<ex-machine-app />`,
  styles: `:host { display: block; height: 100%; } ex-machine-app { height: 100%; }`,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class StartWindowComponent {
  readonly fixture = inject(StartFixture);
  constructor() {
    // When this window began, and when its field could first be written in. Read by the capture.
    const times = window as unknown as { startMounted?: number; startFocused?: number };
    times.startMounted = performance.now();
    document.addEventListener('focusin', event => { if (event.target instanceof HTMLTextAreaElement) times.startFocused ??= performance.now(); });
    const state = new URLSearchParams(location.search).get('state');
    this.fixture.previewUpdate({ phase: 'current', nextBuild: null });
    this.fixture.scene(START_STATES.find(item => item === state) ?? 'many');
  }
}

@Component({
  selector: 'ex-start-demo',
  imports: [StartWindowComponent, ButtonComponent],
  template: `@if (!standalone) { <nav aria-label="States of the start chat">
      @for (state of states; track state) { <button exButton size="sm" [variant]="shown() === state ? 'secondary' : 'ghost'" [attr.aria-pressed]="shown() === state" (click)="show(state)">{{ labels[state] }}</button> }
    </nav> }
    @for (key of [shown() + ':' + times()]; track key) { <ex-start-window /> }`,
  styles: `:host { display: flex; flex-direction: column; height: 100%; min-height: 0; } nav { display: flex; flex: none; flex-wrap: wrap; gap: var(--space-1); padding: var(--space-2); } ex-start-window { flex: 1; min-height: 0; }`,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class StartDemoComponent {
  protected readonly states = START_STATES;
  protected readonly labels = labels;
  protected readonly standalone = inject(ActivatedRoute).snapshot.queryParamMap.has('standalone');
  protected readonly shown = signal<StartState>(START_STATES.find(item => item === new URLSearchParams(location.search).get('state')) ?? 'many');
  protected readonly times = signal(0);
  constructor() {
    // Every visit is a first one. `keep` shows what a reload brings back.
    if (!new URLSearchParams(location.search).has('keep')) forget();
  }
  protected show(state: StartState): void {
    const url = new URL(location.href);
    url.searchParams.set('state', state);
    history.replaceState(history.state, '', url);
    forget();
    this.shown.set(state); this.times.update(count => count + 1);
  }
}
