import { z } from 'zod';

const response = z.object({
  status: z.literal('completed'),
  error: z.null().optional(),
  model: z.string(),
  output: z.array(
    z.discriminatedUnion('type', [
      z.object({ type: z.literal('reasoning') }),
      z.object({
        type: z.literal('message'),
        role: z.literal('assistant'),
        status: z.literal('completed'),
        phase: z.enum(['commentary', 'final_answer']).nullish(),
        content: z.array(
          z.object({ type: z.literal('output_text'), text: z.string() }),
        ),
      }),
    ]),
  ),
});

async function readAnswer(reply: Response, model: string, signal: AbortSignal) {
  if (!reply.ok || !reply.body || signal.aborted) {
    void reply.body?.cancel().catch(() => undefined);
    throw new Error('OpenAI request failed.');
  }
  const reader = reply.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  const cancel = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener('abort', cancel, { once: true });
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 512 * 1024) {
        cancel();
        throw new Error('OpenAI response too large.');
      }
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
  signal.throwIfAborted();
  const result = response.parse(
    JSON.parse(Buffer.concat(chunks).toString('utf8')),
  );
  // An API alias can resolve to its dated snapshot. Reject a different model.
  if (
    result.model !== model &&
    !(
      result.model.startsWith(model) &&
      /^-\d{4}-\d{2}-\d{2}$/.test(result.model.slice(model.length))
    )
  )
    throw new Error('Unexpected OpenAI model.');
  const text = result.output
    .flatMap((item) =>
      item.type === 'message' && item.phase !== 'commentary'
        ? item.content.map((part) => part.text)
        : [],
    )
    .join('\n')
    .trim();
  if (!text || text.length > 64000)
    throw new Error('No complete OpenAI answer.');
  return text;
}

/** Consume the backend-only key once at startup, before child sessions launch.
 * The closure keeps it out of Lead data, generated context and child envs. */
export function configureSideOpenAI() {
  const key = process.env.ELEVENEX_SIDE_OPENAI_API_KEY?.trim();
  delete process.env.ELEVENEX_SIDE_OPENAI_API_KEY;
  if (!key || !/^[!-~]{1,2048}$/.test(key)) return;
  return async (
    model: string,
    instructions: string,
    input: string,
    signal: AbortSignal,
  ) => {
    signal.throwIfAborted();
    const reply = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      signal,
      headers: {
        Authorization: 'Bearer ' + key,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        instructions,
        input,
        tools: [],
        tool_choice: 'none',
        store: false,
        max_output_tokens: 4096,
      }),
    });
    return readAnswer(reply, model, signal);
  };
}
