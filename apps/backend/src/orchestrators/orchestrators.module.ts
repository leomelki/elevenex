import { Module } from '@nestjs/common';
import { NavigationEventsModule } from '../navigation/navigation-events.module.js';
import { ProjectsModule } from '../projects/projects.module.js';
import { ReposModule } from '../repos/repos.module.js';
import { SessionsModule } from '../sessions/sessions.module.js';
import { TaskArtefactsModule } from '../task-artefacts/task-artefacts.module.js';
import { WorkspacesModule } from '../workspaces/workspaces.module.js';
import { OrchestratorQuestionsService } from './orchestrator-questions.service.js';
import { RepositoryOrchestratorsService } from './repository-orchestrators.service.js';

@Module({
  imports: [ProjectsModule, ReposModule, WorkspacesModule, SessionsModule, TaskArtefactsModule, NavigationEventsModule],
  providers: [RepositoryOrchestratorsService, OrchestratorQuestionsService],
  exports: [RepositoryOrchestratorsService, OrchestratorQuestionsService],
})
export class OrchestratorsModule {}
