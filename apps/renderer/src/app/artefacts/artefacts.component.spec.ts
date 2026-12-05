import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { OverlayContainer } from '@angular/cdk/overlay';
import type { TaskArtefact, TaskArtefactAddress, TaskArtefactView } from '@elevenex/shared';
import { ArtefactsComponent } from './artefacts.component';
import { ArtefactFrameComponent } from './artefact-frame.component';
import { ArtefactChartComponent } from './artefact-chart.component';

const lease = `https://elevenex-artefact-${'0f'.repeat(16)}.invalid/`;

function artefact(id: string, overrides: Partial<TaskArtefact> = {}): TaskArtefact {
  return {
    taskId: 4, id, revision: 1, title: `Title ${id}`, folder: ['Reports'], entry: false, format: 'markdown',
    publishedAt: '2026-11-29T10:00:00.000Z', bytes: 2048, parts: [], sessionId: 9, ...overrides,
  };
}

const markdown = '# Overview\nIntro text.\n\n## Latency\nThe p95 is 412 ms.\n';
const doc = artefact('doc', { parts: [{ id: 'overview', label: 'Overview' }, { id: 'latency', label: 'Latency' }], entry: true });
const chart = artefact('chart', { format: 'chart' });

function render(state: {
  items?: readonly TaskArtefact[];
  selected?: TaskArtefactAddress | null;
  document?: TaskArtefactView | null;
  loading?: boolean;
  error?: string | null;
  canMention?: boolean;
  versions?: readonly TaskArtefact[];
  versionsMore?: boolean;
} = {}): ComponentFixture<ArtefactsComponent> {
  const fixture = TestBed.createComponent(ArtefactsComponent);
  for (const [name, value] of Object.entries({ items: [doc, chart], selected: null, document: null, ...state })) {
    fixture.componentRef.setInput(name, value);
  }
  fixture.detectChanges();
  return fixture;
}

function element(fixture: ComponentFixture<unknown>): HTMLElement {
  return fixture.nativeElement as HTMLElement;
}

function button(fixture: ComponentFixture<unknown>, label: string): HTMLButtonElement {
  const found = element(fixture).querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  if (!found) throw new Error(`No button ${label}`);
  return found;
}

const docView: TaskArtefactView = { artefact: doc, payload: { kind: 'markdown', text: markdown } };

