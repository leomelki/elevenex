import type { CodexAppServerClient } from './codex-app-server.js';

/** The remote authority gate remains mandatory on every one of these calls.
 * Keep grants local to this host thread and named tools. Never grant a shell,
 * desktop operation, generic MCP dispatcher, or another server. */
export const orchestratorToolNames = [
  'lead_board',
  'set_plan',
  'start_tasks',
  'message_agent',
  'answer_agent',
  'stop_agent',
  'release_task',
  'ask_user',
  'read_report',
  'draft_brief',
  'write_brief',
  'read_brief',
  'withdraw_decision',
  'add_rule',
  'finish_goal',
  'propose_git_action',
  'read_session',
  'read_session_range',
  'find_branches',
  'await_session_event',
  'notify_user',
] as const;

/** Thread-specific overrides. Machine MCP servers and connectors are user
 * integrations and cannot serve as an alternate path around lead approvals. */
export async function orchestratorThreadConfig(
  client: CodexAppServerClient,
  cwd: string,
  elevenex: Record<string, unknown>,
) {
  const settings = await client.request<{
    config?: {
      mcp_servers?: Record<string, unknown>;
      plugins?: Record<string, unknown>;
    };
  }>('config/read', { cwd, includeLayers: false });
  if (!settings.config || typeof settings.config !== 'object')
    throw new Error(
      'The Codex installation cannot confirm lead tool isolation.',
    );
  const config: Record<string, unknown> = {
    ...elevenex,
    'features.apps': false,
    'features.multi_agent': false,
    web_search: 'disabled',
  };
  const server = elevenex['mcp_servers.elevenex'];
  if (!server || typeof server !== 'object')
    throw new Error('The authenticated Elevenex MCP endpoint is missing.');
  config['mcp_servers.elevenex'] = {
    ...server,
    enabled_tools: orchestratorToolNames,
    tools: Object.fromEntries(
      orchestratorToolNames.map((name) => [name, { approval_mode: 'approve' }]),
    ),
  };
  for (const name of Object.keys(settings.config.plugins ?? {})) {
    if (!/^[-a-zA-Z0-9_@.]+$/.test(name))
      throw new Error(
        'The Codex plugin configuration cannot be isolated for a lead.',
      );
    config[`plugins.${JSON.stringify(name)}.enabled`] = false;
  }
  for (const name of Object.keys(settings.config.mcp_servers ?? {})) {
    if (name === 'elevenex') continue;
    if (!/^[-a-zA-Z0-9_]+$/.test(name))
      throw new Error(
        'The Codex MCP server name cannot be isolated for a lead.',
      );
    config[`mcp_servers.${name}.enabled`] = false;
  }
  return config;
}
export async function verifyOrchestratorTools(
  client: CodexAppServerClient,
  threadId: string,
) {
  const page = await client.request<{
    data: {
      name: string;
      tools?: Record<string, unknown>;
      resources?: unknown[];
      resourceTemplates?: unknown[];
    }[];
    nextCursor?: string | null;
  }>('mcpServerStatus/list', { threadId, limit: 100 });
  if (
    !Array.isArray(page.data) ||
    page.nextCursor ||
    page.data.some(
      (s) =>
        s.name !== 'elevenex' &&
        (Object.keys(s.tools ?? {}).length ||
          s.resources?.length ||
          s.resourceTemplates?.length),
    )
  )
    throw new Error('A lead requires an isolated Elevenex tool catalog.');
}
