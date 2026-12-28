// Loaded by Pi. Gives the agent the engine's tools and a way to ask questions.
// Pi has no MCP client, so this is one, reduced to what the engine's server needs.

const url = process.env.ELEVENEX_PI_URL;
const token = process.env.ELEVENEX_PI_TOKEN;
// Commands the agent runs inherit this environment. The token is not for them.
delete process.env.ELEVENEX_PI_URL;
delete process.env.ELEVENEX_PI_TOKEN;

const headers = {
  authorization: `Bearer ${token}`,
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
};
let lastId = 0;

async function post(message, signal) {
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', ...message }),
    signal,
    // Some tools wait for other agents. Bun would give up after five minutes.
    timeout: false,
  });
  const session = response.headers.get('mcp-session-id');
  if (session) headers['mcp-session-id'] = session;
  if (!response.ok) throw new Error(`Elevenex tools answered with status ${response.status}.`);
  return response;
}

async function call(method, params, signal) {
  const id = ++lastId;
  const cancel = () => {
    const params = { requestId: id };
    post({ method: 'notifications/cancelled', params }).catch(() => {});
  };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    const response = await post({ id, method, params }, signal);
    const streamed = response.headers.get('content-type')?.includes('text/event-stream');
    const reply = streamed ? await fromEvents(response, id) : await response.json();
    if (reply.error) throw new Error(reply.error.message);
    return reply.result;
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
}

async function fromEvents(response, id) {
  const decoder = new TextDecoder();
  let text = '';
  for await (const chunk of response.body) {
    text += decoder.decode(chunk, { stream: true });
    const events = text.split(/\r?\n\r?\n/);
    text = events.pop();
    for (const event of events) {
      const lines = event.split(/\r?\n/).filter((line) => line.startsWith('data:'));
      if (!lines.length) continue;
      const message = JSON.parse(lines.map((line) => line.slice(5)).join('\n'));
      if (message.id === id) return message;
    }
  }
  throw new Error('Elevenex tools closed the connection before answering.');
}

async function registerTools(pi) {
  const signal = AbortSignal.timeout(20_000);
  const client = { name: 'elevenex-pi', version: '1' };
  const hello = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: client };
  const { protocolVersion } = await call('initialize', hello, signal);
  headers['mcp-protocol-version'] = protocolVersion;
  await post({ method: 'notifications/initialized' }, signal);
  let cursor;
  do {
    const page = await call('tools/list', cursor ? { cursor } : {}, signal);
    for (const tool of page.tools) {
      pi.registerTool({
        name: `mcp__elevenex__${tool.name}`,
        label: tool.title ?? tool.name,
        description: tool.description ?? tool.name,
        parameters: tool.inputSchema,
        execute: async (_id, args, signal) => {
          const result = await call('tools/call', { name: tool.name, arguments: args }, signal);
          const text = result.content.map((part) => part.text ?? '').join('\n');
          if (result.isError) throw new Error(text);
          return { content: result.content, details: result.structuredContent };
        },
      });
    }
    cursor = page.nextCursor;
  } while (cursor);
}

const text = { type: 'string' };
const choice = { type: 'object', properties: { label: text, description: text } };
const question = {
  type: 'object',
  properties: {
    question: text,
    multiSelect: { type: 'boolean' },
    options: { type: 'array', items: { ...choice, required: ['label'] }, maxItems: 12 },
  },
  required: ['question', 'options'],
};
const askTool = {
  name: 'AskUserQuestion',
  label: 'Question',
  description:
    'Ask the user up to four questions and wait for the answers. Use it only when you ' +
    'cannot continue without a decision that is theirs. They can always answer in their own words.',
  parameters: {
    type: 'object',
    properties: { questions: { type: 'array', items: question, minItems: 1, maxItems: 4 } },
    required: ['questions'],
  },
  // The engine recognizes this title and shows its own form instead of a text field.
  execute: async (id, args, signal, _update, ctx) => {
    const request = JSON.stringify({ callId: id, questions: args.questions });
    const answer = await ctx.ui.input('elevenex:questions', request, { signal });
    const text = answer ?? 'The user dismissed the questions without answering.';
    return { content: [{ type: 'text', text }] };
  },
};

export default function elevenex(pi) {
  pi.registerTool(askTool);
  pi.on('session_start', async (_event, ctx) => {
    let status = 'ready';
    try {
      if (url) await registerTools(pi);
    } catch (error) {
      status = `error: ${error.message}`;
    }
    // Extensions cannot write to stdout. A status line is how they reach the host.
    ctx.ui.setStatus('elevenex', status);
  });
}
