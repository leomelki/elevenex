import { BadRequestException, Controller, ForbiddenException, Get, Param, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { isTaskArtefactId } from '@elevenex/shared';
import { hasDesktopAccess } from '../config/desktop-access.js';
import { TasksService } from '../tasks/tasks.service.js';
import { TaskArtefactsService } from './task-artefacts.service.js';

function positive(value: unknown): number {
  if (typeof value !== 'string' || !/^[1-9]\d{0,15}$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw new BadRequestException('Invalid task or artefact revision.');
  return Number(value);
}

@Controller('desktop-workspace/tasks/:taskId/artefacts')
export class TaskArtefactsController {
  constructor(private readonly artefacts: TaskArtefactsService, private readonly tasks: TasksService) {}

  @Get()
  async list(@Req() request: Request, @Param('taskId') id: string, @Query('after') after: unknown) {
    if (!hasDesktopAccess(request)) throw new ForbiddenException();
    const task = await this.tasks.record(positive(id));
    return this.artefacts.list(task.id, after === undefined ? undefined : positive(after));
  }

  @Get(':id')
  async read(@Req() request: Request, @Param('taskId') taskId: string, @Param('id') id: string, @Query('revision') revision: unknown) {
    if (!hasDesktopAccess(request)) throw new ForbiddenException();
    if (!isTaskArtefactId(id)) throw new BadRequestException('Invalid artefact ID.');
    const task = await this.tasks.record(positive(taskId));
    return this.artefacts.read({ taskId: task.id, id, revision: revision === undefined ? undefined : positive(revision) });
  }

  @Get(':id/versions')
  async versions(@Req() request: Request, @Param('taskId') taskId: string, @Param('id') id: string, @Query('after') after: unknown) {
    if (!hasDesktopAccess(request)) throw new ForbiddenException();
    if (!isTaskArtefactId(id)) throw new BadRequestException('Invalid artefact ID.');
    const task = await this.tasks.record(positive(taskId));
    return this.artefacts.versions(task.id, id, after === undefined ? undefined : positive(after));
  }
}
