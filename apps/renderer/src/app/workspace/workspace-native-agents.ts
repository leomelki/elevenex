import { signal } from '@angular/core';
import { agentWorkState } from '../conversation';
import { MAX_NATIVE_AGENTS_PER_CONVERSATION, type NativeAgentNavigation } from '../session-chat/native-agent-navigation';
import type { TaskSession } from '../tasks';
import type { WorkspaceSelection } from './workspace.models';

interface NativeAgentGroup {
  readonly owner: WorkspaceSelection;
  readonly history: string;
  readonly agents: readonly NativeAgentNavigation[];
}

export function nativeAgentRowId(sessionId: number, agentId: string): string {
  return `native:${sessionId}:${agentId}`;
}

/** Reuse the parent chat's bounded history and activity, including pages the user opened. */
export class WorkspaceNativeAgents {
  private readonly groups = signal<ReadonlyMap<number, NativeAgentGroup>>(new Map());

  remember(owner: WorkspaceSelection, agents: readonly NativeAgentNavigation[], history?: string, keep?: string): void {
    this.groups.update(groups => {
      const cached = groups.get(owner.sessionId);
      const previous = cached?.owner.scopeId === owner.scopeId ? cached : undefined;
      const revision = history ?? previous?.history ?? '';
      if (!agents.length && (!previous || previous.history === revision)) return groups;
      const latest = new Map((previous?.history === revision ? previous.agents : []).map(agent => [agent.agentId, agent]));
      for (const agent of agents) latest.set(agent.agentId, agent);
      const next = new Map(groups);
      next.delete(owner.sessionId);
      while (latest.size > MAX_NATIVE_AGENTS_PER_CONVERSATION) {
        const oldest = [...latest.keys()].find(id => id !== keep);
        if (oldest === undefined) break;
        latest.delete(oldest);
      }
      if (latest.size) next.set(owner.sessionId, { owner, history: revision, agents: [...latest.values()] });
      while (next.size > 32) next.delete(next.keys().next().value!);
      return next;
    });
  }

  rows(scopeId: string | null, taskId: number, parentIds: ReadonlySet<number>): TaskSession[] {
    return [...this.groups().values()].flatMap(({ owner, agents }) =>
      owner.scopeId === scopeId && owner.taskId === taskId && parentIds.has(owner.sessionId)
        ? agents.map(agent => {
          const status = agentWorkState(agent.status);
          return {
            id: nativeAgentRowId(owner.sessionId, agent.agentId), parentId: String(owner.sessionId),
            title: agent.title, status: status.glyph, nativeStatus: status.label,
            kind: 'native-agent' as const, agentSelection: agent.selection,
          };
        }) : []);
  }

  find(scopeId: string, taskId: number, rowId: string): { owner: WorkspaceSelection; agent: NativeAgentNavigation } | undefined {
    for (const { owner, agents } of this.groups().values()) {
      if (owner.scopeId !== scopeId || owner.taskId !== taskId) continue;
      const agent = agents.find(agent => nativeAgentRowId(owner.sessionId, agent.agentId) === rowId);
      if (agent) return { owner, agent };
    }
    return undefined;
  }

  reset(): void { this.groups.set(new Map()); }
}
