import type { SessionChatRecord } from '@elevenex/shared';
import type { AgentTranscriptItem } from '../agent-runtime/agent-runtime.types.js';

export function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

// Recognize only standalone probes. Quoted regexes often contain shell
// operators. Mask literal arguments, but reject ambiguous quoting, redirects,
// substitutions and compound commands whose last process may be different.
function negativeProbe(script: string): boolean {
  const simple = script.replace(/'[^'\n]*'|"[^"\\$`\n]*"/g, 'ARG');
  if (/['"\r\n;|&<>$`{}()#\\]/.test(simple)) return false;
  const [program, ...args] = simple.split(/[ \t]+/);
  if (!args.length) return false;
  const name = program.replace(/^\/(?:usr\/)?bin\//, '').replace(/\.exe$/, '');
  switch (name) {
    case 'rg':
    case 'grep':
    case 'pgrep':
    case 'cmp':
    case 'diff':
      return true;
    case 'command':
      return args.length === 2 && args[0] === '-v';
    case '[':
    case '[[':
    case 'test': {
      if (name !== 'test' && args.pop() !== (name === '[' ? ']' : ']]')) return false;
      return args.length === 2 && /^-[bcdefghLprstuwxz]$/.test(args[0]);
    }
    case 'git': {
      const [action, ...options] = args;
      if (action === 'grep' || action === 'check-ignore') return options.length > 0;
      if (action === 'merge-base') return options[0] === '--is-ancestor' && options.length === 3;
      if (action !== 'diff') return false;
      for (const option of options) {
        if (option === '--') break;
        if (option === '--quiet' || option === '--exit-code' || option === '--no-index') return true;
      }
      return false;
    }
    default:
      return false;
  }
}

function expectedExitOne(command: unknown, output: unknown): boolean {
  if (typeof command !== 'string' || command.length > 16_000) return false;
  const script = command.trim();
  if (negativeProbe(script)) return true;
  if (/[\r\n|&<>$`{}()#]/.test(script)) return false;
  if (!script.includes(';')) return false;

  // PowerShell can return 1 for the last optional wildcard read even after
  // other reads produced output. Never excuse unrelated work in the sequence.
  if (typeof output !== 'string') return false;
  const sample = output.slice(0, 4096).trim();
  if (!sample || /^(?:Exit code: 1|Command exited with code 1)$/.test(sample)) return false;
  const statements = script.split(';').map(part => part.trim());
  const last = statements.at(-1)!;
  return /[*?]/.test(last) && /\s-ErrorAction\s+SilentlyContinue$/i.test(last) &&
    statements.every(part => /^Get-Content\s+\S/i.test(part));
}

/** Keep execution facts separate from output without forwarding provider payloads. */
export function commandExecution(item: AgentTranscriptItem, call?: AgentTranscriptItem): SessionChatRecord['execution'] {
  const source = item.kind === 'tool_use' ? item : call;
  const input = record(source?.toolInput);
  // Read actions can be normalized shell calls. Other tools (notably MCP)
  // can contain a command and exitCode as ordinary application data.
  if (source?.toolKind !== 'bash' && !(source?.toolKind === 'read' && (input.command || input.cmd))) return undefined;
  const facts = commandFacts(item, input);
  if (item.kind !== 'tool_result' || facts?.exitCode !== 1 || facts.interrupted) return facts;
  const result = record(item.providerToolResult);
  const output = result.stdout ?? result.output ?? item.content;
  if (!result.error && !result.stderr && expectedExitOne(input.command ?? input.cmd, output)) {
    return { ...facts, expectedExit: true };
  }
  return facts;
}

export function commandFacts(item: AgentTranscriptItem, input = record(item.toolInput)) {
  const result = record(item.providerToolResult);
  // Some harnesses only include the code in their error envelope. Never
  // promote a line printed by a successful command to a process failure.
  const content = item.content ?? '';
  const reported = item.isError && item.kind === 'tool_result'
    ? /^Exit code: (-?\d+)\r?(?:\n|$)/.exec(content.slice(0, 64))?.[1] ??
      /(?:^|\n)Command exited with code (-?\d+)\s*$/.exec(content.slice(-64))?.[1]
    : undefined;
  const rawExit = result.exitCode ?? result.exit_code ?? reported;
  const exitCode = typeof rawExit === 'string' && /^-?\d{1,16}$/.test(rawExit) ? Number(rawExit) : rawExit;
  const cwd = input.cwd ?? input.workdir ?? result.cwd;
  const interrupted = result.interrupted;
  const execution = {
    // Raw stdout can be arbitrary JSON, including another command's receipt.
    // Older Codex imports store the transport envelope itself as a string.
    ...(item.kind === 'tool_result' && item.content !== undefined && typeof item.providerToolResult !== 'string'
      ? { outputIsText: true } : {}),
    ...(typeof exitCode === 'number' && Number.isSafeInteger(exitCode) ? { exitCode } : {}),
    ...(typeof cwd === 'string' && cwd.length <= 4000 ? { cwd } : {}),
    ...(typeof interrupted === 'boolean' ? { interrupted } : {}),
  };
  return Object.keys(execution).length ? execution : undefined;
}

export function chatItemFailed(item: AgentTranscriptItem, execution = commandExecution(item)) {
  if (execution?.interrupted) return true;
  if (execution?.expectedExit) return false;
  return item.isError === true || (execution?.exitCode !== undefined && execution.exitCode !== 0);
}
