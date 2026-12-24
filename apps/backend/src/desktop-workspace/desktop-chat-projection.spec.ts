import type { AgentTranscriptItem } from '../agent-runtime/agent-runtime.types.js';
import { canonicalizeAgentTool } from '../agent-runtime/agent-tool-normalization.js';
import { codexAgentMessage } from '../codex-runtime/codex-agent-message.js';
import { chatItem } from './desktop-chat-projection.js';
import { ChatHistoryIndex, chatWindow } from './desktop-chat-window.js';

const command: AgentTranscriptItem = {
  id: 'command', kind: 'tool_use', timestamp: '2026-11-01T12:00:00Z',
  toolKind: 'bash', toolInput: { command: 'pnpm test', cwd: '/repo' },
};
const result = (providerToolResult: unknown): AgentTranscriptItem => ({
  id: 'result', kind: 'tool_result', timestamp: command.timestamp,
  content: 'test output', providerToolResult,
});

describe('desktop command facts', () => {
  it.each([
    'rg missing src', 'grep -q pattern file', 'git grep missing', 'diff a b', 'git diff --quiet',
    "/usr/bin/grep -E 'missing|absent' /dev/null", 'rg "(foo|bar)" src', 'git diff --cached --exit-code',
    'cmp -s a b', 'command -v missing_tool', 'pgrep -x missing', 'test -f optional',
    '[ -d "optional directory" ]', '[[ -e optional ]]', 'git merge-base --is-ancestor HEAD main',
  ])(
    'retains a normal negative result from %s across native and text receipts', script => {
      const call = { ...command, toolInput: { command: script } };
      for (const raw of [
        result({ exit_code: 1 }),
        result({ exit_code: '1' }),
        { ...result({ exitCode: 1 }), isError: true },
        { ...result(undefined), content: 'Exit code: 1\r\n', isError: true },
        { ...result(undefined), content: '\nCommand exited with code 1', isError: true },
      ]) {
        expect(chatItem(raw, call)).toMatchObject({ error: false, execution: { exitCode: 1, expectedExit: true } });
      }
    },
  );

  it.each([
    'pnpm test', 'rg pattern | npm test', 'grep a b && false', 'rg a; exit 1',
    'test -f missing || npm test', 'command -v node && pnpm test', 'cmp a b > missing/output',
    'git diff -- --quiet', 'git diff --check', 'grep "unterminated', 'test -f x\nfalse',
    'npm test; Get-Content *.log -ErrorAction SilentlyContinue',
    'Get-Content a; Get-Content *.log', 'Get-Content a; Get-Content $(exit 1)/* -ErrorAction SilentlyContinue',
  ])('does not infer success from partial output of %s', script => {
    expect(chatItem(result({ exitCode: 1 }), { ...command, toolInput: { command: script } }).error).toBe(true);
  });

  it('preserves search errors, interruptions and missing evidence', () => {
    const call = { ...command, toolInput: { command: 'rg test' } };
    for (const facts of [{ exitCode: 2 }, { exitCode: 1, interrupted: true }, { exitCode: 0 },
      { exitCode: 1, stderr: 'Permission denied' }, { exitCode: 1, error: 'Timed out' }, {}])
      expect(chatItem({ ...result(facts), isError: true }, call).error).toBe(true);
    expect(chatItem({ ...result(undefined), content: 'Exit code: 1\n' }, command).error).toBe(false);
  });

  it('only treats an optional wildcard read as expected when it has output', () => {
    const call = { ...command, toolKind: 'read' as const, toolInput: {
      command: 'Get-Content engine.log; Get-Content build-*/log -ErrorAction SilentlyContinue',
    } };
    for (const content of ['', 'Exit code: 1\r\n', 'Command exited with code 1'])
      expect(chatItem({ ...result({ exitCode: 1 }), content, isError: true }, call).error).toBe(true);
    expect(chatItem(result({ exitCode: 1 }), call).error).toBe(false);
    expect(chatItem(result({ exitCode: 2 }), { ...call, toolKind: 'mcp' })).toMatchObject({ error: false });
  });

  it('retains reported exit and workspace separately from readable output', () => {
    const value = chatItem(result({ exit_code: -1, private: 'discard' }), command);
    expect(value.text).toBe('test output');
    expect(value.execution).toEqual({ exitCode: -1, cwd: '/repo', outputIsText: true });
    expect(value.error).toBe(true);
    expect(chatItem(command).execution).toEqual({ cwd: '/repo' });
  });

  it('marks an interrupted command as unsuccessful without changing legacy data', () => {
    const raw = result({ interrupted: true, exitCode: 0 });
    expect(chatItem(raw, command)).toMatchObject({
      error: true, execution: { interrupted: true, exitCode: 0 },
    });
    expect(raw.isError).toBeUndefined();
  });

  it('keeps absent facts unknown and drops malformed or unrelated metadata', () => {
    const withoutCwd = { ...command, toolInput: { command: 'pnpm test' } };
    expect(chatItem(result(undefined), withoutCwd).execution).toEqual({ outputIsText: true });
    expect(chatItem(result({ exitCode: NaN, interrupted: 'false', cwd: 'x'.repeat(4001) }), withoutCwd).execution).toEqual({ outputIsText: true });
    expect(chatItem(result({ exitCode: 0 }), { ...command, toolKind: 'mcp', toolInput: {} }).execution).toBeUndefined();
  });

  it('distinguishes Linux command output from a provider receipt even without a native exit code', () => {
    const text = '{"output":"failed","interrupted":true,"exitCode":2}';
    const call = { ...command, ...canonicalizeAgentTool('Bash', { command: ['/bin/bash', '-lc', 'cat report.json'] }) };
    const projected = chatItem({ ...result(undefined), content: text }, call);
    expect(projected).toMatchObject({ error: false, execution: { outputIsText: true } });
    expect(JSON.parse(projected.text)).toEqual(JSON.parse(text));
    const probe = { ...command, ...canonicalizeAgentTool('Bash', { command: ['/bin/bash', '-lc', 'test -d optional'] }) };
    expect(chatItem({ ...result({ exitCode: 1 }), isError: true }, probe).error).toBe(false);
  });
});