describe('Artefacts panel', () => {
  beforeEach(() => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  });
  afterEach(() => vi.unstubAllGlobals());

  it('explains an empty task without inventing an action', () => {
    const fixture = render({ items: [] });
    expect(element(fixture).textContent).toContain('No artefacts yet');
    expect(element(fixture).querySelector<HTMLButtonElement>('.switcher')!.disabled).toBe(true);
    expect(button(fixture, 'Mention in chat').disabled).toBe(true);
  });

  it('never shows a stale document for another selection', () => {
    const fixture = render({ selected: { taskId: 4, id: 'chart' }, document: docView });
    expect(element(fixture).querySelector('ex-artefact-markdown')).toBeNull();
    expect(element(fixture).querySelector('ex-skeleton')).not.toBeNull();
    fixture.componentRef.setInput('selected', { taskId: 4, id: 'doc', revision: 2 });
    fixture.detectChanges();
    expect(element(fixture).querySelector('ex-artefact-markdown')).toBeNull();
  });

  it('renders Markdown parts as referenceable sections with inert links', () => {
    const fixture = render({ selected: { taskId: 4, id: 'doc' }, document: { ...docView, payload: { kind: 'markdown', text: `${markdown}[a file](src/app.ts)` } } });
    const sections = [...element(fixture).querySelectorAll('section[data-part]')].map(section => section.getAttribute('data-part'));
    expect(sections).toEqual(['overview', 'latency']);
    expect(element(fixture).querySelector('a[href]')).toBeNull();
  });

  it('emits artefact and part choices from the outline', () => {
    const fixture = render({ selected: { taskId: 4, id: 'doc', revision: 1 }, document: docView });
    const chosen = vi.fn();
    fixture.componentInstance.selectedChange.subscribe(chosen);
    const rows = element(fixture).querySelectorAll<HTMLButtonElement>('ex-artefact-outline .row');
    rows[1]!.click();
    expect(chosen).toHaveBeenLastCalledWith({ taskId: 4, id: 'chart' });
    element(fixture).querySelector<HTMLButtonElement>('ex-artefact-outline .part:last-child')!.click();
    expect(chosen).toHaveBeenLastCalledWith({ taskId: 4, id: 'doc', revision: 1, part: 'latency' });
    rows[0]!.click();
    expect(chosen).toHaveBeenLastCalledWith({ taskId: 4, id: 'doc' });
  });

  it('offers the latest revision while an older one is open', () => {
    const latest = { ...doc, revision: 3 };
    const fixture = render({ items: [latest, chart], selected: { taskId: 4, id: 'doc', revision: 1, part: 'latency' }, document: docView });
    const chosen = vi.fn();
    fixture.componentInstance.selectedChange.subscribe(chosen);
    const viewLatest = button(fixture, 'Showing rev 1, latest is rev 3. View latest');
    viewLatest.click();
    expect(chosen).toHaveBeenCalledWith({ taskId: 4, id: 'doc', part: 'latency' });
    fixture.componentRef.setInput('items', [doc, chart]);
    fixture.detectChanges();
    expect(element(fixture).querySelector('.view-latest')).toBeNull();
  });

  it('keeps one roving tab stop in the outline', () => {
    const fixture = render({ selected: { taskId: 4, id: 'chart' } });
    const rows = [...element(fixture).querySelectorAll<HTMLButtonElement>('ex-artefact-outline .row')];
    expect(rows.map(row => row.tabIndex)).toEqual([-1, 0]);
  });

  it('collapses the sidebar without reopening the document or losing the selected part', () => {
    const fixture = render({ selected: { taskId: 4, id: 'doc', part: 'latency' }, document: docView });
    const chosen = vi.fn();
    fixture.componentInstance.selectedChange.subscribe(chosen);
    const toggle = button(fixture, 'Collapse artefact sidebar');
    const outline = element(fixture).querySelector(`[id="${toggle.getAttribute('aria-controls')}"]`)!;
    const viewport = element(fixture).querySelector('.viewport');

    toggle.click();
    fixture.detectChanges();
    expect(button(fixture, 'Expand artefact sidebar')).toBe(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(outline.hasAttribute('inert')).toBe(true);

    toggle.click();
    fixture.detectChanges();
    expect(button(fixture, 'Collapse artefact sidebar')).toBe(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(outline.hasAttribute('inert')).toBe(false);
    expect(outline.querySelector('[aria-current="true"]')?.textContent).toContain('Latency');
    expect(element(fixture).querySelector('.viewport')).toBe(viewport);
    expect(chosen).not.toHaveBeenCalled();
  });

  it('references the selected part, or the selected text and its part', () => {
    const fixture = render({ selected: { taskId: 4, id: 'doc', part: 'overview' }, document: docView, canMention: true });
    const mention = vi.fn();
    const copy = vi.fn();
    fixture.componentInstance.mentionRequested.subscribe(mention);
    fixture.componentInstance.copyRequested.subscribe(copy);
    button(fixture, 'Mention in chat').click();
    expect(mention).toHaveBeenCalledWith({ part: 'overview' });

    const paragraph = element(fixture).querySelector('section[data-part="latency"] p')!;
    const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT);
    let text = walker.nextNode();
    while (text && !text.textContent!.includes('p95')) text = walker.nextNode();
    const start = text!.textContent!.indexOf('p95');
    const range = document.createRange();
    range.setStart(text!, start);
    range.setEnd(text!, start + 3);
    document.getSelection()!.removeAllRanges();
    document.getSelection()!.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
    fixture.detectChanges();
    expect(element(fixture).querySelector('.selection')?.textContent).toContain('Selection');
    button(fixture, 'Copy selection reference').click();
    expect(copy).toHaveBeenCalledWith({ part: 'latency', quote: 'p95' });
    document.getSelection()!.removeAllRanges();
  });

  it('withholds mentions when no session can receive them', () => {
    const fixture = render({ selected: { taskId: 4, id: 'doc' }, document: docView, canMention: false });
    expect(button(fixture, 'Mention in chat').disabled).toBe(true);
    expect(button(fixture, 'Copy reference').disabled).toBe(false);
  });

  it('zooms by step, by keyboard and remembers zoom per artefact', () => {
    const fixture = render({ selected: { taskId: 4, id: 'doc' }, document: docView });
    const label = () => element(fixture).querySelector('.zoom-value')!.textContent!.trim();
    expect(label()).toBe('100%');
    button(fixture, 'Zoom in').click();
    fixture.detectChanges();
    expect(label()).toBe('110%');
    element(fixture).querySelector('.viewport')!.dispatchEvent(new KeyboardEvent('keydown', { key: '=', ctrlKey: true, bubbles: true }));
    fixture.detectChanges();
    expect(label()).toBe('125%');
    expect(element(fixture).querySelector<HTMLElement>('.viewport')!.style.getPropertyValue('--artefact-zoom')).toBe('1.25');

    fixture.componentRef.setInput('selected', { taskId: 4, id: 'chart' });
    fixture.componentRef.setInput('document', { artefact: chart, payload: { kind: 'chart', chart: { type: 'bar', labels: ['a'], series: [{ label: 's', values: [1] }] } } });
    fixture.detectChanges();
    expect(label()).toBe('100%');
    fixture.componentRef.setInput('selected', { taskId: 4, id: 'doc' });
    fixture.componentRef.setInput('document', docView);
    fixture.detectChanges();
    expect(label()).toBe('125%');
    button(fixture, 'Zoom 125%. Reset to fit').click();
    fixture.detectChanges();
    expect(label()).toBe('100%');
  });

  it('steps through artefacts in folder order with Alt+arrows', () => {
    const fixture = render({ selected: { taskId: 4, id: 'doc' }, document: docView });
    const chosen = vi.fn();
    fixture.componentInstance.selectedChange.subscribe(chosen);
    element(fixture).dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true }));
    expect(chosen).toHaveBeenCalledWith({ taskId: 4, id: 'chart' });
  });

  it('offers retry on failure and a way back to the latest window', () => {
    const fixture = render({ selected: { taskId: 4, id: 'doc' }, error: 'The machine is offline.' });
    const retry = vi.fn();
    const latest = vi.fn();
    fixture.componentInstance.retry.subscribe(retry);
    fixture.componentInstance.latestRequested.subscribe(latest);
    expect(element(fixture).querySelector('[role="alert"]')!.textContent).toContain("Couldn't load Title doc");
    element(fixture).querySelector<HTMLButtonElement>('[role="alert"] button')!.click();
    expect(retry).toHaveBeenCalled();
    fixture.componentRef.setInput('olderWindow', true);
    fixture.detectChanges();
    element(fixture).querySelector<HTMLButtonElement>('ex-artefact-outline .latest')!.click();
    expect(latest).toHaveBeenCalled();
  });

  it('refuses untrusted page and image addresses', () => {
    const page = artefact('page', { format: 'html' });
    const fixture = render({ items: [page], selected: { taskId: 4, id: 'page' }, document: { artefact: page, payload: { kind: 'html', url: 'https://example.com/' } } });
    expect(element(fixture).querySelector('iframe')).toBeNull();
    expect(element(fixture).textContent).toContain("This artefact can't be shown here");
    fixture.componentRef.setInput('document', { artefact: page, payload: { kind: 'html', url: lease } });
    fixture.detectChanges();
    const frame = element(fixture).querySelector('iframe')!;
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-same-origin');
    expect(frame.title).toBe('Title page');
  });

  it('turns a chart choice into a part selection', () => {
    const fixture = render({
      selected: { taskId: 4, id: 'chart' },
      document: { artefact: chart, payload: { kind: 'chart', chart: { type: 'line', labels: ['Mon', 'Tue'], series: [{ label: 'p95', values: [3, 4] }, { label: 'p50', values: [1, 2] }] } } },
    });
    const chosen = vi.fn();
    fixture.componentInstance.selectedChange.subscribe(chosen);
    element(fixture).querySelector<HTMLButtonElement>('ex-artefact-chart .series[data-part="series-1"]')!.click();
    expect(chosen).toHaveBeenCalledWith({ taskId: 4, id: 'chart', part: 'series-1' });
    expect(fixture.debugElement.query(debug => debug.componentInstance instanceof ArtefactChartComponent)).not.toBeNull();
  });
});

