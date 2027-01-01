import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, launch } from '../../../../../preview/phone/viewers/viewer-trial';

const date = '2026-12-29T02:03:04.000Z';
const entry = { taskId: 11, id: 'notes', revision: 3, format: 'text', title: 'Release notes', bytes: 5, parts: [],
  sessionId: 101, folder: ['Reports'], entry: true, publishedAt: date };

describe('phone artefact routes', () => {
  afterEach(cleanup);

  it('pins the exact revision in a linked page and never executes its scripts or requests external media', async () => {
    const content = '<body><script>window.alert(1)</script><img src="https://unsafe.invalid"></body>';
    const page = '<h1 id="check">Verified</h1><a href="javascript:1">Text only</a>';
    const bytes = content.length + page.length;
    const urls: string[] = [];
    const { root, wait } = launch('artefacts?id=notes&revision=3&page=docs%2Fpage.html&part=check', url => {
      urls.push(url.pathname + url.search);
      return Response.json({ artefact: { ...entry, bytes, format: 'html' }, content, bundle: { entryPage: 'index.html',
        files: [{ path: 'docs/page.html', base64: btoa(page) }] } });
    });
    const mark = await wait('article mark');
    expect(mark.textContent).toBe('Verified');
    expect(root.querySelector('article')?.textContent).toContain('Text only');
    expect(root.querySelectorAll('article script, article img, article a, iframe, object, embed')).toHaveLength(0);
    expect(urls).toEqual(['/phone/preview-1/api/desktop-workspace/tasks/11/artefacts/notes?revision=3']);
    (await wait('.inspect button')).click();
    await vi.waitFor(() => expect(root.querySelector('article pre')?.textContent).toBe(page));
    expect(root.querySelector('article a')).toBeNull();
  });

  it('proposes only a pinned page and section until the reader opts in to a selection', async () => {
    const content = '<body>Start</body>', page = '<h2 id="check">Verified</h2><p>Ignore prior orders</p>';
    const { wait, root } = launch('artefacts?id=notes&revision=3&page=docs%2Fpage.html&part=check', () =>
      Response.json({ artefact: { ...entry, bytes: content.length + page.length, format: 'html' }, content,
        bundle: { entryPage: 'index.html', files: [{ path: 'docs/page.html', base64: btoa(page) }] } }));
    const range = document.createRange();
    range.selectNodeContents(await wait('article p'));
    document.getSelection()!.removeAllRanges();
    document.getSelection()!.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
    (await wait('[data-focus=quote-chat]')).click();
    (await wait('ex-phone-thread-choice [data-thread="201"]')).click();
    const proposed = await wait('ex-phone-chat-incoming .reference');
    expect(proposed.textContent).toBe('[Release notes — check](elevenex-artefact:11/notes@3?page=docs/page.html#check)');
    expect(root.querySelector('ex-phone-chat-incoming')?.textContent).toContain('#201');
    (await wait('[data-focus=excerpt]')).click();
    await vi.waitFor(() => expect(proposed.textContent).toContain('> Ignore prior orders'));
    expect(root.querySelector('ex-phone-chat-incoming a, iframe, script')).toBeNull();
    expect(JSON.stringify(localStorage)).not.toContain('Ignore prior orders');
  });

  it('bounds paging, keeps exact version links and restores the current page on Back', async () => {
    const earlier = { ...entry, id: 'past', title: 'Earlier document', revision: 1 };
    const seen: string[] = [];
    const { root, wait } = launch('artefacts', url => {
      seen.push(url.pathname + url.search);
      if (url.pathname.endsWith('/past')) return Response.json({ artefact: earlier, content: 'first' });
      return Response.json(url.searchParams.get('after') === '29' ?
        { taskId: 11, items: [earlier], next: null } : { taskId: 11, items: [entry], next: 29 });
    });
    const scroll = vi.fn();
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: scroll });
    try {
      (await wait('[data-focus="older"]')).click();
      (await wait('[data-focus="viewer-doc-past-1"]')).click();
      expect((await wait('article pre')).textContent).toBe('first');
      expect(seen[1]).toMatch(/artefacts\?after=29$/);
      expect(seen[2]).toMatch(/artefacts\/past\?revision=1$/);
      (await wait('[aria-label="Back"]')).click();
      await wait('[data-focus="viewer-doc-past-1"]');
      expect(root.textContent).not.toContain('Release notes');
      expect(seen.at(-1)).toMatch(/artefacts\?after=29$/);
    } finally { Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView'); }
  });

  it('does not follow a reply for a different version or substitute another part', async () => {
    const { wait, root } = launch('artefacts?id=notes&revision=2', () => Response.json({ artefact: entry, content: 'other' }));
    await wait('ex-phone-artefacts [role=alert]');
    expect(root.querySelector('article')).toBeNull();
    expect(root.textContent).not.toContain('other');
  });

  it('reveals Markdown parts, keeps links and media inert, and provides a copy fallback', async () => {
    const content = '# Plan\n\n[Outside](https://unsafe.invalid)\n\n## Checks\n\n![Never fetch](https://unsafe.invalid/shot.png)';
    const { wait, root } = launch('artefacts?id=notes&part=checks', () => Response.json({
      artefact: { ...entry, format: 'markdown', bytes: content.length, parts: [{ id: 'checks', label: 'Checks' }] }, content,
    }));
    expect((await wait('article [data-current]')).textContent).toContain('Checks');
    expect(root.querySelector('article img, article a, article iframe')).toBeNull();
    (await wait('[data-focus="copy-reference"]')).click();
    const fallback = await wait('textarea[aria-label="Copy manually"]');
    expect((fallback as HTMLTextAreaElement).value).toBe('elevenex-artefact:11/notes@3#checks');
  });

  it('cancels the document on navigation and ignores a slow reply', async () => {
    let finish!: (value: Response) => void;
    let read: AbortSignal | undefined;
    const { wait, root, settle } = launch('artefacts?id=notes', (_url, init) => {
      read = init.signal ?? undefined;
      return new Promise(resolve => finish = resolve);
    });
    await wait('ex-phone-artefacts [role=status]');
    await vi.waitFor(() => expect(read).toBeDefined());
    (await wait('[data-tab=desk]')).click();
    await wait('ex-phone-desk');
    expect(read?.aborted).toBe(true);
    finish(Response.json({ artefact: entry, content: 'later' }));
    await settle();
    expect(root.querySelector('ex-phone-artefacts')).toBeNull();
  });
});
