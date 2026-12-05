import { Controller, Get, Param, Post, Query } from '@nestjs/common';
import { ActionsService } from './actions.service.js';

@Controller('actions')
export class ActionsController {
  constructor(private readonly service: ActionsService) {}

  @Get()
  listByWorktree(@Query('worktreePath') worktreePath: string) {
    return this.service.listByWorktree(worktreePath);
  }

  @Get('running-count')
  getRunningCount(@Query('worktreePath') worktreePath: string) {
    return this.service.getRunningCount(worktreePath);
  }

  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.service.findOne(+id);
  }

  @Post(':id/stop')
  stop(@Param('id') id: string) {
    return this.service.stop(+id, true);
  }
}
