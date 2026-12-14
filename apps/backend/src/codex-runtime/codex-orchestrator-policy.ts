import { orchestratorToolNames } from '../orchestrators/host-tools.js';
import { parallelToolNames } from '../orchestrators/parallel-tools.js';
import { record } from './codex-subagents.js';

export function coordinatorPolicy(
  sessionId: number,
  config: Record<string, unknown>,
) {
  const profile = 'elevenex-coordinator-' + sessionId;
  // Profile entries can merge across config layers. Never reuse a profile
  // which could grant a more specific path beneath our root denial.
  if (Object.hasOwn(record(config.permissions), profile))
    throw new Error(
      'The restricted Lead permission profile is already defined.',
    );
  return { profile, inheritedServers: Object.keys(record(config.mcp_servers)) };
}

/** A server may ignore unknown experimental fields or reuse a loaded thread.
 * The legacy readOnly response alone cannot establish restricted reads. */
export function requireCoordinatorPolicy(result: unknown, profile: string) {
  const reply = record(result);
  const active = record(reply.activePermissionProfile);
  const sandbox = record(reply.sandbox);
  if (
    active.id !== profile ||
    active.extends != null ||
    sandbox.type !== 'readOnly' ||
    sandbox.networkAccess !== false ||
    reply.approvalPolicy !== 'never' ||
    !Array.isArray(reply.runtimeWorkspaceRoots) ||
    reply.runtimeWorkspaceRoots.length !== 0
  )
    throw new Error(
      'Codex did not confirm the restricted Lead permission profile.',
    );
}

/** Routine lead tool calls can run with Codex's native approvals off.
 * The server still checks the caller and any required desktop approval. */
export function orchestratorThreadConfig(
  elevenex: Record<string, unknown>,
  coordinator?: ReturnType<typeof coordinatorPolicy>,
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
      // The coordinator receives its complete instructions over the bridge.
      // Native project-doc discovery would itself require filesystem reads.
      project_doc_max_bytes: 0,
      // Codex reloads the thread's config during MCP discovery without
      // receiving the explicit thread/start permission selection again.
      default_permissions: coordinator.profile,
      ['permissions.' + coordinator.profile]: {
        filesystem: { ':root': 'deny' },
        network: { enabled: false },
      },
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
