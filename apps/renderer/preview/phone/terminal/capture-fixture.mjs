/** Executed by the capture driver's development-only component adapter, in the preview document.
 * No host, real clipboard or production entry imports this module. */
export function installTerminalCapture(phone) {
  if (!document.querySelector('ex-phone-demo') || !phone.connection.machine()?.machineId.startsWith('phone-preview')) {
    throw new Error('Only install in the disposable phone preview.');
  }
  const engine = phone.connection.engine;
  const encoder = new window.TextEncoder();
  const id = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
  const terminal = (n, fields = {}) => ({
    id: n, terminalId: n, generation: id(n), title: 'Shell', taskId: 11,
    cwd: '/work/atlas', currentCwd: '/work/atlas/packages/billing', activity: null, command: null, status: 'idle',
    exitCode: null, canRerun: false, integration: 'active', services: [], agent: null, unread: false, alive: true, ...fields,
  });
  const conversation = { handle: id(109), sessionId: 101, keyboard: 'agent', shared: false, state: 'asking',
    proposal: 'pnpm test --filter billing\npnpm run check', detail: null };
  const rows = [
    terminal(1, { id: 1798752407, terminalId: 1798752407, title: 'Billing', command: 'pnpm test', exitCode: 0 }),
    terminal(2, { title: 'Preview', activity: 'pnpm dev', status: 'serving', unread: true,
      services: [{ host: '127.0.0.1', port: 4200, protocol: 'http', path: '/' }] }),
    terminal(3, { title: 'Type check', command: 'pnpm check', status: 'failed', alive: false, exitCode: 2, canRerun: true }),
    terminal(4, { title: 'Test billing', command: conversation.proposal, status: 'starting', alive: false, agent: conversation }),
  ];
  const scripts = [
    { name: 'test', command: 'pnpm test' }, { name: 'dev', command: 'pnpm dev' },
    { name: 'check', command: 'pnpm check' }, { name: 'build', command: 'pnpm build' },
  ];
  const prompt = '\x1b[36m~/atlas/billing\x1b[0m $ ';
  const defaults = [
    prompt + 'pnpm test\r\n\r\n' +
    '\x1b[32m✓\x1b[0m retry.test.ts \x1b[90m(12)\x1b[0m\r\n\x1b[32m✓\x1b[0m payments.test.ts \x1b[90m(22)\x1b[0m\r\n\r\n' +
    '\x1b[1m34 tests passed\x1b[0m\r\n\x1b[90m6.2 seconds\x1b[0m\r\n\r\n' + prompt,
    prompt + 'pnpm dev\r\n\x1b[32mReady on port 4200\x1b[0m\r\n',
    prompt + 'pnpm check\r\n\x1b[31merror\x1b[0m Missing field retryCount\r\n',
  ];
  const state = window.terminalPreview = {
    views: [], inputs: [], messages: [], writes: [], copied: '', closed: 0, dropReceipt: false, after: 0,
    row: rows[0], context: '34 tests passed\n6.2 seconds', failList: false, closeFailure: null,
  };
  Object.defineProperty(window.navigator, 'clipboard', { configurable: true, value: {
    readText: async () => 'printf "ready"\npnpm test',
    writeText: async value => { state.copied = value; },
  } });
  let next = 10;
  const prior = engine.request.bind(engine);
  const scope = target => target.scopeId === phone.connection.state().scope?.id && target.taskId === 11;
  engine.request = async (target, resource, decode, options) => {
    if (resource.kind !== 'terminals') return prior(target, resource, decode, options);
    if (!scope(target) || options.signal.aborted) throw new Error('Unexpected terminal scope.');
    const { body, terminalId } = resource;
    if (resource.part === 'context') {
      if (!rows.some(row => row.id === terminalId && row.generation === resource.generation)) throw new Error('Stale context.');
      return { ok: true, value: decode({ text: state.context }) };
    }
    if (!body) {
      if (state.failList) return { ok: false, error: { code: 'unavailable', message: 'Couldn’t read these terminals.' } };
      return { ok: true, value: decode({ terminals: rows, scripts, limit: 8, windowsBuild: null }) };
    }
    state.writes.push(resource);
    if (!terminalId) {
      const row = terminal(++next, body.script ? { title: body.script, command: 'pnpm ' + body.script, status: 'running' } : {});
      rows.push(row);
      return { ok: true, value: decode(row) };
    }
    const row = rows.find(row => row.id === terminalId);
    if (!row || row.generation !== body.generation) throw new Error('Wrong generation.');
    let answer = { accepted: true };
    switch (body.type) {
      case 'close':
        if (state.closeFailure === 'unsupported') {
          return { ok: false, error: { code: 'http', status: 400, message: 'Invalid request.' } };
        }
        if (state.closeFailure === 'restart') {
          // A second failed run can look identical except for its generation.
          rows[rows.indexOf(row)] = { ...row, generation: id(++next) };
          return { ok: false, error: { code: 'http', status: 409, reason: 'stale-terminal', message: 'Restarted.' } };
        }
        rows.splice(rows.indexOf(row), 1);
        return { ok: true, value: decode(answer) };
      case 'share':
        row.agent = { ...conversation, handle: id(++next), shared: true, sessionId: body.sessionId,
          keyboard: body.typing ? 'agent' : 'person', proposal: null, state: 'running' };
        answer = { handle: row.agent.handle };
        break;
      case 'unshare': row.agent = null; break;
      case 'take-keyboard': row.agent.keyboard = 'person'; break;
      case 'hand-back': row.agent.keyboard = 'agent'; break;
      case 'interrupt': row.status = 'idle'; break;
      case 'decide':
        row.agent.state = body.allow ? 'running' : 'declined';
        row.status = body.allow ? 'running' : 'exited';
        row.agent.proposal = null;
        row.alive = body.allow;
        break;
      case 'rerun':
        Object.assign(row, { generation: id(++next), alive: true, canRerun: false, status: 'running', exitCode: null });
        answer = row;
        break;
    }
    if (state.row === row) state.update?.();
    return { ok: true, value: decode(answer) };
  };

  engine.viewer = (target, view, signal) => {
    if (!scope(target) || view.kind !== 'terminal' || signal.aborted) throw new Error('Wrong viewer.');
    const row = rows.find(row => row.id === view.terminalId && row.generation === view.generation);
    if (!row) throw new Error('Wrong program.');
    state.row = row;
    state.views.push(view);
    const socket = new window.EventTarget();
    // Replay the computer's grid until the phone's first resize is acknowledged.
    let size = { cols: 120, rows: 40 };
    let at = view.after;
    const frame = (header, data = '') => {
      if (signal.aborted) return;
      const json = encoder.encode(JSON.stringify(header)), text = encoder.encode(data);
      const frame = new window.Uint8Array(4 + json.length + text.length);
      new window.DataView(frame.buffer).setUint32(0, json.length, true);
      frame.set(json, 4);
      frame.set(text, 4 + json.length);
      socket.dispatchEvent(new window.MessageEvent('message', { data: frame.buffer }));
    };
    const print = (text = '') => {
      frame({ type: 'output', at, size, commands: [], prompt: null }, text);
      at += encoder.encode(text).length;
      state.after = at;
    };
    const control = writable => frame({ type: 'control', writable });
    const update = () => {
      control(row.alive && row.agent?.keyboard !== 'agent');
      frame({ type: 'row', row });
    };
    Object.assign(state, { print, control, update, snapshot: text => frame({ type: 'snapshot', at, size }, text),
      disconnect: () => socket.dispatchEvent(new window.CloseEvent('close')) });
    socket.readyState = 1;
    socket.bufferedAmount = 0;
    socket.send = json => {
      const msg = JSON.parse(json);
      state.messages.push(msg);
      if (msg.type === 'input') {
        state.inputs.push(msg.data);
        if (!state.dropReceipt) window.queueMicrotask(() => {
          frame({ type: 'accepted', sequence: msg.sequence });
          if (msg.data === '\r') print('\r\n' + prompt);
          else if (msg.data.startsWith('\x1b[200~')) print(msg.data.slice(6, -6).replaceAll('\r', '\r\n'));
          else if (!msg.data.startsWith('\x1b')) print(msg.data.replaceAll('\r', '\r\n'));
        });
      }
      if (msg.type === 'resize') { size = msg.size; window.queueMicrotask(() => print()); }
      if (msg.type === 'focus') control(true);
    };
    signal.addEventListener('abort', () => { state.closed++; socket.readyState = 3; }, { once: true });
    window.queueMicrotask(() => {
      update();
      if (!at) print(defaults[row.generation === id(1) ? 0 : row.id - 1] ?? prompt);
    });
    return socket;
  };
}
