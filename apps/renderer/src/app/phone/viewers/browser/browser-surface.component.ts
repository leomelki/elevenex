import {
  ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, signal, untracked, viewChild,
} from '@angular/core';
import { ThemeService } from '../../../shell/theme.service';
import { BrowserInputLane } from '../../../task-browser/browser-input-lane';
import { IconComponent } from '../../../ui';
import type { DisplayedScene, ScreenInput, ScreenSize } from '../screen/screen-input';
import { ViewerScreenComponent } from '../screen/viewer-screen.component';
import { ViewerMemory } from '../viewer-memory';
import { BrowserDisplay } from './browser-display';
import type { Layout } from './browser-link';
import { BrowserSession } from './browser-session';

@Component({
  selector: 'ex-phone-browser-surface',
  imports: [ViewerScreenComponent, IconComponent],
  templateUrl: './browser-surface.component.html',
  styles: ':host { display: flex; flex: 1 0 auto; flex-direction: column; min-width: 0; gap: var(--space-1); }',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class BrowserSurfaceComponent {
  protected readonly browser = inject(BrowserSession);
  private readonly theme = inject(ThemeService);
  private readonly screen = viewChild.required(ViewerScreenComponent);
  private readonly link = this.browser.link()!;
  private readonly tabId = this.browser.selected()!;
  protected readonly place = inject(ViewerMemory).visit(this.browser.session.hub,
    'browser/' + this.browser.session.target.taskId + '/' + this.tabId);
  protected readonly size = signal<ScreenSize | null>(null);
  protected readonly failure = signal('');
  protected readonly inputError = signal('');
  protected readonly staged = signal<ScreenInput['draft']>(undefined);
  private readonly attempt = signal(0);
  private readonly laidOut = signal<Layout | null>(null);
  private readonly box = computed<Layout | null>(() => {
    const size = this.size();
    if (!size) return null;
    return {
      width: Math.min(2560, Math.max(100, size.width)), height: Math.min(1600, Math.max(100, size.height)),
      colorScheme: this.theme.theme(), pixelRatio: Math.max(1, Math.min(2, window.devicePixelRatio || 1)),
      visible: true, interactive: true,
    };
  });
  private readonly eligible = computed(() => {
    const tab = this.browser.tab(), state = this.browser.state();
    return this.browser.link() === this.link && this.browser.session.visible() && tab?.id === this.tabId &&
      state?.active === tab.id && tab.driver === 'you' && !state.picking && !!tab.url && !tab.error;
  });
  private readonly identity = computed(() => {
    const tab = this.browser.tab(), layout = this.laidOut();
    if (!this.eligible() || !tab?.ready || tab.loading || !layout || layout !== this.box()) return null;
    return [tab.id, tab.generation, tab.displayEpoch, layout.width, layout.height].join('/');
  });
  private readonly frame = signal<DisplayedScene | null>(null);
  protected readonly scene = computed(() => this.frame()?.key === this.identity() ? this.frame() : null);
  protected readonly enabled = computed(() => !!this.scene() && !this.browser.busy() && !this.failure() && !this.inputError());
  private readonly lane = new BrowserInputLane(async (generation, input) => {
    const tab = this.browser.tab();
    if (!this.enabled() || generation !== tab?.generation || !this.browser.matches(tab)) throw new Error('Page changed.');
    // The shared lane may put a draft and key events in the same request. Match the precise event.
    const draft = this.staged();
    const typed = draft && (draft === input || input.kind === 'batch' && input.events.includes(draft));
    const receipt = await this.link.input(tab.id, generation, input);
    if (typed && draft === this.staged()) {
      this.staged.set(undefined);
      if (receipt === generation && this.browser.matches(tab)) this.screen().accepted(draft.text);
    }
    return receipt;
  }, () => {
    this.staged.set(undefined);
    this.inputError.set('Input interrupted. Check the page before continuing.');
    void this.browser.refresh();
  }, () => 4, generation => this.link.input(this.tabId, generation, { kind: 'release' }));

  constructor() {
    effect(cleanup => {
      const box = this.box(), eligible = this.eligible();
      this.attempt();
      this.laidOut.set(null);
      if (!box || !eligible) return;
      this.failure.set('');
      // Coalesce keyboard animation and rotation. A width change can interrupt automation on the host.
      let cancelled = false;
      const timer = setTimeout(() => {
        if (!this.eligible() || !this.browser.session.current()) return;
        void this.link.layout(box).then(reply => {
          if (!cancelled && this.box() === box && this.eligible() && reply.active === this.tabId) this.laidOut.set(box);
        }, () => { if (!cancelled) this.failure.set('The browser couldn’t fit the page to this screen.'); });
      }, 80);
      cleanup(() => { cancelled = true; clearTimeout(timer); });
    });
    effect(cleanup => {
      if (!this.laidOut() || this.identity() || !this.eligible()) return;
      const timer = setTimeout(() => {
        if (this.browser.session.current() && !this.identity()) this.failure.set('The page is taking longer than expected.');
      }, 15_000);
      cleanup(() => clearTimeout(timer));
    });
    effect(cleanup => {
      const identity = this.identity();
      this.attempt();
      untracked(() => {
        this.frame.set(null);
        this.staged.set(undefined);
        this.lane.reset();
        this.inputError.set('');
        if (!identity) return;
        this.failure.set('');
        const tab = this.browser.tab()!, box = this.laidOut()!;
        const scene = { key: identity, width: box.width, height: box.height };
        const display = new BrowserDisplay(this.link, {
          ...box, tabId: this.tabId, displayEpoch: tab.displayEpoch,
          current: () => this.browser.session.current() && this.identity() === identity,
          paint: picture => {
            this.screen().paint(picture);
            if (!this.frame()) {
              this.frame.set(scene);
              this.lane.authority(tab.generation, tab.driver, true);
            }
          },
          failed: () => {
            this.failure.set('The page picture couldn’t be read.');
            this.frame.set(null);
            this.screen().clear();
          },
        });
        this.browser.present(display);
        display.start(this.browser.state()?.video === true && !this.attempt());
        cleanup(() => this.browser.present(undefined));
      });
    });
    inject(DestroyRef).onDestroy(() => {
      this.staged.set(undefined);
      this.lane.destroy();
      const box = this.laidOut(), state = this.browser.state();
      if (box && this.browser.link() === this.link && this.browser.session.current() && state?.active === this.tabId &&
          state.tabs.some(tab => tab.id === this.tabId && tab.driver === 'you')) {
        void this.link.layout({ ...box, visible: false, interactive: false }).catch(() => undefined);
      }
    });
  }

  protected retry(): void { this.attempt.update(value => value + 1); }

  protected resume(): void {
    this.lane.resume();
    this.inputError.set('');
  }

  protected send({ scene, events, draft }: ScreenInput): void {
    if (scene !== this.scene() || !this.enabled() || !this.browser.session.current()) return;
    if (draft) {
      if (this.staged()) return;
      this.staged.set(draft);
    }
    for (const event of events) {
      if (event.kind === 'release') {
        this.staged.set(undefined);
        this.lane.cancel();
        const generation = this.browser.tab()!.generation;
        void this.link.input(this.tabId, generation, event).catch(() => undefined);
      } else this.lane.send(event);
    }
  }
}
