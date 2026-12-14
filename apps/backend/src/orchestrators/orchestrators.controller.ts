import {
  BadRequestException,
  Body,
  CanActivate,
  Controller,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Post,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { LEAD_HOST_PROVIDERS, leadOperations } from '@elevenex/shared';
import { hasAppViewerAccess } from '../config/desktop-access.js';
import { chatCatalog } from '../desktop-workspace/desktop-chat-catalog.js';
import { AgentRuntimeRegistryService } from '../agent-runtime/agent-runtime-registry.service.js';
import { SettingsService } from '../settings/settings.service.js';
import { OrchestratorsService } from './orchestrators.service.js';

/** Only the paired desktop can speak for the user or broaden lead authority. */
@Injectable()
export class OrchestratorDesktopGuard implements CanActivate {
  canActivate(ctx: ExecutionContext) {
    if (!hasAppViewerAccess(ctx.switchToHttp().getRequest<Request>()))
      throw new ForbiddenException(
        'Open this operation in the connected desktop.',
      );
    return true;
  }
}
function parse<T>(body: unknown, read: (value: unknown) => T): T {
  if (!body || typeof body !== 'object' || !Object.hasOwn(body, 'input'))
    throw new BadRequestException('Missing Leads input.');
  try {
    return read(Reflect.get(body, 'input'));
  } catch {
    throw new BadRequestException('Invalid Leads request.');
  }
}
@Controller('desktop-workspace/orchestrators')
@UseGuards(OrchestratorDesktopGuard)
export class OrchestratorsController {
  constructor(
    private readonly service: OrchestratorsService,
    private readonly registry: AgentRuntimeRegistryService,
    private readonly settings: SettingsService,
  ) {}
  @Post('workStartAgentCatalog') async workStartAgentCatalog(@Body() body: unknown) {
    const input = parse(body, leadOperations.workStartAgentCatalog.input);
    const preferred = input.provider ??
      this.settings.getInitialAgentProvider((await this.settings.findOne()).defaultAgentProvider);
    const agy = body && typeof body === 'object' && Reflect.get(body, 'antigravityLeads') === true;
    const provider = !input.provider && preferred === 'antigravity' && !agy ? 'claude' : preferred;
    const installed = this.registry.listProviders();
    return {
      ...await chatCatalog(this.registry, this.settings, provider, input.refresh),
      leadSettings: true,
      leadProviders: LEAD_HOST_PROVIDERS.filter(id =>
        (id !== 'antigravity' || agy) && installed.some(info => info.id === id)),
    };
  }
  @Post('leadsList') leadsList(@Body() body: unknown) {
    const input = parse(body, leadOperations.leadsList.input);
    return this.service.board.list(input);
  }
  @Post('leadsGet') leadsGet(@Body() body: unknown) {
    const input = parse(body, leadOperations.leadsGet.input);
    const detail = this.service.board.detail(input);
    // Older desktops validate this unused launch field as Codex-only. They
    // still identify the real harness through the ordinary chat state.
    const hostAware = body && typeof body === 'object' && Reflect.get(body, 'leadHostVersion') === 1;
    const agy = body && typeof body === 'object' && Reflect.get(body, 'antigravityLeads') === true;
    return {
      ...detail,
      threadedMessages: true,
      leadAgent: detail.leadAgent.provider === 'codex' ||
        (hostAware && (detail.leadAgent.provider !== 'antigravity' || agy))
          ? detail.leadAgent : { provider: 'codex' },
      taskPreset: !agy && detail.taskPreset.provider === 'antigravity'
        ? { provider: 'claude' } : detail.taskPreset,
      entries: agy ? detail.entries : detail.entries.map(entry =>
        entry.agent?.provider === 'antigravity' ? { ...entry, agent: undefined } : entry),
    };
  }
  @Post('leadMessages') leadMessages(@Body() body: unknown) {
    const input = parse(body, leadOperations.leadMessages.input);
    return input.checkMessageId === undefined
      ? this.service.dispatch.page(input)
      : this.service.dispatch.checkDelivery(input);
  }
  @Post('leadSendMessage')
  leadSendMessage(@Body() body: unknown) {
    const input = parse(body, leadOperations.leadSendMessage.input);
    // Older desktops cannot correlate out-of-order replies. Preserve their send order.
    const linkedReplies =
      !!body &&
      typeof body === 'object' &&
      Reflect.get(body, 'leadResponseVersion') === 1;
    return this.service.sendLeadMessage(input, linkedReplies);
  }
  @Post('leadMarkRead') leadMarkRead(@Body() body: unknown) {
    this.service.dispatch.markRead(parse(body, leadOperations.leadMarkRead.input));
    return { accepted: true };
  }
  @Post('leadsCreate') leadsCreate(@Body() body: unknown) {
    const input = parse(body, leadOperations.leadsCreate.input);
    return this.service.launches.createLead(input);
  }
  @Post('leadsUpdate') leadsUpdate(@Body() body: unknown) {
    const input = parse(body, leadOperations.leadsUpdate.input);
    return this.service.update(input);
  }
  @Post('leadsPause') leadsPause(@Body() body: unknown) {
    const input = parse(body, leadOperations.leadsPause.input);
    return this.service.lifecycle('pause', input);
  }
  @Post('leadsResume') leadsResume(@Body() body: unknown) {
    const input = parse(body, leadOperations.leadsResume.input);
    return this.service.lifecycle('resume', input);
  }
  @Post('leadsRetry') leadsRetry(@Body() body: unknown) {
    const input = parse(body, leadOperations.leadsRetry.input);
    return this.service.lifecycle('retry', input);
  }
  @Post('leadsNewConversation') leadsNewConversation(@Body() body: unknown) {
    const input = parse(body, leadOperations.leadsNewConversation.input);
    return this.service.newConversation(input);
  }
  @Post('leadsPreviewClose') leadsPreviewClose(@Body() body: unknown) {
    const input = parse(body, leadOperations.leadsPreviewClose.input);
    return this.service.previewClose(input);
  }
  @Post('leadsClose') leadsClose(@Body() body: unknown) {
    const input = parse(body, leadOperations.leadsClose.input);
    return this.service.close(input);
  }
  @Post('leadsAdoptTask') leadsAdoptTask(@Body() body: unknown) {
    const input = parse(body, leadOperations.leadsAdoptTask.input);
    return this.service.ownership.move(input, input.leadId);
  }
  @Post('leadsReleaseTask') leadsReleaseTask(@Body() body: unknown) {
    const input = parse(body, leadOperations.leadsReleaseTask.input);
    return this.service.ownership.move(input, null);
  }
  @Post('leadsMessageAgent') leadsMessageAgent(@Body() body: unknown) {
    const input = parse(body, leadOperations.leadsMessageAgent.input);
    return this.service.agents.message(input);
  }
  @Post('leadsStopAgent') leadsStopAgent(@Body() body: unknown) {
    const input = parse(body, leadOperations.leadsStopAgent.input);
    return this.service.agents.stop(input);
  }
  @Post('leadsRules') leadsRules(@Body() body: unknown) {
    const input = parse(body, leadOperations.leadsRules.input);
    return this.service.board.rules(input);
  }
  @Post('leadsRevokeRule') leadsRevokeRule(@Body() body: unknown) {
    const input = parse(body, leadOperations.leadsRevokeRule.input);
    return this.service.decisions.revoke(input.leadId, input.ruleId);
  }
  @Post('decisionsList') decisionsList(@Body() body: unknown) {
    const input = parse(body, leadOperations.decisionsList.input);
    return this.service.decisions.list(input);
  }
  @Post('decisionsGet') decisionsGet(@Body() body: unknown) {
    const input = parse(body, leadOperations.decisionsGet.input);
    return this.service.decisions.get(input);
  }
  @Post('decisionsAnswer') decisionsAnswer(@Body() body: unknown) {
    const input = parse(body, leadOperations.decisionsAnswer.input);
    return this.service.answer(input);
  }
  @Post('briefsGet') briefsGet(@Body() body: unknown) {
    const input = parse(body, leadOperations.briefsGet.input);
    return this.service.decisions.brief(input);
  }
  @Post('tasksCreateWithSession') tasksCreateWithSession(
    @Body() body: unknown,
  ) {
    const input = parse(body, leadOperations.tasksCreateWithSession.input);
    return this.service.launches.createTask(input);
  }
}