describe('bidirectional chat windows', () => {
  const history: AgentTranscriptItem[] = Array.from({ length: 10_000 }, (_, i) => ({
    id: String(i), kind: 'assistant', content: `Message ${i}`, timestamp: command.timestamp,
  }));
  it('walks a large history in bounded contiguous pages in either direction', () => {
    let page = chatWindow(history, [])!;
    expect(page.items).toHaveLength(80); expect(page.next).toBeNull();
    for (let i = 0; i < 100; i++) {
      page = chatWindow(history, [], { before: page.before! })!;
      expect(page.items.length).toBeLessThanOrEqual(80);
      expect(page.next).toBe(page.items.at(-1)!.id);
    }
    let position = page.next!;
    while (page.next) {
      page = chatWindow(history, [], { following: position })!;
      expect(Number(page.items[0]!.id)).toBe(Number(position) + 1);
      expect(page.items.length).toBeLessThanOrEqual(80);
      position = page.next!;
    }
    expect(page.items.at(-1)!.id).toBe('9999');
  });
  it.each(['window', 'progressive'] as const)('keeps %s windows contiguous and bounded across both edges', mode => {
    const limit = mode === 'window' ? 320 : 80;
    const tail = chatWindow(history, [], { loadingMode: mode })!;
    expect(tail.items).toHaveLength(limit);
    const older = chatWindow(history, [], { before: tail.before!, loadingMode: mode })!;
    expect(older.items).toHaveLength(80);
    expect(Number(older.items.at(-1)!.id) + 1).toBe(Number(tail.items[0]!.id));
    const following = chatWindow(history, [], { following: older.next!, loadingMode: mode })!;
    expect(following.items).toEqual(tail.items.slice(0, 80));
    expect(following.next).toBe(mode === 'window' ? following.items.at(-1)!.id : null);
    const long = history.slice(0, 1000).map(item => ({ ...item, content: 'x'.repeat(32_000) }));
    const page = chatWindow(long, [], { loadingMode: mode })!;
    expect(page.items.length).toBeGreaterThan(0);
    expect(page.items.length).toBeLessThanOrEqual(limit);
    expect(Buffer.byteLength(JSON.stringify(page.items))).toBeLessThanOrEqual(mode === 'window' ? 2 * 1024 * 1024 : 512 * 1024);
  });
  it('merges overlapping live records without duplicating or skipping the history seam', () => {
    const live = [...history.slice(-40), { ...history[0]!, id: '10000', content: 'New reply' }];
    const page = chatWindow(history, live, { following: '9950' })!;
    expect(page.items.map(item => item.id)).toEqual(Array.from({ length: 50 }, (_, i) => String(i + 9951)));
    expect(page.next).toBeNull();
    expect(chatWindow(history, live, { following: 'missing' })).toBeNull();
  });
  it('bounds forward payload bytes as well as item counts', () => {
    const long = history.slice(0, 100).map(item => ({ ...item, content: 'x'.repeat(32_000) }));
    const page = chatWindow(long, [], { following: '0' })!;
    expect(Buffer.byteLength(JSON.stringify(page.items))).toBeLessThan(512 * 1024);
    expect(page.items.length).toBeGreaterThan(0); expect(page.next).not.toBeNull();
  });
});


