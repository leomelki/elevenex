import { BadRequestException, Body, Controller, ForbiddenException, Get, Param, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { ORCHESTRATOR_PROVIDERS, taskArtefactLink } from '@elevenex/shared';
import { hasDesktopAccess } from '../config/desktop-access.js';
import { OrchestratorQuestionsService } from '../orchestrators/orchestrator-questions.service.js';
import { RepositoryOrchestratorsService } from '../orchestrators/repository-orchestrators.service.js';
import { DesktopChatService } from './desktop-chat.service.js';
import { DesktopWorkspaceActivityService } from './desktop-workspace-activity.service.js';
import { resourceId } from './desktop-workspace.service.js';

const optionalId = (id: unknown) => id === undefined ? undefined : resourceId(id);
function flag(value: unknown) {
  if (value !== undefined && value !== 'true' && value !== 'false') throw new BadRequestException('Invalid filter.');
  return value === 'true';
}
function desktop(request: Request) {
  if (!hasDesktopAccess(request)) throw new ForbiddenException();
}
const createBody = z.object({
  repoId: z.number().int().positive().safe(), name: z.string().trim().min(1).max(160),
  requestId: z.string().uuid(), provider: z.enum(ORCHESTRATOR_PROVIDERS).optional(),
}).strict();

@Controller('desktop-workspace/orchestrators')
export class DesktopOrchestratorsController {
  constructor(
    private readonly orchestrators: RepositoryOrchestratorsService,
    private readonly questions: OrchestratorQuestionsService,
    private readonly activity: DesktopWorkspaceActivityService,
    private readonly chat: DesktopChatService,
  ) {}

  @Get()
  list(@Req() req: Request, @Query() query: { projectId?: string; sessionId?: string; after?: string; needsYou?: string }) {
    desktop(req);
    return this.orchestrators.list({ projectId: optionalId(query.projectId) ?? null, sessionId: optionalId(query.sessionId), after: optionalId(query.after),
      needsYou: flag(query.needsYou) }, row => this.activity.turnStatus(row), this.activity.attentionIds());
  }

  @Post()
  async create(@Req() req: Request, @Body() body: unknown) {
    desktop(req);
    const parsed = createBody.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Choose a repository and name for this orchestrator.');
    const row = await this.orchestrators.create(parsed.data);
    return this.orchestrators.summary(row, this.activity.turnStatus(row.session));
  }

  @Get(':sessionId/work')
  work(@Req() req: Request, @Param('sessionId') sessionId: string, @Query() query: { tasksAfter?: string; questionsAfter?: string; answered?: string }) {
    desktop(req);
    return this.orchestrators.work({ sessionId: resourceId(sessionId), tasksAfter: optionalId(query.tasksAfter),
      questionsAfter: optionalId(query.questionsAfter), answered: flag(query.answered) });
  }

  @Post(':sessionId/questions/:questionId/answer')
  async answer(@Req() req: Request, @Param('sessionId') session: string, @Param('questionId') question: string, @Body() body: unknown) {
    desktop(req);
    const parsed = z.object({ answer: z.string().trim().min(1).max(4000) }).strict().safeParse(body);
    if (!parsed.success) throw new BadRequestException('Enter an answer of up to 4,000 characters.');
    const sessionId = resourceId(session), questionId = resourceId(question);
    const root = this.orchestrators.get(sessionId);
    const claim = this.questions.reserveAnswer(sessionId, questionId, parsed.data.answer);
    if (!claim.accepted) await this.chat.command(root.workspaceId, sessionId, {
      type: 'send', queue: true, deliveryId: claim.deliveryId,
      text: [`My answer to decision #${questionId}: ${claim.question}`, parsed.data.answer,
        `Context: ${taskArtefactLink(claim.artefact)}`,
        ...(claim.source ? [`Return this decision to worker #${claim.source.sessionId} in task #${claim.source.taskId}` +
          (claim.source.requestId ? ` for input request ${JSON.stringify(claim.source.requestId)}.` : '.')] : [])].join('\n\n'),
    });
    return { accepted: true };
  }
}
