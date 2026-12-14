import type { AgentTranscriptItem } from '../agent-runtime/agent-runtime.types.js';
import { latestConversationReply } from '../agent-runtime/conversation-export.service.js';
import { commandExecution } from '../desktop-workspace/desktop-chat-tool-outcome.js';

export function turnReport(
  history: readonly AgentTranscriptItem[],
  enrichment: string | null,
  commit: { base: string | null; head: string | null },
  changes?: { files: number; additions: number; deletions: number },
) {
  const summary =
    enrichment ||
    latestConversationReply(history)?.content?.trim() ||
    'The agent completed its turn.';
  const lines = [summary.slice(0, 6000)];
  if (changes)
    lines.push(
      `Changed ${changes.files} files (+${changes.additions}/−${changes.deletions}).`,
    );
  if (commit.base) lines.push('Base: ' + commit.base);
  if (commit.head) lines.push('Head: ' + commit.head);
  const recent = history.slice(-160),
    start = recent.findLastIndex((i) => i.kind === 'user');
  const current = start < 0 ? recent : recent.slice(start + 1);
  const calls = new Map(
    current
      .filter((i) => i.kind === 'tool_use' && i.toolUseId)
      .map((i) => [i.toolUseId, i]),
  );
  for (const item of current
    .filter((i) => i.kind === 'tool_result' && i.toolUseId)
    .slice(-8)) {
    const call = calls.get(item.toolUseId),
      execution = commandExecution(item, call);
    if (execution?.exitCode != null)
      lines.push(
        `${(call?.toolDisplayName ?? call?.toolName ?? 'Command').slice(0, 100)}: exit ${execution.exitCode}.`,
      );
  }
  // Only the digest rides every wake. The event id retrieves checks, evidence
  // and command outcomes through read_report.
  const digest = summary.slice(0, 6000).replace(/\s+/g, ' ').trim();
  return {
    summary: digest.length > 360 ? digest.slice(0, 359) + '…' : digest,
    full: lines.join('\n').slice(0, 8000),
  };
}
