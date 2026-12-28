// Speaks the protocol of apps/browser-host without a browser. What it does is
// what the code it is given says, so that tests can bring about any situation.
const { appendFileSync } = require('node:fs');
const { join } = require('node:path');

const heard = [], running = new Map(), open = new Set(), viewers = new Map(), questions = new Map();
let data, rest = Buffer.alloc(0), asked = 0;

function frame(kind, body) {
  const head = Buffer.alloc(5);
  head.writeUInt32BE(1 + body.length); head[4] = kind;
  process.stdout.write(Buffer.concat([head, body]));
}
const say = message => frame(0, Buffer.from(JSON.stringify(message)));
const toViewer = (kind, viewer, body) => { const head = Buffer.alloc(4); head.writeUInt32BE(viewer); frame(kind, Buffer.concat([head, body])); };
const result = (value, more) => ({ sandboxId: 'box', value, logs: [], images: [], ...more });
const use = task => { if (!open.has(task)) { open.add(task); say({ task, open: true }); } };
const note = text => appendFileSync(join(data, 'journal'), text + '\n');

const orders = {
  start(order) {
    data = order.data;
    note('start ' + JSON.stringify(order.ownPorts));
    say({ ready: process.versions.node });
  },
  state({ id, task, ports }) { use(task); say({ id, ok: { taskId: task, ports } }); },
  async run({ id, task, session, code, timeoutMs }) {
    use(task);
    const [word, ...words] = code.split(' ');
    if (word === 'refuse') { say({ id, error: { code: 'browser-unavailable', message: 'Chromium is missing.' } }); return; }
    say({ began: id });
    if (word === 'say') say({ id, ok: result(words.join(' ')) });
    else if (word === 'heard') say({ id, ok: result(heard) });
    else if (word === 'hang') running.set(id, () => say({ id, ok: result(null, { error: { message: 'cancelled', outcomeUnknown: true } }) }));
    else if (word === 'crash') process.exit(3);
    else if (word === 'garbage') process.stdout.write(Buffer.from([255, 255, 255, 255, 0]));
    else if (word === 'close') { open.delete(task); say({ id, ok: result(null) }); say({ task, open: false }); }
    else if (word === 'may') {
      questions.set(++asked, answer => say({ id, ok: result(answer) }));
      say({ ask: asked, task, session: Number(words[0]) });
    } else if (word === 'request') {
      const request = { id: words[0], sessionId: session, tabId: 't', kind: 'action', message: 'Please', status: 'pending', expiresAt: Date.now() + 60000 };
      say({ id, ok: result(null, { requests: [request] }) });
      setTimeout(() => say({ task, requests: [{ ...request, status: 'completed' }] }), 50);
    } else say({ id, error: { code: 'browser-failed', message: 'Unknown word' } });
    void timeoutMs;
  },
  reset({ id }) { say({ id, ok: result(null) }); },
  view({ id, task, ports, viewer }) { use(task); viewers.set(viewer, { task, drained: 0 }); say({ id, ok: null }); toViewer(1, viewer, Buffer.from('ports ' + ports)); },
  ports({ task, ports }) { for (const [viewer, known] of viewers) if (known.task === task) toViewer(1, viewer, Buffer.from('ports ' + ports)); },
  close({ id, task }) { open.delete(task); say({ task, open: false }); note('close ' + task); say({ id, ok: null }); },
  cancel({ id }) { running.get(id)?.(); running.delete(id); },
  leave({ viewer }) { viewers.delete(viewer); },
  drained({ viewer, bytes }) { const known = viewers.get(viewer); if (known) known.drained += bytes; },
  answer({ ask, open }) { questions.get(ask)(open); },
};

process.stdin.on('data', chunk => {
  rest = Buffer.concat([rest, chunk]);
  while (rest.length >= 4 && rest.length >= 4 + rest.readUInt32BE()) {
    const end = 4 + rest.readUInt32BE(), kind = rest[4], body = rest.subarray(5, end);
    rest = rest.subarray(end);
    if (kind === 0) {
      const order = JSON.parse(body.toString());
      heard.push(order.do + (order.task ? ' ' + order.task : ''));
      void orders[order.do](order);
    } else {
      const viewer = body.readUInt32BE(), text = body.toString('utf8', 4), known = viewers.get(viewer);
      if (text === 'end') say({ ended: viewer });
      else if (text === 'drained') toViewer(1, viewer, Buffer.from('drained ' + known.drained));
      else if (text.startsWith('flood')) for (let index = 0; index < Number(text.split(' ')[1]); index++) toViewer(2, viewer, Buffer.alloc(1024 * 1024, index));
      else toViewer(1, viewer, Buffer.from('echo ' + text));
    }
  }
});
process.on('SIGTERM', () => {});
process.stdin.on('end', () => { note('end'); process.exit(0); });
