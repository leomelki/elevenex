/**
 * Installed in the disposable component gallery by phone-chat.mjs. Use the
 * preview host to seed the transcript, then hold its portable API in memory.
 * No global fetch override, native clipboard, agent process or backend writes.
 */
export async function installChatCapture(demo) {
  const phone = document.querySelector('ex-phone-demo ex-phone');
  const connection = phone && window.ng.getComponent(phone).connection;
  if (!demo.fixture || connection?.machine()?.machineId !== 'phone-preview') throw Error('Expected the phone preview');
  const api = connection.api, scope = connection.state().scope.id;
  const target = { taskId: 11, sessionId: 101 };
  const initial = await api.sessionChatRead(scope, { ...target, requestId: window.crypto.randomUUID() });
  if (!initial.ok) throw Error(initial.error.message);
  const { items, state } = initial.value;
  const [prompt, answer] = items;
  const revision = 'b'.repeat(64), files = prompt.turnChanges.files;
  const ok = value => ({ ok: true, value });
  const denied = message => ({ ok: false, error: { code: 'invalid-response', message } });
  const accepted = ok({ accepted: true });
  const agent = {
    id: 'subagent:a', kind: 'agent', title: 'Review network errors', status: 'running', startedAt: null, detail: 'Checking timeouts.',
    agentId: 'child', inspectable: true, background: true, stoppable: true,
  };
  const running = { phase: 'running', canInterrupt: true, activePromptId: prompt.id };
  const idle = { phase: 'idle', canInterrupt: false, activePromptId: undefined, queueHeld: undefined };
  const models = [
    { id: 'gpt-6', label: 'GPT-6', reasoningEfforts: ['low', 'medium', 'high'], supportsFastMode: true },
    { id: 'swift', label: 'Swift', reasoningEfforts: [], supportsFastMode: false },
  ];
  const base = {
    ...state, dispatchingPrompts: [], models, model: models[0].id, reasoning: 'high', permissionMode: 'default',
    permissionModes: ['default', 'acceptEdits', 'bypassPermissions'], context: { limit: 128000, tokens: 20012, percentage: 16 },
    presets: [
      { id: 'daily', provider: 'codex', providerLabel: 'Codex', name: 'Daily', model: 'gpt-6', modelLabel: 'GPT-6', fast: false, reasoning: 'medium' },
      { id: 'review', provider: 'codex', providerLabel: 'Codex', name: 'Thorough review', model: 'gpt-6', modelLabel: 'GPT-6', fast: false, reasoning: 'high' },
    ],
  };
  const original = [
    { ...prompt, editable: true },
    { ...answer, kind: 'tool_use', id: 'tests', toolName: 'Bash', toolKind: 'bash', toolId: 'run', text: '',
      input: JSON.stringify({ command: 'pnpm test retry' }) },
    { ...answer, kind: 'tool_result', id: 'output', toolId: 'run', text: '34 tests passed in 6.2 seconds' },
    { ...answer, text: 'Retry network failures once. Keep the payment key for both attempts in [retry.ts](src/billing/retry.ts#L3C4).\n\n' +
        '~~~ts\nawait retryOnce(key, delay)\n~~~\n\n**34 tests passed.**' },
  ];
  const history = (start, count) => Array.from({ length: count }, (_, index) => {
    const n = start + index;
    return [
      { ...prompt, id: 'prompt-' + n, text: 'Check case ' + n + ' in the billing flow.', turnChanges: undefined },
      { ...answer, id: 'answer-' + n, text: 'Case ' + n + ' passed. The same key follows every attempt and the second request uses the expected delay.' },
    ];
  }).flat();
  let current = base, records = original, edge = null, push, sequence = 0, uploadError = false, changeError = false;
  const packet = () => ({ ...target, state: current, reset: true, items: records, events: [], before: edge, next: null,
    cursor: 'ff12dc03-6a53-4675-96cd-08444ee1dbfe:' + ++sequence + ':0' });
  const update = patch => {
    current = { ...current, ...patch };
    return push?.({ reset: false, items: [] });
  };
  const commands = [], uploads = [], clipboard = [];
  Object.defineProperty(window.navigator, 'clipboard', { configurable: true, value: {
    writeText: async text => { clipboard.push(text); },
  } });
  const originalStream = api.sessionChatStream;
  api.sessionChatStream = (scopeId, watch, receive) => {
    if (watch.sessionId !== target.sessionId) return originalStream(scopeId, watch, receive);
    if (scopeId !== scope || watch.taskId !== target.taskId) throw Error('Wrong preview target');
    let delivery = 0;
    const send = patch => receive({ scopeId, watchId: watch.watchId, ...target, type: 'page', delivery: ++delivery,
      page: { ...packet(), ...patch } });
    push = send;
    window.queueMicrotask(() => { if (push === send) void send(watch.after ? { reset: false, items: [] } : {}); });
    return { started: Promise.resolve(accepted), close() { if (push === send) push = undefined; } };
  };
  let revealEarlier;
  const read = api.sessionChatRead;
  api.sessionChatRead = async (id, input) => {
    if (input.sessionId !== target.sessionId) return read(id, input);
    if (!input.before) return ok(packet());
    await new Promise(resolve => { revealEarlier = resolve; });
    return ok({ ...packet(), items: history(1, 10), before: null, next: 'prompt-10' });
  };
  api.sessionChatMedia = async (_, { itemId, mediaId }) => {
    if (itemId !== 'a1' || mediaId !== '0') return denied('Unknown media');
    const card = document.createElement('canvas'), style = window.getComputedStyle(phone);
    card.width = 720;
    card.height = 380;
    const context = card.getContext('2d');
    context.fillStyle = style.getPropertyValue('--surface-sunken').trim();
    context.fillRect(0, 0, card.width, card.height);
    context.fillStyle = style.getPropertyValue('--ink').trim();
    context.font = '600 32px "Instrument Sans"';
    context.fillText('Payment attempts', 40, 62);
    context.font = '26px "Instrument Sans"';
    ['First attempt', 'After retry', 'Declined'].forEach((label, index) => {
      const y = 124 + index * 90;
      context.fillStyle = style.getPropertyValue('--ink').trim();
      context.fillText(label, 40, y);
      context.fillText(['25', '8', '1'][index], 628, y);
      context.fillStyle = style.getPropertyValue('--accent').trim();
      context.fillRect(40, y + 16, [630, 202, 25][index], 20);
    });
    return ok({ itemId, mediaId, source: card.toDataURL('image/png') });
  };
  api.sessionChatAgent = async (_, { agentId }) => ok({ agentId, status: 'completed', title: 'Review network errors',
    prompt: 'Check handling of network errors.', model: 'GPT-6', context: null, availability: 'available', message: '',
    items: [{ ...answer, text: 'Timeouts retry once. The request keeps the same key.' }], before: null });
  api.sessionChatPromptEdit = async () => ok({ ...target, itemId: 'p1', text: prompt.text, revision, laterPrompts: 2, keepsContext: true });
  api.sessionChatSlash = async (_, { provider }) => ok({ ...target, provider,
    items: [{ label: '/review', token: '$review', kind: 'skill', description: 'Review the current changes.' }] });
  api.sessionChatChanges = async (_, input) => changeError ? denied('This version changed. Reopen the turn.') :
    ok({ turnId: input.turnId, revision, offset: 0, nextOffset: null, files, total: files.length,
      content: input.path ? { path: input.path, nextOffset: null, lines: [
        { id: '1', kind: 'context', text: 'const key = requestKey(id);', oldNumber: 2, newNumber: 2 },
        { id: '2', kind: 'del', text: 'return charge(id, key);', oldNumber: 3 },
        { id: '3', kind: 'add', text: 'return retryNetwork(() => charge(id, key));', newNumber: 3 },
      ] } : null });
  api.sessionChatUpload = async (_, input) => {
    uploads.push(input.name);
    return uploadError ? denied('Upload refused.') : ok({ id: input.id, offset: input.size, path: 'pending/' + input.name });
  };
  api.sessionChatCommand = async (scopeId, input) => {
    if (scopeId !== scope || input.sessionId !== target.sessionId || input.taskId !== target.taskId) throw Error('Unexpected chat write');
    const action = input.action, queue = current.queue;
    commands.push(action);
    switch (action.type) {
      case 'reorder-queue': await update({ queue: action.ids.map(id => queue.find(message => message.id === id)) }); break;
      case 'cancel-queued': case 'steer-queued': await update({ queue: queue.filter(row => row.id !== action.id) }); break;
      case 'answer': await update({ question: null }); break;
      case 'stop': await update({ ...idle, queueHeld: 'stopped' }); break;
      case 'resume-queue': await update({ ...running, queueHeld: undefined, queue: queue.slice(1) }); break;
      case 'send':
        if (action.queue) await update({ queue: [...queue, { id: input.deliveryId, text: action.text }] });
        else {
          const item = { ...prompt, id: 'sent-' + sequence, text: action.text, turnChanges: undefined };
          records = [...records, item];
          await push?.({ reset: false, items: [], events: [{ type: 'item', item }] });
        }
        break;
      case 'seen': break;
      default: throw Error('Unplanned capture command ' + action.type);
    }
    return accepted;
  };
  demo.chatScene = async ({ name, data }) => {
    if (name === 'earlier') { revealEarlier(); return; }
    if (name === 'status') return { commands, uploads, clipboard };
    if (name === 'state') return update(data);
    if (name === 'uploadError') { uploadError = data; return; }
    if (name === 'changeError') { changeError = data; return; }
    if (name === 'delta') {
      records = records.map(record => record.id !== 'a1' ? record : { ...record, text: record.text + data });
      return push({ reset: false, items: [], events: [{ type: 'delta', id: 'a1', text: data }] });
    }
    current = base;
    records = original;
    edge = null;
    if (name === 'history') {
      current = { ...base, ...running };
      edge = 'prompt-11';
      records = [...history(11, 12), ...original];
    } else if (name === 'media') {
      records = [prompt, { ...answer, text: 'Eight payments recovered on the second attempt.',
        media: [{ id: '0', inline: true, caption: 'Retry outcomes', path: 'report.png', kind: 'image' }] }];
    } else if (name === 'work') {
      current = { ...base, ...running, work: { totalRunning: 1, running: [agent], recent: [] }, nativeAgentInspection: true };
    } else if (name === 'queue') {
      current = { ...base, ...running, queue: [
        { id: 'one', text: 'Update the tests for timeouts.' }, { id: 'two', text: 'Check the retry delay.' },
      ] };
    } else if (name === 'empty') {
      current = { ...base, providerLocked: false, providers: [...base.providers, { id: 'claude', label: 'Claude Code' }] };
      records = [];
    } else if (name !== 'start') throw Error('Unknown chat scene ' + name);
    return push({});
  };
}
