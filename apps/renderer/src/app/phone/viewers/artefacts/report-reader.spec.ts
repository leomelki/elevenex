import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, launch } from '../../../../../preview/phone/viewers/viewer-trial';
import { inspectHtml } from './html-reading';

const picture = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const prefix = 'artefacts?id=guide&revision=6';
const detail = '\uFEFF<h2 id="log">Two receipts</h2><img src="../plot.png" alt="Result"><a href="../start.html#walk">Return</a>';
const figures = '<noscript><article><h2 id="walk">Walkthrough</h2>\n' +
  '<figure><img src="plot.png" alt="Before"><figcaption>First caption</figcaption></figure>\n' +
  '<figure id="second"><img src="./plot.png" alt="After"><figcaption>Second <em>caption</em></figcaption></figure>\n' +
  '<figure><img src="plot.png" alt="End"><figcaption id="end">Finished</figcaption></figure></article></noscript>';
function report(content: string, revision = 6) {
  const files = [{ path: 'report/plot.png', base64: picture },
    { path: 'report/pages/log.htm', base64: btoa(String.fromCharCode(...new TextEncoder().encode(detail))) }];
  const bytes = new TextEncoder().encode(content).length + files.reduce((total, file) => total + atob(file.base64).length, 0);
  return Response.json({
    artefact: { taskId: 11, id: 'guide', revision, format: 'html', title: 'Guide', bytes, parts: [{ id: 'walk', label: 'Walk' }],
      sessionId: 101, folder: [], entry: true, publishedAt: '2026-12-29T02:03:04.000Z' },
    content, bundle: { entryPage: 'report/start.html', files },
  });
}

describe('bounded report scanning', () => {
  it('stops at structural limits and ambiguous input, keeping the readable prefix', () => {
    for (const suffix of [
      '<div>'.repeat(30), '<span></span>'.repeat(3000), '<!--'.repeat(1000), '<script>if (a < b)',
      '<table><tr><td><table>', '<p ' + 'role="label" '.repeat(70) + '>', '<div title="unfinished>',
      '<'.repeat(20000), '<style>never close', '<template>'.repeat(26), '<hr>'.repeat(10000),
    ]) {
      const reading = inspectHtml('<p>Before</p>' + suffix + '<p id="later">After</p>', 'later');
      expect(reading.limited).toBe(true);
      expect(reading.text.startsWith('Before')).toBe(true);
      expect(reading.anchor).toBeUndefined();
      expect(reading.nodes.length).toBeLessThanOrEqual(2048);
    }
    expect(inspectHtml('x'.repeat(524289)).readable).toBe(false);
  });

  it('keeps script comparisons, nested hidden blocks and malformed entities inert', () => {
    const reading = inspectHtml('<head><title>hidden</title></head><script>if (i < n) { "<p>bad" }</script>' +
      '<template><template><div id="safe">bad</div></template>bad</template>' +
      '<svg><a href="#safe">bad</a></svg><object>bad</object><iframe>bad</iframe><svg />' +
      '<noscript><article><h1 id="safe" title=">">A &amp; B</h1><p id=safe>&#xD800; &#1114112;</p></article></noscript>', 'safe');
    expect(reading.text).toBe('A & B\n&#xD800; &#1114112;');
    expect(reading.anchor?.kind).toBe('h1');
    expect(reading.anchors.size).toBe(1);
    expect(inspectHtml('<script>alert(1)</script>').readable).toBe(false);
  });

  it('admits only literal relative references within the selected bundle and caps mounted decoders', () => {
    const pages = ['report/start.html', 'report/pages/log.htm'];
    const images = [{ path: 'report/plot.png', url: 'data:image/png;base64,' + picture },
      { path: 'report/big.png', url: 'data:image/png;base64,' + btoa('\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\x01\0\0\0\x01\0\0') }];
    const targets = ['//host/x', '/report/plot.png', 'file:///plot.png', 'https://unsafe.invalid/x', 'data:image/png;base64,' + picture,
      'javascript:1', 'plot.png?x', 'plot.png#x', 'plot.png/..', 'pages\\log.htm', '%2e%2e/plot.png', 'big.png',
      '../..//report/plot.png', '../../report/plot.png', 'plot&#46;png', 'PLOT.png', 'pages/log.htm?x', '#missing', '#%61', '#x#x'];
    const reading = inspectHtml(targets.map(path => '<a href="' + path + '">x</a><img src="' + path + '">').join('') +
      '<a href="./pages/log.htm#log">Log</a><img src="plot.png">'.repeat(10), undefined, { pages, images });
    expect(reading.nodes.filter(node => node.picture)).toHaveLength(4);
    expect(reading.nodes.filter(node => node.link)).toHaveLength(10);
    expect(reading.nodes.find(node => node.link)?.link).toEqual({ page: pages[1], part: 'log' });
  });
});

