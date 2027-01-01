/** Local data only. Install in the isolated preview before entering the real artefact route. */
export function installReport(phone) {
  if (!document.querySelector('ex-phone-demo')) throw Error('Use the isolated phone preview.');
  const engine = phone.connection.engine;
  const original = engine.request.bind(engine);
  const scopeId = phone.connection.state().scope.id;
  const taskId = 11;
  const id = 'search';
  const content = `<!doctype html>
<head><base href="https://unsafe.invalid/"><style>body{display:none}</style></head>
<body><script>window.reportRan = true; if (1 < 2) fetch('https://unsafe.invalid/')</script>
<noscript><article>
  <h2 id="walk">Where time went</h2>
  <figure id="baseline"><img src="local.png" alt="Long first query at 340 ms"><figcaption>The first search took <strong>340 ms</strong>. Reading every folder delayed the first result.</figcaption></figure>
  <figure id="filter"><img src="filter.png" alt="Filtered query at 150 ms"><figcaption>Filtering by project cut the first search to <strong>150 ms</strong>.</figcaption></figure>
  <figure id="cache"><img src="cache.png" alt="Cached query at 48 ms"><figcaption>Reusing the index brought repeated searches down to <strong>48 ms</strong>.</figcaption></figure>
  <details><summary>Test setup</summary>
    <ol><li>Open a project with 4,000 files.</li><li>Search for <code>retry</code> twice.</li></ol>
    <pre><code>search --project payments
  --query "retry"</code></pre>
  </details>
  <a href="#results">Compare timings</a>
  <h2 id="results">Search timings</h2>
  <table><thead><tr><th>Version</th><th>Time</th></tr></thead>
  <tbody><tr><td>Original</td><td>340 ms</td></tr><tr><td>Filtered</td><td>150 ms</td></tr><tr><td>Cached</td><td>48 ms</td></tr></tbody></table>
  <a href="notes/method.htm#runs">Read the method</a>
  <p>External references stay offline. <a href="https://unsafe.invalid/">Original dashboard</a></p>
  <img src="https://unsafe.invalid/chart.png" onerror="window.reportRan = true">
</article></noscript></body>`;
  const method = '<h2 id="runs">Five runs per version</h2><p>We report the median search time on one machine.</p>' +
    '<img src="../cache.png" alt="Cached query"><a href="../index.html#cache">Return to the final step</a>';
  const chart = (path, active) => {
    const canvas = document.createElement('canvas');
    canvas.width = 720;
    canvas.height = 344;
    const ctx = canvas.getContext('2d');
    const tokens = getComputedStyle(document.documentElement);
    const color = key => tokens.getPropertyValue('--' + key).trim();
    ctx.fillStyle = color('surface-sunken');
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    [340, 150, 48].forEach((value, row) => {
      const y = 52 + 98 * row;
      ctx.fillStyle = color(row === active ? 'accent' : 'ink-muted');
      ctx.font = (row === active ? '650' : '450') + ' 32px "Instrument Sans"';
      ctx.fillText(['Original', 'Filtered', 'Cached'][row], 32, y + 32);
      ctx.fillText(value + ' ms', 562, y + 32);
      ctx.fillStyle = color(row === active ? 'accent' : 'line-strong');
      ctx.beginPath();
      ctx.roundRect(188, y, value, 42, 8);
      ctx.fill();
    });
    return { path, base64: canvas.toDataURL('image/png').split(',')[1] };
  };
  const files = [chart('local.png', 0), chart('filter.png', 1), chart('cache.png', 2),
    { path: 'notes/method.htm', base64: btoa(method) }];
  const artefact = {
    taskId, id, revision: 6, format: 'html', entry: true, sessionId: 101, folder: ['Performance'],
    title: 'Faster project search', publishedAt: '2026-12-30T09:30:00.000Z',
    bytes: new TextEncoder().encode(content).length + files.reduce((total, file) => total + atob(file.base64).length, 0),
    parts: [{ id: 'walk', label: 'Where time went' }, { id: 'results', label: 'Search timings' }],
  };
  const fixture = { artefact, content, bundle: { entryPage: 'index.html', files } };
  const trial = phone.readingTrial = { requests: [], copied: [], content };
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
    writeText: async text => { trial.copied.push(text); },
  } });
  engine.request = async (target, resource, decode, options) => {
    if (resource.kind !== 'artefacts') return original(target, resource, decode, options);
    if (target.scopeId !== scopeId || target.taskId !== taskId || resource.id !== id || resource.revision !== 6) {
      throw Error('Unexpected report request');
    }
    trial.requests.push(resource);
    return { ok: true, value: decode(structuredClone(fixture)) };
  };
}
