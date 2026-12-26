import { Controller, Get, Header, Optional, Req } from '@nestjs/common';
import type { Request } from 'express';
import { AppService } from './app.service';
import { isClientRequest } from './client-access/principal.js';
import { ClientSessions } from './client-access/session.service.js';
import { hasDesktopAccess } from './config/desktop-access.js';

@Controller()
export class AppController {
  constructor(
    private readonly appService: AppService,
    @Optional() private readonly sessions?: ClientSessions,
  ) {}

  @Get()
  getHello(): string {
    return this.appService.getHello();
  }

  @Get('info')
  @Header('Cache-Control', 'no-store')
  getInfo(@Req() request: Request): { backendSha: string; clientSessions?: 1 } {
    // Older Connect hosts cannot attach the native credential to session calls.
    const advertise =
      this.sessions?.enabled &&
      !isClientRequest(request) &&
      hasDesktopAccess(request);
    return {
      backendSha: this.appService.gitSha,
      ...(advertise && { clientSessions: 1 }),
    };
  }
}
