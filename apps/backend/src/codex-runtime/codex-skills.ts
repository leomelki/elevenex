import { isSessionChatSlashToken } from '@elevenex/shared';
import type { CodexAppServerClient } from './codex-app-server.js';
import { record } from './codex-subagents.js';

export type CodexSkill = { type: 'skill'; name: string; path: string };
export type CodexTurnInput = { type: 'text'; text: string } | { type: 'localImage'; path: string } | CodexSkill;

export async function listCodexSkills(server: Pick<CodexAppServerClient, 'request'>, cwd: string, forceReload = false) {
  const reply = record(await server.request('skills/list', { cwds: [cwd], forceReload }, 7_500));
  // The request only contains one directory. Codex may canonicalize its spelling.
  const workspace = Array.isArray(reply.data) && reply.data.length === 1 ? record(reply.data[0]) : {};
  const skills = new Map<string, CodexSkill & { description: string }>();
  for (const raw of Array.isArray(workspace.skills) ? workspace.skills : []) {
    const { enabled, name, path, description } = record(raw);
    if (enabled !== true || typeof name !== 'string' || typeof path !== 'string' || !path ||
        !isSessionChatSlashToken(`$${name}`) || skills.has(name)) continue;
    skills.set(name, { type: 'skill', name, path, description: typeof description === 'string' ? description : '' });
  }
  return skills;
}

export async function codexSkillInput(server: Pick<CodexAppServerClient, 'request'>, cwd: string, text: string): Promise<CodexTurnInput[]> {
  const match = /^([$/])([\w][\w.:-]{0,159})(?=\s|$)/.exec(text);
  if (match) {
    // Resolve against app-server's enabled catalogue. The client never supplies
    // an instruction path, including when a draft is restored or queued.
    const skill = (await listCodexSkills(server, cwd).catch(() => undefined))?.get(match[2]);
    if (skill) return [
      { type: 'text', text: `$${text.slice(1)}` },
      { type: 'skill', name: skill.name, path: skill.path },
    ];
  }
  return text ? [{ type: 'text', text }] : [];
}