describe('Artefact frame messaging', () => {
  beforeEach(() => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  });
  afterEach(() => vi.unstubAllGlobals());

  function frame() {
    const fixture = TestBed.createComponent(ArtefactFrameComponent);
    fixture.componentRef.setInput('url', lease);
    fixture.componentRef.setInput('title', 'Report');
    fixture.componentRef.setInput('part', 'summary');
    fixture.detectChanges();
    const iframe = element(fixture).querySelector('iframe')!;
    const target = iframe.contentWindow!;
    const post = vi.spyOn(target, 'postMessage').mockImplementation(() => undefined);
    return { fixture, target, post };
  }

  it('answers only its own frame at the lease origin', () => {
    const { fixture, target, post } = frame();
    window.dispatchEvent(new MessageEvent('message', { data: { type: 'elevenex-artefact:ready' }, origin: new URL(lease).origin, source: window }));
    window.dispatchEvent(new MessageEvent('message', { data: { type: 'elevenex-artefact:ready' }, origin: 'https://evil.example', source: target }));
    expect(post).not.toHaveBeenCalled();
    window.dispatchEvent(new MessageEvent('message', { data: { type: 'elevenex-artefact:ready' }, origin: new URL(lease).origin, source: target }));
    expect(post).toHaveBeenCalledWith({ type: 'elevenex-artefact:display', zoom: 1, part: 'summary', theme: expect.stringMatching(/light|dark/) }, new URL(lease).origin);
    fixture.componentRef.setInput('zoom', 1.5);
    fixture.detectChanges();
    expect(post).toHaveBeenLastCalledWith(expect.objectContaining({ zoom: 1.5 }), new URL(lease).origin);
  });

  it('reports selections and stops listening when destroyed', () => {
    const { fixture, target } = frame();
    const selection = vi.fn();
    fixture.componentInstance.selectionChange.subscribe(selection);
    window.dispatchEvent(new MessageEvent('message', { data: { type: 'elevenex-artefact:selection', part: 'kpis', quote: 'Revenue' }, origin: new URL(lease).origin, source: target }));
    expect(selection).toHaveBeenLastCalledWith({ part: 'kpis', quote: 'Revenue' });
    window.dispatchEvent(new MessageEvent('message', { data: { type: 'elevenex-artefact:selection', part: null, quote: '' }, origin: new URL(lease).origin, source: target }));
    expect(selection).toHaveBeenLastCalledWith(null);
    const remove = vi.spyOn(window, 'removeEventListener');
    fixture.destroy();
    expect(remove).toHaveBeenCalledWith('message', expect.any(Function));
  });

  it('treats a load without the trusted ready message as a failure, and recovers on ready', () => {
    vi.useFakeTimers();
    try {
      const { fixture, target } = frame();
      const status = vi.fn();
      fixture.componentInstance.statusChange.subscribe(status);
      const iframe = element(fixture).querySelector('iframe')!;
      iframe.dispatchEvent(new Event('load'));
      fixture.detectChanges();
      expect(iframe.classList.contains('ready')).toBe(false);
      vi.advanceTimersByTime(2499);
      expect(fixture.componentInstance.status()).toBe('opening');
      vi.advanceTimersByTime(1);
      fixture.detectChanges();
      expect(status).toHaveBeenLastCalledWith('failed');
      window.dispatchEvent(new MessageEvent('message', { data: { type: 'elevenex-artefact:ready' }, origin: new URL(lease).origin, source: target }));
      fixture.detectChanges();
      expect(status).toHaveBeenLastCalledWith('ready');
      expect(iframe.classList.contains('ready')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails a lease that never loads and clears its timer when destroyed', () => {
    vi.useFakeTimers();
    try {
      const { fixture } = frame();
      vi.advanceTimersByTime(15000);
      expect(fixture.componentInstance.status()).toBe('failed');
      const other = frame();
      other.fixture.destroy();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Artefacts panel frame failure', () => {
  beforeEach(() => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  });
  afterEach(() => vi.unstubAllGlobals());

  it('offers Try again when the page does not open', () => {
    vi.useFakeTimers();
    try {
      const page = artefact('page', { format: 'html' });
      const fixture = render({ items: [page], selected: { taskId: 4, id: 'page' }, document: { artefact: page, payload: { kind: 'html', url: lease } } });
      const retry = vi.fn();
      fixture.componentInstance.retry.subscribe(retry);
      element(fixture).querySelector('iframe')!.dispatchEvent(new Event('load'));
      vi.advanceTimersByTime(2500);
      fixture.detectChanges();
      const alert = element(fixture).querySelector('.frame-failed')!;
      expect(alert.textContent).toContain("Title page didn't open");
      alert.querySelector('button')!.click();
      expect(retry).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Artefacts version picker', () => {
  const v3 = artefact('doc', { revision: 14, version: 3, parts: [{ id: 'latency', label: 'Latency' }] });
  const v2 = artefact('doc', { revision: 9, version: 2, publishedAt: '2026-11-28T10:00:00.000Z', parts: [{ id: 'latency', label: 'Latency' }] });
  const v1 = artefact('doc', { revision: 2, version: 1, publishedAt: '2026-11-27T10:00:00.000Z' });
  const view = (version: TaskArtefact): TaskArtefactView => ({ artefact: version, payload: { kind: 'markdown', text: markdown } });

  beforeEach(() => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  });
  afterEach(() => vi.unstubAllGlobals());

  function overlay(): HTMLElement {
    return TestBed.inject(OverlayContainer).getContainerElement();
  }
  function rows(): HTMLButtonElement[] {
    return [...overlay().querySelectorAll<HTMLButtonElement>('.version-menu [role="menuitemradio"]')];
  }
  function picker(fixture: ComponentFixture<ArtefactsComponent>): HTMLButtonElement {
    return element(fixture).querySelector<HTMLButtonElement>('button.version')!;
  }

  it('names the open version and asks for the first page only when it has none', () => {
    const fixture = render({ items: [v3, chart], selected: { taskId: 4, id: 'doc' }, document: view(v3) });
    const load = vi.fn();
    fixture.componentInstance.loadVersions.subscribe(load);
    expect(picker(fixture).getAttribute('aria-label')).toBe('Version v3. Choose a version');
    picker(fixture).click();
    fixture.detectChanges();
    expect(load).toHaveBeenCalledExactlyOnceWith(false);
    expect(overlay().querySelector('.version-menu')!.textContent).toContain('Loading versions…');

    fixture.componentRef.setInput('versions', [v3, v2, v1]);
    fixture.detectChanges();
    expect(rows().map(row => row.querySelector('.version-row-ordinal')!.textContent)).toEqual(['v3', 'v2', 'v1']);
    expect(rows()[0]!.textContent).toContain('Latest');
    expect(rows()[1]!.textContent).not.toContain('Latest');
    expect(rows().map(row => row.getAttribute('aria-checked'))).toEqual(['true', 'false', 'false']);

    // Reopening with a current page does not ask again.
    picker(fixture).click();
    fixture.detectChanges();
    picker(fixture).click();
    fixture.detectChanges();
    expect(load).toHaveBeenCalledTimes(1);

    // A newer catalogue revision makes the page stale.
    picker(fixture).click();
    fixture.detectChanges();
    fixture.componentRef.setInput('items', [{ ...v3, revision: 20, version: 4 }, chart]);
    fixture.detectChanges();
    picker(fixture).click();
    fixture.detectChanges();
    expect(load).toHaveBeenLastCalledWith(false);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('opens an exact older revision, keeping a part it still has, and follows the latest from its row', () => {
    const fixture = render({ items: [v3, chart], selected: { taskId: 4, id: 'doc', part: 'latency' }, document: view(v3), versions: [v3, v2, v1] });
    const chosen = vi.fn();
    fixture.componentInstance.selectedChange.subscribe(chosen);
    picker(fixture).click();
    fixture.detectChanges();
    rows()[1]!.click();
    expect(chosen).toHaveBeenLastCalledWith({ taskId: 4, id: 'doc', revision: 9, part: 'latency' });

    fixture.componentRef.setInput('selected', { taskId: 4, id: 'doc', revision: 2, part: 'latency' });
    fixture.componentRef.setInput('document', view(v1));
    fixture.detectChanges();
    expect(picker(fixture).getAttribute('aria-label')).toBe('Version v1, not the latest. Choose a version');
    expect(picker(fixture).classList).toContain('older');
    expect(button(fixture, 'Showing v1, latest is v3. View latest')).toBeTruthy();

    picker(fixture).click();
    fixture.detectChanges();
    expect(rows().map(row => row.getAttribute('aria-checked'))).toEqual(['false', 'false', 'true']);
    rows()[0]!.click();
    expect(chosen).toHaveBeenLastCalledWith({ taskId: 4, id: 'doc', part: 'latency' });

    picker(fixture).click();
    fixture.detectChanges();
    rows()[2]!.click();
    expect(chosen).toHaveBeenLastCalledWith({ taskId: 4, id: 'doc', revision: 2 });
  });

  it('pages with Show more, reopens the menu and focuses the first new version', async () => {
    const fixture = render({ items: [v3, chart], selected: { taskId: 4, id: 'doc' }, document: view(v3), versions: [v3, v2], versionsMore: true });
    const load = vi.fn((next: boolean) => {
      if (next) fixture.componentRef.setInput('versionsLoading', true);
    });
    fixture.componentInstance.loadVersions.subscribe(load);
    picker(fixture).click();
    fixture.detectChanges();
    const more = [...overlay().querySelectorAll<HTMLButtonElement>('.version-menu [role="menuitem"]')].find(row => row.textContent!.includes('Show more'))!;
    more.click();
    expect(load).toHaveBeenCalledExactlyOnceWith(true);
    await fixture.whenStable();
    fixture.detectChanges();
    expect(overlay().querySelector('.version-menu')!.textContent).toContain('Loading…');

    fixture.componentRef.setInput('versions', [v3, v2, v1]);
    fixture.componentRef.setInput('versionsMore', false);
    fixture.componentRef.setInput('versionsLoading', false);
    await fixture.whenStable();
    fixture.detectChanges();
    expect(rows()).toHaveLength(3);
    expect(document.activeElement).toBe(rows()[2]);
    expect(overlay().textContent).not.toContain('Show more');
  });

  it('keeps the ordinal visible beside a supplied version name', () => {
    const named = { ...v3, versionLabel: 'Final draft' };
    const fixture = render({ items: [named, chart], selected: { taskId: 4, id: 'doc' }, document: view(named), versions: [named, v2] });
    expect(picker(fixture).getAttribute('aria-label')).toBe('Version v3 · Final draft. Choose a version');
    expect(picker(fixture).querySelector('.version-name')!.textContent).toBe('v3');
    picker(fixture).click();
    fixture.detectChanges();
    expect(rows()[0]!.querySelector('.version-row-ordinal')!.textContent).toBe('v3');
    expect(rows()[0]!.querySelector('.version-row-name')!.textContent).toBe('Final draft');
    expect(rows()[1]!.querySelector('.version-row-name')).toBeNull();
  });

  it('ignores another artefact\'s versions and retries a failed first page', () => {
    const fixture = render({ items: [v3, chart], selected: { taskId: 4, id: 'doc' }, document: view(v3), versions: [artefact('chart', { revision: 30, version: 7 })] });
    const load = vi.fn();
    fixture.componentInstance.loadVersions.subscribe(load);
    picker(fixture).click();
    fixture.detectChanges();
    expect(load).toHaveBeenCalledExactlyOnceWith(false);
    expect(rows()).toHaveLength(0);

    fixture.componentRef.setInput('versionsError', 'The machine is offline.');
    fixture.detectChanges();
    const retry = overlay().querySelector<HTMLButtonElement>('.version-retry')!;
    expect(retry.textContent).toContain("Couldn't load versions");
    expect(retry.textContent).toContain('The machine is offline.');
    retry.click();
    expect(load).toHaveBeenLastCalledWith(false);
  });
});
