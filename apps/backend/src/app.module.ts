import { TaskAppModule } from './task-apps/task-app.module.js';
import { CodeWorkspaceModule } from './code-workspace/code-workspace.module.js';
import { DesktopWorkspaceModule } from './desktop-workspace/desktop-workspace.module.js';
import { Module } from '@nestjs/common';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { ClientAccessModule } from './client-access/client-access.module.js';
import { DatabaseModule } from './database/database.module.js';
import { ProjectsModule } from './projects/projects.module.js';
import { ReposModule } from './repos/repos.module.js';
import { BranchesModule } from './branches/branches.module.js';
import { WorktreesModule } from './worktrees/worktrees.module.js';
import { WorkspacesModule } from './workspaces/workspaces.module.js';
import { SessionsModule } from './sessions/sessions.module.js';
import { NavigationModule } from './navigation/navigation.module.js';
import { TerminalModule } from './terminal/terminal.module.js';
import { FilesModule } from './files/files.module.js';
import { GitModule } from './git/git.module.js';
import { ScratchpadModule } from './scratchpad/scratchpad.module.js';
import { TodosModule } from './todos/todos.module.js';
import { PlannotatorModule } from './plannotator/plannotator.module.js';
import { ReviewPreviewModule } from './review-preview/review-preview.module.js';
import { UserTerminalModule } from './user-terminal/user-terminal.module.js';
import { FileWatcherModule } from './file-watcher/file-watcher.module.js';
import { ClaudeHooksModule } from './claude-hooks/claude-hooks.module.js';
import { ProjectBrowserStateModule } from './project-browser-state/project-browser-state.module.js';
import { BrowserIsolationModule } from './browser-isolation/browser-isolation.module.js';
import { ActionsModule } from './actions/actions.module.js';
import { GithubModule } from './github/github.module.js';
import { ClaudeRuntimeModule } from './claude-runtime/claude-runtime.module.js';
import { AgentRuntimeModule } from './agent-runtime/agent-runtime.module.js';
import { WorktreeContextModule } from './worktree-context/worktree-context.module.js';
import { BackendLogsModule } from './backend-logs/backend-logs.module.js';
import { ServerConnectionModule } from './server-connection/server-connection.module.js';
import { RuntimeControlModule } from './runtime-control/runtime-control.module.js';
import { SettingsModule } from './settings/settings.module.js';
import { SpeechToTextModule } from './speech-to-text/speech-to-text.module.js';
import { ElevenexMcpModule } from './mcp/elevenex-mcp.module.js';
import { ElevenexAgentModule } from './elevenex-agent/elevenex-agent.module.js';
import { AgentFocusModule } from './agent-focus/agent-focus.module.js';
import { ShellEnvService } from './config/shell-env.service.js';
import {
  RuntimeComponents,
  runtimeComponents,
} from './config/runtime-components.js';
import { TasksModule } from './tasks/tasks.module.js';

@Module({
  imports: [
    DatabaseModule,
    ClientAccessModule,
    DesktopWorkspaceModule,
    CodeWorkspaceModule,
    ProjectsModule,
    ReposModule,
    BranchesModule,
    WorktreesModule,
    WorkspacesModule,
    TasksModule,
    TaskAppModule,
    SessionsModule,
    NavigationModule,
    TerminalModule,
    FilesModule,
    GitModule,
    ScratchpadModule,
    TodosModule,
    PlannotatorModule,
    ReviewPreviewModule,
    UserTerminalModule,
    FileWatcherModule,
    ClaudeHooksModule,
    ProjectBrowserStateModule,
    BrowserIsolationModule,
    ActionsModule,
    GithubModule,
    ClaudeRuntimeModule,
    AgentRuntimeModule,
    WorktreeContextModule,
    BackendLogsModule,
    ServerConnectionModule,
    RuntimeControlModule,
    SettingsModule,
    SpeechToTextModule,
    ElevenexMcpModule,
    ElevenexAgentModule,
    AgentFocusModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    ShellEnvService,
    { provide: RuntimeComponents, useValue: runtimeComponents },
  ],
  exports: [ShellEnvService],
})
export class AppModule {}
