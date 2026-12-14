import { Module } from '@nestjs/common';
import { OrchestratorHealth } from './health.service.js';
import { OrchestratorGitJobs } from './git-jobs.service.js';
import { GithubModule } from '../github/github.module.js';
import { OrchestratorGitObserver } from './git-observer.service.js';
import { AgentGenerationModule } from '../agent-generation/agent-generation.module.js';
import { OrchestratorBriefHelper } from './brief-helper.service.js';
import { TasksModule } from '../tasks/tasks.module.js';
import { SessionsModule } from '../sessions/sessions.module.js';
import { NavigationEventsModule } from '../navigation/navigation-events.module.js';
import { AgentRuntimeModule } from '../agent-runtime/agent-runtime.module.js';
import { SettingsModule } from '../settings/settings.module.js';
import { OrchestratorBoard } from './board.service.js';
import { OrchestratorDecisions } from './decisions.service.js';
import { OrchestratorOwnership } from './ownership.service.js';
import { OrchestratorAgentActions } from './agent-actions.service.js';
import { OrchestratorPlan } from './plan.service.js';
import { OrchestratorLaunches } from './launch.service.js';
import { OrchestratorActivity } from './activity.service.js';
import { OrchestratorsService } from './orchestrators.service.js';
import { OrchestratorTaskLifecycle } from './task-lifecycle.service.js';
import { OrchestratorConversations } from './conversation.service.js';
import { MessageStoreService } from './message-store.service.js';
import { SideQuestionService } from './side-question.service.js';
import { SideDelivery } from './side-delivery.service.js';
import { LeadPublications } from './lead-publications.service.js';
import { LeadDispatchService } from './lead-dispatch.service.js';
import { LeadParallelService } from './lead-parallel.service.js';
import { CodexRuntimeModule } from '../codex-runtime/codex-runtime.module.js';
import {
  OrchestratorsController,
  OrchestratorDesktopGuard,
} from './orchestrators.controller.js';

@Module({
  imports: [
    GithubModule,
    AgentGenerationModule,
    TasksModule,
    SessionsModule,
    NavigationEventsModule,
    AgentRuntimeModule,
    CodexRuntimeModule,
    SettingsModule,
  ],
  controllers: [OrchestratorsController],
  providers: [
    MessageStoreService,
    SideQuestionService,
    SideDelivery,
    LeadPublications,
    LeadDispatchService,
    LeadParallelService,
    OrchestratorHealth,
    OrchestratorGitJobs,
    OrchestratorGitObserver,
    OrchestratorBriefHelper,
    OrchestratorDesktopGuard,
    OrchestratorBoard,
    OrchestratorDecisions,
    OrchestratorOwnership,
    OrchestratorAgentActions,
    OrchestratorPlan,
    OrchestratorLaunches,
    OrchestratorActivity,
    OrchestratorTaskLifecycle,
    OrchestratorConversations,
    OrchestratorsService,
  ],
  exports: [OrchestratorsService],
})
export class OrchestratorsModule {}
