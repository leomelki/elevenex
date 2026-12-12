import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { IncomingMessage } from 'node:http';
import { hasAppViewerAccess } from '../config/desktop-access.js';
import {
  DesktopTerminalService,
  terminalId,
} from './desktop-terminal.service.js';

/** Additive desktop protocol. GET is attachment only and can never start a shell. */
@Controller('desktop-workspace/tasks/:taskId/terminals')
export class DesktopTerminalController {
  constructor(private readonly service: DesktopTerminalService) {}
  @Get() list(@Param('taskId') task: string, @Query('agentTerminals') agents: string | undefined, @Req() req: IncomingMessage) {
    return this.service.list(terminalId(task), agents === '1' && hasAppViewerAccess(req));
  }
  @Post() create(@Param('taskId') task: string, @Body() input: unknown) {
    return this.service.create(terminalId(task), input);
  }
  @Get(':id/output') read(
    @Param('taskId') task: string,
    @Param('id') id: string,
    @Query('generation') gen: string | undefined,
    @Query('after') after: string,
    @Req() req: IncomingMessage,
  ) {
    return this.service.read(
      terminalId(task),
      terminalId(id),
      gen ?? null,
      after, hasAppViewerAccess(req),
    );
  }
  @Get(':id/context') context(@Param('taskId') task: string, @Param('id') id: string, @Query('generation') gen: string, @Req() req: IncomingMessage) {
    return this.service.context(terminalId(task), terminalId(id), gen, hasAppViewerAccess(req)).then(text => ({ text }));
  }
  @Get(':id/commands') commands(
    @Param('taskId') task: string,
    @Param('id') id: string,
    @Query('generation') gen: string | undefined,
    @Query('after') after: string,
    @Req() req: IncomingMessage,
  ) {
    return this.service.commands(
      terminalId(task),
      terminalId(id),
      gen ?? null,
      after, hasAppViewerAccess(req),
    );
  }
  @Get(':id/service') portService(
    @Param('taskId') task: string,
    @Param('id') id: string,
    @Query('generation') gen: string,
    @Query('port') port: string,
    @Req() req: IncomingMessage,
  ) {
    return this.service.service(terminalId(task), terminalId(id), gen, port, hasAppViewerAccess(req));
  }
  @Post(':id') command(
    @Param('taskId') task: string,
    @Param('id') id: string,
    @Body() input: unknown,
    @Req() req: IncomingMessage,
  ) {
    return this.service.command(terminalId(task), terminalId(id), input, hasAppViewerAccess(req));
  }
  @Delete(':id') close(@Param('taskId') task: string, @Param('id') id: string, @Req() req: IncomingMessage) {
    return this.service.close(terminalId(task), terminalId(id), hasAppViewerAccess(req));
  }
}

/** App-lifetime cleanup, scoped to the main process's opaque launch owner. */
@Controller('desktop-workspace/terminal-owners')
export class DesktopTerminalOwnerController {
  constructor(private readonly service: DesktopTerminalService) {}
  @Delete(':owner') close(@Param('owner') owner: string) {
    return this.service.closeOwned(owner);
  }
}
