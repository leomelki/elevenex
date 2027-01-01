const assert = require('node:assert/strict');

function scopedJson({ evaluate, traffic }, path, body = null) {
  return evaluate(async (doc, path, body, proof) => {
    const reply = await fetch(path, {
      method: body ? 'POST' : 'GET', mode: 'same-origin', credentials: proof ? 'omit' : 'same-origin',
      referrer: '', referrerPolicy: 'strict-origin', redirect: 'error', cache: 'no-store',
      headers: { 'X-Elevenex-Phone': '1', ...(proof && { 'X-Elevenex-Document': proof }),
        ...(body && { 'Content-Type': 'application/json' }) },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(10_000),
    });
    if (!reply.ok) throw new Error('Unexpected workspace operation status ' + reply.status);
    return reply.json();
  }, '/phone/' + traffic.scope() + path, body, traffic.proof);
}

// Additional browser requests, like the menu smoke. Angular alone pairs and
// opens the document. Observe its scope on the wire instead of opening a
// competing lease or reaching into Angular's services.
async function probe({ evaluate, traffic }, task, scope, expired) {
  const path = '/phone/' + scope + '/api/desktop-workspace/tasks/' + task;
  if (expired) traffic.expectStale(path, path + '/commit-preview');
  const result = await evaluate(async ({ defaultView: win }, prefix, retired, proof) => {
    const request = (path, body) => win.fetch(prefix + path, {
      method: body ? 'POST' : 'GET', body: JSON.stringify(body), mode: 'same-origin',
      credentials: proof ? 'omit' : 'same-origin', cache: 'no-store', redirect: 'error', referrer: '', referrerPolicy: 'strict-origin',
      headers: { 'X-Elevenex-Phone': '1', ...(proof && { 'X-Elevenex-Document': proof }),
        ...(body && { 'Content-Type': 'application/json' }) },
      signal: win.AbortSignal.timeout(10_000),
    });
    const row = await request('');
    const preview = await request('/commit-preview', { includeUnstaged: true, excluded: [], includedSecrets: [] });
    const status = { task: row.status, preview: preview.status };
    if (retired) return { ...status, errors: [(await row.json()).code, (await preview.json()).code] };
    await preview.body?.cancel();
    if (!row.ok || !preview.ok) return status;
    const shell = await request('/terminals', { integration: false });
    if (!shell.ok) return { ...status, terminal: shell.status };
    const { id, generation } = await shell.json();
    return { ...status, taskId: (await row.json()).id, terminal: { id, generation } };
  }, path, expired, traffic.proof);
  if (expired) {
    assert.deepEqual(result, { task: 409, preview: 409, errors: ['stale-scope', 'stale-scope'] });
    return;
  }
  assert.equal(result.task, 200);
  assert.equal(result.taskId, task);
  assert.equal(result.preview, 200);
  assert.ok(Number.isSafeInteger(result.terminal.id));
  const { id, generation } = result.terminal;
  const row = await viewer(evaluate, path + '/terminals/' + id + '/view?after=0&generation=' + generation, 'terminal', traffic.proof);
  assert.deepEqual(row, { taskId: task, id, generation, privateOwner: true });
  assert.deepEqual(traffic.statuses('/phone/open'), traffic.proof ? [200] : [401, 200]);
  return result.terminal;
}

// Create the blank tab immediately before opening Browser. Empty unattended
// tabs expire. This needs no browser download or external website.
async function blankTab({ evaluate, traffic }, task) {
  const path = '/phone/' + traffic.scope() + '/api/desktop-browser/runtime/tasks/' + task + '/stream';
  const id = await viewer(evaluate, path, 'browser', traffic.proof);
  assert.match(id, /^[\da-f-]{36}$/);
  return id;
}

function viewer(evaluate, path, kind, proof) {
  return evaluate(async ({ defaultView: win }, route, tool, proof) => {
    const socket = proof ? new win.WebSocket('ws://' + win.location.host + route, 'elevenex.' + proof)
      : new win.WebSocket('wss://' + win.location.host + route);
    socket.binaryType = 'arraybuffer';
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        const failed = () => reject(new Error('No matching ' + tool + ' viewer reply.'));
        timer = setTimeout(failed, 10_000);
        socket.onclose = socket.onerror = failed;
        if (tool === 'browser') socket.onopen = () => {
          socket.send(JSON.stringify({ id: 1, method: 'command', body: { kind: 'new-tab' } }));
        };
        socket.onmessage = ({ data }) => {
          try {
            if (tool === 'browser') {
              const reply = JSON.parse(data);
              if (reply.id === 1) resolve(reply.result.tabs[0].id);
            } else {
              const size = new DataView(data).getUint32(0, true);
              if (size > 2 * 1024 * 1024) return failed();
              const frame = JSON.parse(new win.TextDecoder().decode(new Uint8Array(data, 4, size)));
              if (frame.type === 'row') {
                const { taskId, id, generation } = frame.row;
                resolve({ taskId, id, generation, privateOwner: !('owner' in frame.row) });
              }
            }
          } catch { failed(); }
        };
      });
    } finally {
      clearTimeout(timer);
      socket.close();
    }
  }, path, kind, proof);
}

module.exports = { probe, blankTab, scopedJson };
