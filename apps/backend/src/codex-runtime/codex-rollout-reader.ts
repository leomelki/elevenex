import { randomUUID } from 'node:crypto';
import type { ClaudeTranscriptItem } from '../claude-runtime/claude-runtime.types.js';
import { record } from './codex-subagents.js';

type JsonRecord = Record<string, unknown>;

function structuredKey(result: JsonRecord) {
  return Object.hasOwn(result, 'structuredContent')
    ? 'structuredContent'
    : 'structured_content';
}

// On long Leads the same MCP response can account for most of the rollout
// twice, as text and as an object. Only defer a large, exact JSON duplicate.
// The raw receipt must still serialize in the same order and remain mutable.
function deferDuplicateResult(entry: JsonRecord): void {
  if (entry.type !== 'event_msg') return;
  const payload = record(entry.payload);
  if (payload.type !== 'item_completed') return;
  const item = record(payload.item);
  if (item.type !== 'McpToolCall') return;
  const result = record(item.result);
  if (!Array.isArray(result.content) || result.content.length !== 1) return;
  const block = record(result.content[0]);
  const text = block.text;
  if (block.type !== 'text' || typeof text !== 'string' || text.length < 4096)
    return;
  const key = structuredKey(result);
  const data = result[key];
  if (!data || typeof data !== 'object') return;
  try {
    if (JSON.stringify(data) !== text) return;
  } catch {
    // Extremely deep JSON can be readable but exceed the encoder's stack.
    return;
  }
  // The descriptor may be shared by two independent readers, so install the
  // parsed object on the receiver, never on a captured source receipt.
  function save(this: JsonRecord, value: unknown) {
    Object.defineProperty(this, key, {
      value,
      writable: true,
      configurable: true,
      enumerable: true,
    });
  }
  Object.defineProperty(result, key, {
    configurable: true,
    enumerable: true,
    get(this: JsonRecord) {
      const value: unknown = JSON.parse(text);
      save.call(this, value);
      return value;
    },
    set: save,
  });
}

/** structuredClone on a whole oversized history would materialize every
 * deferred receipt and serialize a second copy of every large text block.
 * Clone mutable data per row and share only immutable strings. */
export function copyCodexHistory(history: ClaudeTranscriptItem[]) {
  return history.map((row) => {
    if (row.kind !== 'tool_result') return structuredClone(row);
    const { content, providerToolResult, ...other } = row;
    const result = record(providerToolResult);
    const key = structuredKey(result);
    const fields = Object.getOwnPropertyDescriptors(result);
    if (!fields[key]?.get || !Array.isArray(result.content))
      return structuredClone(row);
    const block = record(result.content[0]);
    for (const [name, descriptor] of Object.entries(fields)) {
      if (name === key) continue;
      descriptor.value =
        name === 'content'
          ? [{ ...structuredClone({ ...block, text: null }), text: block.text }]
          : structuredClone(result[name]);
    }
    return {
      ...structuredClone(other),
      content,
      providerToolResult: Object.defineProperties({}, fields),
    };
  });
}

export function parseCodexRecord(line: string): JsonRecord {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    // A rollout can end in a partially written line. Preserve its ordinal.
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return { type: 'parse_error', id: randomUUID() };
  const entry = record(value);
  deferDuplicateResult(entry);
  return entry;
}

/** Split on the LF byte before decoding. A session can exceed V8's maximum
 * string length even though every individual record is small. A fork's
 * boundary is also measured in bytes, including CRLF and blank lines. */
export async function readCodexRecords(input: AsyncIterable<Buffer>) {
  const records: JsonRecord[] = [];
  const fragments: Buffer[] = [];
  let bytes = 0;
  const accept = (part: Buffer) => {
    const line = fragments.length
      ? Buffer.concat([...fragments, part]).toString('utf8')
      : part.toString('utf8');
    fragments.length = 0;
    if (line.trim()) records.push(parseCodexRecord(line));
  };
  for await (const chunk of input) {
    bytes += chunk.length;
    let start = 0;
    for (
      let end = chunk.indexOf(10);
      end !== -1;
      end = chunk.indexOf(10, start)
    ) {
      accept(chunk.subarray(start, end));
      start = end + 1;
    }
    if (start < chunk.length) fragments.push(chunk.subarray(start));
  }
  if (fragments.length) accept(Buffer.alloc(0));
  return { records, bytes };
}
