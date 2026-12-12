import { codexSkillInput, listCodexSkills } from './codex-skills.js';
import type { CodexAppServerClient } from './codex-app-server.js';

describe('Codex skill discovery and input', () => {
  const cwd = '/task/worktree';
  const path = '/skills/review/SKILL.md';
  const request = jest.fn().mockResolvedValue({
    data: [{ cwd, skills: [
      { name: 'review', path, enabled: true, description: 'Review changes' },
      { name: 'disabled', path: '/skills/disabled/SKILL.md', enabled: false },
      { name: 'review', path: '/duplicate/SKILL.md', enabled: true },
    ] }],
  });
  const server: Pick<CodexAppServerClient, 'request'> = { request };

  beforeEach(() => request.mockClear());

  it('scopes discovery to the worktree and binds an enabled skill to its native path', async () => {
    expect([...(await listCodexSkills(server, cwd, true)).keys()]).toEqual(['review']);
    expect(request).toHaveBeenCalledWith('skills/list', { cwds: [cwd], forceReload: true }, 7_500);
    for (const prefix of ['/', '$']) {
      expect(await codexSkillInput(server, cwd, `${prefix}review focus on the parser`)).toEqual([
        { type: 'text', text: '$review focus on the parser' },
        { type: 'skill', name: 'review', path },
      ]);
    }
    expect(await codexSkillInput(server, cwd, '$disabled')).toEqual([{ type: 'text', text: '$disabled' }]);
  });

  it('keeps paths and inline tokens as ordinary text', async () => {
    for (const text of ['/review/src/parser.ts', 'Explain $review']) {
      expect(await codexSkillInput(server, cwd, text)).toEqual([{ type: 'text', text }]);
    }
    expect(request).not.toHaveBeenCalled();
  });
});