describe('prompt context outside contiguous pages', () => {
  const history: AgentTranscriptItem[] = Array.from({ length: 4000 }, (_, index) => ({
    id: String(index), kind: index % 1000 === 0 ? 'user' : 'assistant',
    content: `Record ${index}`, timestamp: command.timestamp,
  }));
  it('reuses emitted cursors and the prompt span without rescanning a long turn', () => {
    let reads = 0;
    const messages = new Proxy(Array.from({ length: 20_000 }, (_, index): AgentTranscriptItem => ({
      id: String(index), kind: index === 0 ? 'user' : 'assistant', timestamp: command.timestamp,
    })), {
      get(target, property, receiver) {
        if (typeof property === 'string' && /^\d+$/.test(property)) reads++;
        return Reflect.get(target, property, receiver);
      },
    });
    const historyIndex = new ChatHistoryIndex();
    const tail = chatWindow(messages, [], { historyIndex })!;
    expect(tail.leadingPrompt?.id).toBe('0');
    reads = 0;
    const older = chatWindow(messages, [], { before: tail.before!, historyIndex })!;
    expect(older.items[0]?.id).toBe('19840');
    expect(older.leadingPrompt?.id).toBe('0');
    expect(reads).toBeLessThan(320);
    reads = 0;
    const following = chatWindow(messages, [], { following: older.next!, historyIndex })!;
    expect(following.items).toEqual(tail.items);
    expect(reads).toBeLessThan(320);
  });

  it('uses the saved predecessor when an older live prompt overlaps a saved page', () => {
    const saved = history.slice(0, 160).map(entry => entry.id === '79' ? { ...entry, kind: 'user' as const } : entry);
    const live = [saved[0]!, saved[80]!];
    const page = chatWindow(saved, live)!;
    expect(page.items[0]?.id).toBe('80');
    expect(page.leadingPrompt?.id).toBe('79');
  });
  it('carries the preceding prompt through every bounded page without skipping evidence', () => {
    let page = chatWindow(history, [])!;
    const ids = page.items.map(item => item.id);
    while (true) {
      const first = Number(page.items[0].id);
      expect(page.leadingPrompt?.id ?? null).toBe(first % 1000 ? String(Math.floor(first / 1000) * 1000) : null);
      expect(page.items.length).toBeLessThanOrEqual(80);
      if (!page.before) break;
      page = chatWindow(history, [], { before: page.before })!;
      ids.unshift(...page.items.map(item => item.id));
    }
    expect(ids).toEqual(history.map(item => item.id));
    while (page.next) {
      const prior = Number(page.items.at(-1)!.id);
      page = chatWindow(history, [], { following: page.next })!;
      expect(Number(page.items[0].id)).toBe(prior + 1);
      const first = Number(page.items[0].id);
      expect(page.leadingPrompt?.id ?? null).toBe(first % 1000 ? String(Math.floor(first / 1000) * 1000) : null);
    }
    expect(page.items.at(-1)?.id).toBe('3999');
  });
  it('finds persisted context for a live-only tail and prefers a newer live prompt', () => {
    const live = history.slice(-80).map(item => ({ ...item, id: `live-${item.id}` }));
    expect(chatWindow(history, live)!.leadingPrompt?.id).toBe('3000');
    live.unshift({ ...history[0], id: 'live-prompt', kind: 'user' });
    expect(chatWindow(history, live)!.leadingPrompt?.id).toBe('live-prompt');
  });
});

describe('delivered agent messages', () => {
  it('names the verified sender once the engine has linked it', () => {
    const message = codexAgentMessage({ author: '/root/check', text: 'Review ready.' })!;
    const linked: AgentTranscriptItem = { id: 'message', timestamp: command.timestamp, ...message,
      agentMessage: { ...message.agentMessage!, senderId: 'thread-1' } };
    expect(chatItem(linked).notice).toEqual({ kind: 'agent', title: 'Received a message from check', tone: 'info',
      inbound: { name: 'check', delivery: 'message', agentId: 'thread-1' } });
    expect(chatItem({ ...linked, agentMessage: { ...linked.agentMessage!, senderId: '../x' } }).notice?.inbound)
      .toEqual({ name: 'check', delivery: 'message' });
  });
});
