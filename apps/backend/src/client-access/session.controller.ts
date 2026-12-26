import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Header,
  HttpCode,
  NotFoundException,
  Post,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { hasDesktopAccess } from '../config/desktop-access.js';
import { isClientRequest } from './principal.js';
import { ClientSessions } from './session.service.js';

const scope = { version: z.literal(1), scopeId: z.string().uuid() };
const sessionRequest = z.discriminatedUnion('role', [
  z.object({ ...scope, role: z.literal('workspace') }).strict(),
  z
    .object({
      ...scope,
      role: z.literal('review'),
      taskId: z.number().int().positive().safe(),
    })
    .strict(),
]);
const tokenHeader = 'x-elevenex-client-token';

@Controller('desktop-client/sessions')
export class SessionController {
  constructor(private readonly sessions: ClientSessions) {}

  private requireNative(request: Request): void {
    if (!this.sessions.enabled) throw new NotFoundException();
    if (
      isClientRequest(request) ||
      !hasDesktopAccess(request) ||
      request.originalUrl !== '/api/desktop-client/sessions' ||
      request.headers.authorization !== undefined ||
      request.headers['x-elevenex-client-scope'] !== undefined ||
      request.headers.referer !== undefined ||
      // Node fetch sends mode=cors even on native requests.
      (request.headers['sec-fetch-mode'] !== undefined &&
        request.headers['sec-fetch-mode'] !== 'cors') ||
      request.headers['sec-fetch-dest'] !== undefined ||
      request.headers['sec-fetch-user'] !== undefined
    ) {
      throw new ForbiddenException();
    }
  }

  @Post()
  @Header('Cache-Control', 'no-store')
  issue(@Req() request: Request, @Body() body: unknown) {
    this.requireNative(request);
    if (
      request.headers[tokenHeader] !== undefined ||
      !request.is('application/json')
    ) {
      throw new BadRequestException();
    }
    const parsed = sessionRequest.safeParse(body);
    if (!parsed.success) throw new BadRequestException();
    return this.sessions.issue(parsed.data);
  }

  @Delete()
  @HttpCode(204)
  revoke(@Req() request: Request): void {
    this.requireNative(request);
    const token = request.headers[tokenHeader];
    if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) {
      throw new BadRequestException();
    }
    this.sessions.revoke(token);
  }
}