describe('saved report presentation', () => {
  afterEach(cleanup);

  it('renders only native reader structures, preserves code spacing and reveals a literal part inside a disclosure', async () => {
    const source = '<base href="https://unsafe.invalid/"><link rel="stylesheet" href="//host/x">' +
      '<style>body{display:none}</style><script>throw 1</script><form><input autofocus><button>Plain</button></form>' +
      '<img src="//host/x" onerror="alert(1)" alt="Absent"><iframe srcdoc="bad"></iframe>' +
      '<h1 id="head" style="color:red" onclick="alert(1)">Results</h1><a href="#target">Go</a>' +
      '<a href="javascript:1">Text only</a><a href="https://unsafe.invalid/">Outside</a>' +
      '<details><summary>More</summary><h3 id="target">Nested</h3>' +
      '<ol><li>One<ul><li>Two</li></ul></li></ol><pre><code> a\n  b &lt;script&gt;</code></pre>' +
      '<table><thead><tr><th>Kind</th></tr></thead><tbody><tr><td>Fast</td></tr></tbody></table></details>';
    const { root, wait } = launch(prefix, () => report(source));
    const article = await wait('article');
    expect(article.querySelector('h1')?.textContent).toBe('Results');
    expect(article.querySelector('ol li ul li')?.textContent).toBe('Two');
    expect(article.querySelector('table th')?.textContent).toBe('Kind');
    expect(article.querySelector('table td')?.textContent).toBe('Fast');
    expect(article.querySelector('pre code')?.textContent).toBe(' a\n  b <script>');
    expect(article.querySelector('details')?.open).toBe(false);
    expect(article.querySelector('script,style,link,base,a,img,iframe,input,object,form,[onclick],[style],[id]')).toBeNull();
    expect(article.querySelectorAll('button')).toHaveLength(1);
    (await wait('article button')).click();
    expect((await wait('details[open] h3 mark')).textContent).toBe('Nested');
    expect(root.querySelector('article [aria-current=location]')?.textContent).toBe('Go');
    (await wait('.inspect button')).click();
    await vi.waitFor(() => expect(root.querySelector('article pre')?.textContent).toBe(source));
  });

  it('keeps one illustrated step, exact copy targets, disclosure state and Back on an initially unpinned visit', async () => {
    const source = figures + '<details><summary>Receipts</summary><a href="pages/log.htm#log">Open log</a></details>';
    const revisions: (string | null)[] = [];
    const { root, wait, settle } = launch('artefacts?id=guide', url => {
      revisions.push(url.searchParams.get('revision'));
      return report(source);
    });
    const copy = async () => {
      (await wait('[data-focus=copy-reference]')).click();
      return (await wait('textarea[readonly]') as HTMLTextAreaElement).value;
    };
    expect((await wait('figure img')).getAttribute('alt')).toBe('Before');
    (await wait('[aria-label="Previous step"]')).click();
    (await wait('[aria-label="Next step"]')).click();
    await wait('figure mark');
    expect(root.querySelectorAll('article img')).toHaveLength(1);
    expect(root.querySelector('figcaption')?.textContent).toBe('Second caption');
    expect(root.querySelector('article')?.textContent).toContain('Step 2 of 3');
    expect(await copy()).toBe('elevenex-artefact:11/guide@6#second');
    (await wait('.inspect button')).click();
    expect((await wait('article pre')).textContent).toBe(source);
    (await wait('.inspect button')).click();
    expect((await wait('figure img')).getAttribute('alt')).toBe('After');
    (await wait('summary')).click();
    await settle();
    (await wait('details[open] button')).click();
    expect((await wait('article h2 mark')).textContent).toBe('Two receipts');
    expect((await wait('article img')).getAttribute('src')).toBe('data:image/png;base64,' + picture);
    expect(await copy()).toBe('elevenex-artefact:11/guide@6?page=report/pages/log.htm#log');
    (await wait('.inspect button')).click();
    expect((await wait('article pre')).textContent).toBe(detail);
    (await wait('[aria-label=Back]')).click();
    expect((await wait('figure img')).getAttribute('alt')).toBe('After');
    await wait('details[open]');
    expect(revisions).toEqual([null, '6', '6']);
  });

  it('opens a linked last caption, handles decode errors and clears an obsolete selection when stepping', async () => {
    const { root, wait, settle } = launch(prefix + '&part=end', () => report(figures));
    expect((await wait('figcaption mark')).textContent).toBe('Finished');
    (await wait('figure img')).dispatchEvent(new Event('error'));
    await settle();
    expect(root.querySelector('figure img')).toBeNull();
    expect(root.querySelector('figure')?.textContent).toContain('End');
    (await wait('[aria-label="Previous step"]')).click();
    expect((await wait('figure img')).getAttribute('alt')).toBe('After');
    (await wait('[aria-label="Previous step"]')).click();
    await settle();
    expect(root.querySelector('article mark')).toBeNull();
    expect(root.querySelector('figcaption')?.textContent).toBe('First caption');
  });

  it('steps through unnumbered figures without inventing parts or reloading the document', async () => {
    const source = figures.replace(/ id="\w+"/g, '');
    const supply = vi.fn(() => report(source));
    const { root, wait, settle } = launch(prefix, supply);
    for (const caption of ['Second caption', 'Finished', 'Finished']) {
      (await wait('[aria-label="Next step"]')).click();
      await settle();
      expect(root.querySelectorAll('figure img')).toHaveLength(1);
      expect(root.querySelector('figcaption')?.textContent).toBe(caption);
    }
    (await wait('[data-focus=copy-reference]')).click();
    expect((await wait('textarea[readonly]') as HTMLTextAreaElement).value).toBe('elevenex-artefact:11/guide@6');
    expect(supply).toHaveBeenCalledTimes(1);
  });

  it('keeps script-only pages selectable as exact source without presenting an empty reader', async () => {
    const source = '<script src="https://unsafe.invalid/load.js"></script><style>body{display:none}</style>';
    const { root, wait } = launch(prefix, () => report(source));
    expect((await wait('article pre')).textContent).toBe(source);
    expect(root.querySelector('article script, article style, .inspect button')).toBeNull();
    (await wait('.copy button')).click();
    expect((await wait('textarea[readonly]') as HTMLTextAreaElement).value).toBe(source);
  });

  it('rejects a stale page reply and never falls forward to a different revision', async () => {
    const source = '<a href="pages/log.htm">Log</a>';
    let calls = 0;
    const { root, wait } = launch(prefix, url => {
      expect(url.searchParams.get('revision')).toBe('6');
      return report(source, ++calls === 1 ? 6 : 7);
    });
    (await wait('article button')).click();
    await wait('ex-phone-artefacts [role=alert]');
    expect(root.querySelector('article')).toBeNull();
    expect(calls).toBe(2);
  });
});
