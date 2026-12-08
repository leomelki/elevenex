import { orchestratorToolNames } from '../orchestrators/host-tools.js';

/** Routine lead tool calls can run with Codex's native approvals off.
 * The server still checks the caller and any required desktop approval. */
export function orchestratorThreadConfig(elevenex: Record<string, unknown>) {
  const server = elevenex['mcp_servers.elevenex'];
  if (!server || typeof server !== 'object')
    throw new Error('The authenticated Elevenex MCP endpoint is missing.');
  return {
    ...elevenex,
    'mcp_servers.elevenex': {
      ...server,
      enabled_tools: orchestratorToolNames,
      tools: Object.fromEntries(
        orchestratorToolNames.map((name) => [name, { approval_mode: 'approve' }]),
      ),
    },
  };
}
