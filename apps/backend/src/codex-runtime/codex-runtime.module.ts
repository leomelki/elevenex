import { Module, forwardRef } from '@nestjs/common';
import { OrchestratorCheckoutModule } from '../orchestrators/checkout.service.js';
import { ClaudeHooksModule } from '../claude-hooks/claude-hooks.module.js';
import { SessionsModule } from '../sessions/sessions.module.js';
import { SessionTitleModule } from '../session-title/session-title.module.js';
import { SettingsModule } from '../settings/settings.module.js';
import { McpAgentTokenService } from '../mcp/identity/mcp-agent-token.service.js';
import { CodexAgentRuntimeProvider } from './codex-agent-runtime.provider.js';
import { CodexAppServerClient } from './codex-app-server.js';
import { CodexAuthService } from './codex-auth.service.js';
import { CodexHistoryService } from './codex-history.service.js';
import { CodexMcpService } from './codex-mcp.service.js';
import { CodexRuntimeService } from './codex-runtime.service.js';
import { TurnChangesModule } from '../agent-runtime/turn-changes.module.js';

@Module({
  imports: [
    OrchestratorCheckoutModule,
    TurnChangesModule,
    forwardRef(() => SessionsModule),
    ClaudeHooksModule,
    SessionTitleModule,
    SettingsModule,
  ],
  providers: [
    CodexAgentRuntimeProvider,
    CodexAppServerClient,
    CodexAuthService,
    CodexHistoryService,
    CodexMcpService,
    CodexRuntimeService,
    McpAgentTokenService,
  ],
  exports: [
    CodexAgentRuntimeProvider,
    CodexAuthService,
    CodexHistoryService,
    CodexMcpService,
    CodexRuntimeService,
  ],
})
export class CodexRuntimeModule {}
