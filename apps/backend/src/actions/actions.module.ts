import { Module } from '@nestjs/common';
import { ActionsController } from './actions.controller.js';
import { ActionPtyManager } from './action-pty-manager.service.js';
import { ActionsService } from './actions.service.js';

@Module({
  controllers: [ActionsController],
  providers: [ActionsService, ActionPtyManager],
  exports: [ActionsService],
})
export class ActionsModule {}
