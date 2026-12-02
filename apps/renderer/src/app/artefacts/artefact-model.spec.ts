import type { TaskArtefact } from '@elevenex/shared';
import {
  clampZoom,
  groupArtefacts,
  readArtefactFrameMessage,
  readChartPart,
  safeArtefactFrameUrl,
  safeArtefactImageUrl,
  stepZoom,
  viewMatches,
} from './artefact-model';

function artefact(id: string, folder: readonly string[], entry = false): TaskArtefact {
  return {
    taskId: 7, id, revision: 1, title: id, folder, entry, format: 'markdown',
    publishedAt: '2026-11-29T10:00:00.000Z', bytes: 10, parts: [], sessionId: null,
  };
}

describe('Artefact model', () => {
  it('groups by folder with root artefacts first and entries leading their folder', () => {
    const groups = groupArtefacts([
      artefact('notes', ['Reports']),
      artefact('loose', []),
      artefact('summary', ['Reports'], true),
      artefact('deep', ['Reports', 'Latency']),
    ]);
    expect(groups.map(group => group.path.join('/'))).toEqual(['', 'Reports', 'Reports/Latency']);
    expect(groups[1]!.items.map(item => item.id)).toEqual(['summary', 'notes']);
  });

  it('steps and clamps zoom within 50–200%', () => {
    expect(stepZoom(1, 1)).toBe(1.1);
    expect(stepZoom(1, -1)).toBe(0.9);
    expect(stepZoom(1.17, 1)).toBe(1.25);
    expect(stepZoom(2, 1)).toBe(2);
    expect(stepZoom(0.5, -1)).toBe(0.5);
    expect(clampZoom(9)).toBe(2);
    expect(clampZoom(Number.NaN)).toBe(1);
  });

  it('frames only a strict unique-origin artefact lease', () => {
    const lease = `https://elevenex-artefact-${'a1'.repeat(16)}.invalid/`;
    expect(safeArtefactFrameUrl(lease)).toBe(lease);
    expect(safeArtefactFrameUrl(`${lease}nested/index.html`)).toBe(`${lease}nested/index.html`);
    for (const url of [
      `${lease}index.svg`,
      `${lease}?x=1`,
      `${lease}#top`,
      `https://user@elevenex-artefact-${'a1'.repeat(16)}.invalid/`,
      `https://elevenex-artefact-${'a1'.repeat(16)}.invalid:8443/`,
      `http://elevenex-artefact-${'a1'.repeat(16)}.invalid/`,
      `https://elevenex-artefact-${'A1'.repeat(16)}x.invalid/`,
      'https://example.com/',
      'javascript:alert(1)',
    ]) expect(safeArtefactFrameUrl(url)).toBeNull();
  });

  it('accepts hosted leases only in the domain configured by the shell', () => {
    const lease = `https://elevenex-artefact-${'ab'.repeat(16)}.preview.example/page.html`;
    expect(safeArtefactFrameUrl(lease)).toBeNull();
    expect(safeArtefactFrameUrl(lease, 'preview.example')).toBe(lease);
    expect(safeArtefactFrameUrl(lease.replace('preview.example', 'preview.example.other'), 'preview.example')).toBeNull();
    expect(safeArtefactFrameUrl('https://preview.example/page.html', 'preview.example')).toBeNull();
  });

  it('shows only strict base64 raster data images', () => {
    expect(safeArtefactImageUrl('data:image/png;base64,iVBORw0KGgo=')).not.toBeNull();
    expect(safeArtefactImageUrl('data:image/svg+xml;base64,PHN2Zz4=')).toBeNull();
    expect(safeArtefactImageUrl('data:image/png;base64,abc')).toBeNull();
    expect(safeArtefactImageUrl('https://example.com/a.png')).toBeNull();
  });

  it('accepts only well-formed frame messages and bounds quotes', () => {
    expect(readArtefactFrameMessage({ type: 'elevenex-artefact:ready' })).toEqual({ type: 'ready' });
    expect(readArtefactFrameMessage({ type: 'elevenex-artefact:selection', part: 'intro', quote: '  a\n b ' }))
      .toEqual({ type: 'selection', part: 'intro', quote: 'a b' });
    expect(readArtefactFrameMessage({ type: 'elevenex-artefact:selection', part: '../x', quote: 'a' })).toBeNull();
    expect(readArtefactFrameMessage({ type: 'elevenex-artefact:selection', part: null, quote: 3 })).toBeNull();
    expect(readArtefactFrameMessage('elevenex-artefact:ready')).toBeNull();
    const long = readArtefactFrameMessage({ type: 'elevenex-artefact:selection', part: null, quote: 'x'.repeat(5000) });
    expect(long?.type === 'selection' && long.quote.length).toBe(2000);
  });

  it('reads chart part conventions', () => {
    expect(readChartPart('series-2')).toEqual({ series: 2, label: null });
    expect(readChartPart('point-1-14')).toEqual({ series: 1, label: 14 });
    expect(readChartPart('intro')).toBeNull();
  });

  it('matches a view to the selected task, id and requested revision only', () => {
    const view = { artefact: { ...artefact('a', []), revision: 3 }, payload: { kind: 'text' as const, text: '' } };
    expect(viewMatches(view, { taskId: 7, id: 'a' })).toBe(true);
    expect(viewMatches(view, { taskId: 7, id: 'a', revision: 3, part: 'x' })).toBe(true);
    expect(viewMatches(view, { taskId: 7, id: 'a', revision: 2 })).toBe(false);
    expect(viewMatches(view, { taskId: 8, id: 'a' })).toBe(false);
    expect(viewMatches(view, null)).toBe(false);
  });
});
