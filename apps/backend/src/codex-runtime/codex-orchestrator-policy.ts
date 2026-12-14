import { orchestratorToolNames } from '../orchestrators/host-tools.js';
import { parallelToolNames } from '../orchestrators/parallel-tools.js';

/** Routine lead tool calls can run with Codex's native approvals off.
 * The server still checks the caller and any required desktop approval. */
export function orchestratorThreadConfig(
  elevenex: Record<string, unknown>,
  coordinator?: { readonly inheritedServers: readonly string[] },
) {
  const server = elevenex['mcp_servers.elevenex'];
  if (!server || typeof server !== 'object')
    throw new Error('The authenticated Elevenex MCP endpoint is missing.');
  const allowed = coordinator ? parallelToolNames : orchestratorToolNames;
  // User MCP servers run outside the native command sandbox. An automatic
  // request must not inherit their ability to mutate unrelated resources.
  const disabled: Record<string, boolean> = {};
  for (const name of coordinator?.inheritedServers ?? []) {
    if (name === 'elevenex') continue;
    if (!/^[a-zA-Z0-9_-]+$/.test(name))
      throw new Error('Cannot safely isolate the Lead task tools.');
    disabled[`mcp_servers.${name}.enabled`] = false;
  }
  return {
    ...elevenex,
    ...(coordinator && {
      ...disabled,
      'features.shell_tool': false,
      'features.multi_agent': false,
      'features.apps': false,
      'features.js_repl': false,
      web_search: 'disabled',
    }),
    'mcp_servers.elevenex': {
      ...server,
      enabled_tools: allowed,
      tools: Object.fromEntries(
        allowed.map((name) => [name, { approval_mode: 'approve' }]),
      ),
    },
  };
}
