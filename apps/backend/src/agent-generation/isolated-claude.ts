import type { Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk';

export interface IsolatedClaudeRequest {
  prompt: string;
  systemPrompt: string;
  model: string | null | undefined;
  controller: AbortController;
}

// This mode uses Claude's local login. Dropping explicit credentials, a gateway
// or cloud provider could route the question to another account or API.
export function supportsIsolatedClaude(): boolean {
  return !(
    process.env.ANTHROPIC_BASE_URL?.trim() ||
    process.env.ANTHROPIC_API_KEY?.trim() ||
    process.env.ANTHROPIC_AUTH_TOKEN?.trim() ||
    process.env.CLAUDE_CODE_OAUTH_TOKEN?.trim() ||
    process.env.CLAUDE_CODE_USE_BEDROCK === '1' ||
    process.env.CLAUDE_CODE_USE_VERTEX === '1' ||
    process.env.CLAUDE_CODE_USE_FOUNDRY === '1'
  );
}

/** Use the SDK's pinned CLI for verbatim prompts (no @file expansion).
 * The SDK replaces the whole environment. Keep the provider's login location,
 * never pass agent tokens, shell overrides or inherited MCP configuration. */
export function isolatedClaudeOptions(
  request: IsolatedClaudeRequest,
  cwd: string,
  model: string | null,
): Options {
  if (!supportsIsolatedClaude())
    throw new Error(
      'Isolated Claude is unavailable for this API configuration.',
    );
  const {
    HOME,
    USERPROFILE,
    SystemRoot,
    LOCALAPPDATA,
    APPDATA,
    CLAUDE_CONFIG_DIR,
  } = process.env;
  return {
    abortController: request.controller,
    cwd,
    env: {
      HOME,
      USERPROFILE,
      SystemRoot,
      LOCALAPPDATA,
      APPDATA,
      CLAUDE_CONFIG_DIR,
      TMP: cwd,
      TEMP: cwd,
      TMPDIR: cwd,
      CLAUDE_CODE_SAFE_MODE: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    },
    ...(model ? { model } : {}),
    systemPrompt: request.systemPrompt,
    verbatimPrompts: true,
    persistSession: false,
    maxTurns: 1,
    tools: [],
    allowedTools: [],
    permissionMode: 'dontAsk',
    permissionPrompts: 'none',
    strictMcpConfig: true,
    mcpServers: {},
    settingSources: [],
    settings: {
      disableAllHooks: true,
      autoMemoryEnabled: false,
      fallbackModel: [],
    },
    skills: [],
    plugins: [],
    extraArgs: { 'disable-slash-commands': null },
  };
}

/** Ignore intermediate assistant text. A failure can follow a partial answer. */
export async function readIsolatedClaude(events: AsyncIterable<SDKMessage>) {
  for await (const event of events) {
    if (
      event.type === 'system' &&
      event.subtype === 'init' &&
      (event.tools.length || event.mcp_servers.length)
    )
      break;
    if (event.type === 'system' && event.subtype === 'model_refusal_fallback')
      break;
    if (event.type !== 'result') continue;
    if (
      event.subtype !== 'success' ||
      event.is_error ||
      event.stop_reason !== 'end_turn' ||
      event.permission_denials.length
    )
      break;
    const text = event.result.trim();
    if (text && text.length <= 64000) return text;
    break;
  }
  throw new Error('No complete isolated Claude response.');
}
