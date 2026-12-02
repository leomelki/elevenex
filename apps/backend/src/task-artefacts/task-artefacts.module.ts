import { Module } from '@nestjs/common';
import { NavigationEventsModule } from '../navigation/navigation-events.module.js';
import { TasksModule } from '../tasks/tasks.module.js';
import { TaskArtefactsController } from './task-artefacts.controller.js';
import { TaskArtefactsService } from './task-artefacts.service.js';
import { ArtefactPreviewHost } from './preview-host.js';

@Module({
  imports: [TasksModule, NavigationEventsModule],
  controllers: [TaskArtefactsController],
  providers: [TaskArtefactsService, ArtefactPreviewHost],
  exports: [TaskArtefactsService],
})
export class TaskArtefactsModule {}
