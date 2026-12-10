import { orchestratorToolNames } from '../orchestrators/host-tools.js';
import { orchestratorThreadConfig } from './codex-orchestrator-policy.js';

it('grants the lead its Elevenex tools and inherits the ordinary Codex configuration', () => {
  expect(orchestratorThreadConfig({ 'mcp_servers.elevenex': { url: 'loopback' } })).toEqual({
    'mcp_servers.elevenex': {
      url: 'loopback',
      enabled_tools: orchestratorToolNames,
      tools: Object.fromEntries(
        orchestratorToolNames.map((name) => [name, { approval_mode: 'approve' }]),
      ),
    },
  });
});
