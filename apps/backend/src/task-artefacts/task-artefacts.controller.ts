import { BadRequestException, Controller, ForbiddenException, Get, Param, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { isTaskArtefactId } from '@elevenex/shared';
import { hasDesktopAccess } from '../config/desktop-access.js';
import { TaskArtefactsService } from './task-artefacts.service.js';

function positive(value: unknown): number {
  if (typeof value !== 'string' || !/^[1-9]\d{0,15}$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw new BadRequestException('Invalid task or artefact revision.');
  return Number(value);
}

@Controller('desktop-workspace/tasks/:taskId/artefacts')
export class TaskArtefactsController {
  constructor(private readonly artefacts: TaskArtefactsService) {}

  @Get()
  async list(@Req() request: Request, @Param('taskId') id: string, @Query('after') after: unknown) {
    if (!hasDesktopAccess(request)) throw new ForbiddenException();
    const workspace = positive(id);
    this.artefacts.assertReadable(workspace);
    return this.artefacts.list(workspace, after === undefined ? undefined : positive(after));
  }

  @Get(':id')
  async read(@Req() request: Request, @Param('taskId') taskId: string, @Param('id') id: string, @Query('revision') revision: unknown) {
    if (!hasDesktopAccess(request)) throw new ForbiddenException();
    if (!isTaskArtefactId(id)) throw new BadRequestException('Invalid artefact ID.');
    const workspace = positive(taskId);
    this.artefacts.assertReadable(workspace);
    return this.artefacts.read({ taskId: workspace, id, revision: revision === undefined ? undefined : positive(revision) });
  }

  @Get(':id/versions')
  async versions(@Req() request: Request, @Param('taskId') taskId: string, @Param('id') id: string, @Query('after') after: unknown) {
    if (!hasDesktopAccess(request)) throw new ForbiddenException();
    if (!isTaskArtefactId(id)) throw new BadRequestException('Invalid artefact ID.');
    const workspace = positive(taskId);
    this.artefacts.assertReadable(workspace);
    return this.artefacts.versions(workspace, id, after === undefined ? undefined : positive(after));
  }
}
