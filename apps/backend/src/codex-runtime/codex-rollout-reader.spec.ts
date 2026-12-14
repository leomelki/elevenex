import { constants } from 'node:buffer';
import { Readable } from 'node:stream';
import {
  copyCodexHistory,
  parseCodexRecord,
  readCodexRecords,
} from './codex-rollout-reader.js';
import { record } from './codex-subagents.js';

describe('Codex rollout records', () => {
  it('reads past the single-string limit without a giant file or input allocation', async () => {
    // Reuse a single padded record. Only the small parsed objects should survive.
    const chunk = Buffer.from('{"ordinal":1}'.padEnd(64 * 1024 - 1) + '\n');
    const count = Math.floor(constants.MAX_STRING_LENGTH / chunk.length) + 1;
    function* rollout() {
      for (let i = 0; i < count; i++) yield chunk;
      yield Buffer.from('{"type":"last"}');
    }

    const { bytes, records } = await readCodexRecords(Readable.from(rollout()));
    expect(bytes).toBeGreaterThan(constants.MAX_STRING_LENGTH);
    expect(records).toHaveLength(count + 1);
    expect(records.at(-1)).toEqual({ type: 'last' });
  });

  it('counts exact bytes across split UTF-8, blank lines, malformed rows and an unterminated tail', async () => {
    const content = Buffer.from(
      '{"text":"🌍"}\r\n  \r\n{bad}\n{"text":"café"}',
    );
    function* split() {
      for (let index = 0; index < content.length; index++)
        yield content.subarray(index, index + 1);
    }
    const { bytes, records } = await readCodexRecords(Readable.from(split()));
    expect(bytes).toBe(content.length);
    expect(records).toMatchObject([
      { text: '🌍' },
      { type: 'parse_error' },
      { text: 'café' },
    ]);
  });

  it('propagates read failures instead of serving a truncated history', async () => {
    function* broken() {
      yield Buffer.from('{"type":"first"}\n');
      throw new Error('read failed');
    }
    await expect(readCodexRecords(Readable.from(broken()))).rejects.toThrow(
      'read failed',
    );
  });

  it.each(['structured_content', 'structuredContent'])(
    'preserves duplicate and distinct MCP %s results, serialization and caller edits',
    (key) => {
      const data = { rows: ['é'.repeat(8192)] };
      const content = [
        { type: 'text', text: JSON.stringify(data), meta: { index: 1 } },
      ];
      const read = (structured: unknown) => {
        const result = { content, [key]: structured, isError: false };
        const line = JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            item: { type: 'McpToolCall', result },
          },
        });
        const entry = parseCodexRecord(line);
        const receipt = record(record(record(entry.payload).item).result);
        return { receipt, line, entry };
      };
      const { receipt, line, entry } = read(data);
      const [copy] = copyCodexHistory([
        {
          kind: 'tool_result',
          id: 'tool',
          timestamp: '2026-12-01T10:00:00Z',
          content: content[0].text,
          providerToolResult: receipt,
        },
      ]);
      const independent = record(copy.providerToolResult);
      expect(copy.content).toBe(content[0].text);
      expect(JSON.stringify(independent)).toEqual(
        JSON.stringify({
          content,
          [key]: data,
          isError: false,
        }),
      );
      record(independent[key]).changed = true;
      const block = record(
        Array.isArray(independent.content) ? independent.content[0] : null,
      );
      record(block.meta).index = 2;
      block.text = 'Changed by the other reader';
      expect(JSON.stringify(entry)).toBe(line);
      expect(receipt[key]).toEqual(data);
      record(receipt[key]).edited = true;
      expect(record(receipt[key]).edited).toBe(true);
      expect(record(independent[key]).edited).toBeUndefined();
      const other = read(data).receipt;
      other[key] = null;
      expect(other[key]).toBeNull();
      expect(read({ different: true }).receipt[key]).toEqual({
        different: true,
      });
    },
  );
});
