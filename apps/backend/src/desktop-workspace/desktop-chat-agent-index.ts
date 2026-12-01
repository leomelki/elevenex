import type { SessionAgentTurnEntry } from '@elevenex/shared';

const LIMIT = 16;
const isLaunch = (entry: SessionAgentTurnEntry) =>
  entry.operation.type === 'launch' || entry.operation.type === 'native';

/** Folded turns keep their launches and newest controls. Evicting a wait must
 * not discard its worker's final status or result excerpt. */
export class CompactChatAgentIndex {
  readonly entries: SessionAgentTurnEntry[] = [];

  add(entry: SessionAgentTurnEntry): void {
    if (!isLaunch(entry) && !['wait', 'native-wait', 'message', 'stop'].includes(entry.operation.type)) return;
    if (isLaunch(entry)) {
      const prior = this.entries.findIndex(other => isLaunch(other) && (
        (entry.operation.requestId && other.operation.requestId === entry.operation.requestId) ||
        (entry.result?.agentId && other.result?.agentId === entry.result.agentId) ||
        (entry.result?.session && other.result?.session?.sessionId === entry.result.session.sessionId)
      ));
      if (prior >= 0) {
        const first = this.entries[prior];
        if (entry.result || !first.result) this.entries[prior] = { ...entry, id: first.id };
        return;
      }
    }
    if (this.entries.length === LIMIT) {
      const evict = this.entries.findIndex(other => !isLaunch(other));
      if (evict < 0) { this.fold(entry); return; }
      const [oldest] = this.entries.splice(evict, 1);
      this.fold(oldest);
    }
    this.entries.push(entry);
  }

  private fold(entry: SessionAgentTurnEntry): void {
    if (isLaunch(entry) || entry.failed || !entry.endedAt || !entry.result) return;
    const { result } = entry;
    for (const [index, launch] of this.entries.entries()) {
      if (!isLaunch(launch) || !launch.result || Date.parse(entry.endedAt) < Date.parse(launch.at)) continue;
      const child = launch.result.agentId;
      const session = launch.result.session?.sessionId;
      const observation = child ? result.agents?.find(agent => agent.agentId === child) : undefined;
      const direct = (child && result.agentId === child) || (session && result.session?.sessionId === session);
      const status = observation?.status ?? (direct ? result.status : undefined);
      if (status) this.entries[index] = {
        ...launch, endedAt: entry.endedAt,
        result: { ...launch.result, status, detail: observation?.detail ?? result.detail ?? launch.result.detail },
      };
    }
  }
}
