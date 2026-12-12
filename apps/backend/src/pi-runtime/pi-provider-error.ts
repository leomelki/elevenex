/**
 * Pi forwards provider failures verbatim, e.g.
 * `OpenAI API error (400): {"type":"invalid_request_error","message":"…"}`.
 * Keep the provider/status prefix and replace a JSON body with its readable
 * message. Unrecognized shapes are returned unchanged.
 */
export function readablePiProviderError(raw: string): string {
  const text = raw.trim();
  const start = text.indexOf('{');
  if (start < 0 || text.length - start > 64_000 || !text.endsWith('}')) return raw;
  let body: unknown;
  try {
    body = JSON.parse(text.slice(start));
  } catch {
    return raw;
  }
  const detail = providerMessage(body);
  if (!detail) return raw;
  const prefix = text.slice(0, start).trim().replace(/:$/, '').trim();
  return prefix ? `${prefix}: ${detail}` : detail;
}

function providerMessage(body: unknown): string | undefined {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return;
  const record = body as Record<string, unknown>;
  if (typeof record.message === 'string' && record.message.trim())
    return record.message.trim();
  // OpenAI and Anthropic wrap the detail as `{ "error": { "message": … } }`.
  const nested = record.error;
  if (nested && typeof nested === 'object' && 'message' in nested && typeof nested.message === 'string')
    return nested.message.trim() || undefined;
}
