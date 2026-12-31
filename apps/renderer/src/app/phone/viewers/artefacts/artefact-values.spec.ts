import { describe, expect, it } from 'vitest';
import { artefactDocument, artefactPage } from './artefact-values';
import { highlight, inspectHtml } from './html-reading';
import { fitsImageBudget } from './raster-size';

const address = { taskId: 7, id: 'review', revision: 3 };
const artefact = {
  ...address, format: 'text', title: 'Review', bytes: 5, parts: [], folder: ['Reports'],
  publishedAt: '2026-12-29T02:03:04.000Z', sessionId: 8, entry: false,
};
const doc = { artefact, content: 'café' };
const page = { taskId: 7, items: [artefact], next: 20 };

describe('phone document identity and bounds', () => {
  it('pins a named revision, page cursor and task, rejecting stale and duplicate rows', () => {
    expect(artefactPage(page, 7, 'review', 23).next).toBe(20);
    expect(artefactDocument(doc, address).content).toBe('café');
    expect(() => artefactDocument(doc, { ...address, taskId: 3 })).toThrow();
    expect(() => artefactDocument(doc, { ...address, revision: 4 })).toThrow();
    expect(() => artefactDocument(doc, { ...address, id: 'other' })).toThrow();
    expect(() => artefactDocument(doc, { ...address, page: 'other.html' })).toThrow();
    expect(() => artefactPage(page, 1)).toThrow();
    expect(() => artefactPage(page, 7, 'different')).toThrow();
    expect(() => artefactPage(page, 7, 'review', 19)).toThrow();
    expect(() => artefactPage({ ...page, items: [...page.items, artefact] }, 7)).toThrow();
    expect(() => artefactPage({ ...page, items: [artefact, { ...artefact, revision: 2 }] }, 7)).toThrow();
    expect(artefactPage({ ...page, items: [artefact, { ...artefact, revision: 2 }] }, 7, 'review').items).toHaveLength(2);
  });

  it('rejects malformed, oversized or unconfined media and mislabeled documents', () => {
    for (const [content, bytes] of [
      ['https://outside.invalid/image.png', 1], ['data:image/svg+xml;base64,PHN2Zz4=', 5],
      ['data:image/png;base64,PHN2Zz4=', 5], ['data:image/png;base64,iVBORw0KGgo=', 4],
      ['data:image/png;base64,iVBORw0KGgo=\n', 8],
    ]) {
      expect(() => artefactDocument({ artefact: { ...artefact, format: 'image', bytes }, content }, address)).toThrow();
    }
    expect(() => artefactDocument({ artefact, content: 'cafe' }, address)).toThrow();
    expect(() => artefactDocument({ artefact, content: 'ca\0fe' }, address)).toThrow();
    expect(() => artefactDocument({ artefact: { ...artefact, format: 'chart', bytes: 2 }, content: '{}' }, address)).toThrow();
    expect(() => artefactDocument({ artefact: { ...artefact, format: 'text', bytes: 524289 }, content: 'x'.repeat(524289) }, address)).toThrow();
  });

  it('opens only the exact bundled HTML page and checks every asset, including unused paths', () => {
    const file = { path: 'docs/part.htm', base64: btoa('<b>yes</b>') };
    const bundle = { entryPage: 'index.html', files: [file] };
    const html = { ...doc, artefact: { ...artefact, format: 'html', bytes: 15 }, bundle };
    expect(artefactDocument(html, { ...address, page: file.path }).content).toBe('<b>yes</b>');
    expect(artefactDocument(html, { ...address, page: bundle.entryPage }).content).toBe('café');
    expect(() => artefactDocument(html, { ...address, page: 'not-here.htm' })).toThrow();
    for (const path of ['../page.html', 'docs/../../image.png', '/root.html', 'https://other.invalid/doc.htm', 'INDEX.HTML', 'file.exe']) {
      expect(() => artefactDocument({ ...html, bundle: { ...bundle, files: [{ ...file, path }] } }, address)).toThrow();
    }
  });

  it('bounds PNG, GIF, JPEG and WebP allocation before passing bytes to an image element', () => {
    const url = (type: string, header: string) => 'data:image/' + type + ';base64,' + btoa(header);
    const png = '\x89PNG\r\n\x1a\n\0\0\0\rIHDR', gif = 'GIF89a', webp = 'RIFF1234WEBPVP8X12345678';
    const small = '\0\0\0\x01', huge = '\0\x01\0\0';
    expect(fitsImageBudget(url('png', png + small + small))).toBe(true);
    expect(fitsImageBudget(url('png', png + huge + huge))).toBe(false);
    expect(fitsImageBudget(url('gif', gif + '\x01\0\x02\0'))).toBe(true);
    expect(fitsImageBudget(url('gif', gif + '\xff\xff\xff\xff'))).toBe(false);
    expect(fitsImageBudget(url('webp', webp + '\0\0\0\0\0\0'))).toBe(true);
    expect(fitsImageBudget(url('webp', webp + '\0\0\0\xff\xff\xff'))).toBe(false);
    expect(fitsImageBudget(url('jpeg', '\xff\xd8\xff\xc0\0\x08\x08\0\x10\0\x10\x01'))).toBe(true);
    expect(fitsImageBudget('data:image/svg+xml;base64,PHN2Zz4=')).toBe(false);
    expect(fitsImageBudget('https://outside.invalid/image.jpg')).toBe(false);
  });

  it('reads a literal HTML part without activating tags, scripts, event handlers or embedded documents', () => {
    const html = '<head><title>hidden</title></head><body><!--<p id="a">bad</p>--><script>window.bad = true</script>' +
      '<img src="https://invalid.invalid"><h1 data-id="a">A &amp; B</h1><p id="a" onclick="alert(1)">Read &#x3c;this&#62;</p></body>';
    const parsed = inspectHtml(html, 'a');
    expect(parsed.text).toBe('A & B\nRead <this>');
    expect(highlight(parsed.text, parsed.anchor?.reading).selected).toBe('Read <this>');
    expect(highlight(html, parsed.anchor?.source).selected.startsWith('<p id="a"')).toBe(true);
    expect(inspectHtml(html, 'missing').anchor).toBeUndefined();
  });
});
