import { z } from 'zod';
import {
  isTaskArtefactId,
  isTaskArtefactFilePath,
  isTaskArtefactLabel,
  isTaskArtefactPart,
  markdownArtefactSections,
  parseTaskArtefactChart,
  taskArtefactMarkdownLink,
  taskArtefactFileType,
  TASK_ARTEFACT_BUNDLE_FILES,
  TASK_ARTEFACT_FORMATS,
  TASK_ARTEFACT_PART_LIMIT,
  type TaskArtefact,
} from '@elevenex/shared';
import { defineTool, ToolError, type ToolContext } from '../../tool-registry/tool.types.js';

const positive = z.number().int().positive().safe();
const scope = { taskId: positive.optional().describe('Defaults to the authenticated coding session’s task.') };
const currentTask = { requiresAgent: true, currentSessionScope: 'task' as const, costClass: 'scoped' as const };
const read = { ...currentTask, annotations: { readOnlyHint: true } };
const artefactId = z.string().refine(isTaskArtefactId).describe('Stable lower-case slug, for example latency-report.');
const userLabel = (max: number) => z.string().trim().min(1).max(max)
  .refine(value => isTaskArtefactLabel(value, max), 'Labels must be on one line.');

async function caller(ctx: ToolContext, taskId?: number) {
  if (ctx.agentSessionId === null) throw new ToolError({
    code: 'requires_agent_session', message: 'Artefacts require an authenticated coding session.',
  });
  const session = await ctx.services.sessions.findOne(ctx.agentSessionId);
  if (!session.workspaceId || session.status === 'archived' || session.surface === 'agent' ||
      (taskId !== undefined && taskId !== session.workspaceId)) {
    throw new ToolError({ code: 'artefact_scope', message: 'Choose an artefact in your current coding task.' });
  }
  const task = await ctx.services.tasks.record(session.workspaceId);
  return { taskId: task.id, sessionId: session.id };
}

function link(artefact: TaskArtefact): string {
  return taskArtefactMarkdownLink(artefact, artefact.title);
}

export const publishArtefactTool = defineTool({
  ...currentTask,
  name: 'publish_artefact',
  title: 'Publish artefact',
  mutates: true,
  annotations: { idempotentHint: true },
  description:
    'Publish a durable document or visualization to the current task’s Artefacts tab. Pass inline content, a file, an HTML bundle, or chart data. The desktop serves HTML on an isolated preview origin with JavaScript and bundled assets. Public HTTPS resources are supported. Call artefact_format_guide for preview details. For an HTML bundle, set path to the entry and files to the other resources. Use the same ID and current expectedRevision to publish v2, v3 and later versions; add a versionLabel to tell them apart. Include the returned chatLink in your reply.',
  inputShape: {
    ...scope,
    id: artefactId,
    title: userLabel(120).describe('Human-facing title, independent of file name or format.'),
    folder: z.array(userLabel(60)).max(5).default([])
      .describe('Virtual folders from outermost to innermost, e.g. ["Release", "Benchmarks"].'),
    entry: z.boolean().default(false).describe('Prefer this artefact when opening its folder.'),
    format: z.enum(TASK_ARTEFACT_FORMATS),
    path: z.string().min(1).max(1024).optional()
      .describe('File to open first, relative to bundleRoot for an HTML bundle or to the checkout otherwise.'),
    bundleRoot: z.string().refine(isTaskArtefactFilePath).optional().describe('Optional directory relative to the checkout for all the bundle files.'),
    files: z.array(z.string().refine(isTaskArtefactFilePath)).max(TASK_ARTEFACT_BUNDLE_FILES - 1).optional()
      .describe('Other bundle-relative paths copied with the HTML entry. Include every locally referenced resource. Links use relative URLs. Limit 3 MiB total.'),
    versionLabel: userLabel(80).optional().describe('Short label for this version, for example Revised forecast.'),
    content: z.string().max(2_800_000).optional()
      .describe('Inline UTF-8 HTML, Markdown or text, or base64 PNG/JPEG/WebP/GIF for image. Use either content, path or chart.'),
    chart: z.object({
      type: z.enum(['bar', 'line']),
      labels: z.array(userLabel(80)).min(1).max(60),
      series: z.array(z.object({ label: userLabel(80), values: z.array(z.number().finite()).min(1).max(60) }).strict()).min(1).max(6),
      unit: userLabel(24).optional(),
    }).strict().optional().describe('Ready-to-render visualization. Each series has one value per label.'),
    parts: z.array(z.object({
      id: z.string().refine(isTaskArtefactPart),
      label: userLabel(80),
    }).strict()).max(TASK_ARTEFACT_PART_LIMIT).default([])
      .describe('Named HTML sections. Set each matching HTML element’s id to the part ID.'),
    expectedRevision: positive.optional().describe('Required when changing an existing ID. Use the current revision from list_artefacts or read_artefact.'),
  },
  handler: async (args, ctx) => {
    const { taskId, sessionId } = await caller(ctx, args.taskId);
    const artefact = await ctx.services.artefacts.publish(taskId, sessionId, args, ctx.signal);
    return {
      data: { artefact, chatLink: link(artefact) },
      nextStep: 'Include chatLink in your reply so the user can open the artefact. Add #part-id to the link destination to open a specific part.',
    };
  },
});

export const artefactFormatGuideTool = defineTool({
  ...read,
  name: 'artefact_format_guide',
  title: 'Artefact format guide',
  description: 'Read format and HTML preview capabilities for published task artefacts.',
  inputShape: {},
  handler: async () => ({
    data: {
      html: 'HTML, CSS, inline SVG and JavaScript, including modules and same-origin fetch. A bundle can include HTML, CSS, JavaScript, JSON, images, fonts, audio and video.',
      frames: 'Embedded HTML can use srcdoc or bundled HTML pages addressed by relative URL.',
      previewPolicy: 'The preview serves listed bundle files and public HTTPS resources. Private network access, workers, popups and native permissions are disabled.',
      otherFormats: 'Markdown, plain text, PNG, JPEG, WebP, GIF, and native bar or line charts.',
    },
  }),
});

export const listArtefactsTool = defineTool({
  ...read,
  name: 'list_artefacts',
  title: 'List artefacts',
  description: 'List the latest publications in this task with virtual folders and revision IDs. Use next as after for another page.',
  inputShape: { ...scope, after: positive.optional() },
  handler: async (args, ctx) => {
    const { taskId } = await caller(ctx, args.taskId);
    return { data: ctx.services.artefacts.list(taskId, args.after) };
  },
});

export const readArtefactTool = defineTool({
  ...read,
  name: 'read_artefact',
  title: 'Read artefact',
  description: 'Read one artefact revision in this task, for example from a user’s elevenex-artefact:taskId/id@revision#part link. Returns metadata and a bounded source excerpt for documents and charts.',
  inputShape: {
    ...scope, id: artefactId, revision: positive.optional(),
    part: z.string().refine(isTaskArtefactPart).optional().describe('Optional section or chart point from the link fragment.'),
    page: z.string().refine(isTaskArtefactFilePath).optional().describe('Optional bundled HTML page from the link query.'),
    offset: z.number().int().nonnegative().max(524_288).default(0),
  },
  handler: async (args, ctx) => {
    const { taskId } = await caller(ctx, args.taskId);
    const { artefact, content, bundle } = ctx.services.artefacts.read({ taskId, id: args.id, revision: args.revision });
    let source = content;
    if (args.page && args.page !== bundle?.entryPage) {
      const file = bundle?.files.find(file => file.path === args.page && taskArtefactFileType(file.path) === 'text/html');
      if (!file) throw new ToolError({ code: 'artefact_page', message: 'This HTML page is unavailable in the saved version.' });
      source = new TextDecoder().decode(Buffer.from(file.base64, 'base64'));
    }
    let part = artefact.parts.find(part => part.id === args.part);
    let point: { readonly series: string; readonly label: string; readonly value: number; readonly unit?: string } | undefined;
    if (args.part && artefact.format === 'markdown') {
      const section = markdownArtefactSections(content).find(section => section.part?.id === args.part);
      if (section) source = section.text;
    } else if (args.part && artefact.format === 'chart') {
      const chart = parseTaskArtefactChart(JSON.parse(content) as unknown);
      const match = /^point-(\d{1,2})-(\d{1,2})$/.exec(args.part);
      const series = match && chart?.series[Number(match[1])], index = Number(match?.[2]);
      const label = chart?.labels[index], value = series ? series.values[index] : undefined;
      if (series && label !== undefined && value !== undefined) {
        part = { id: args.part, label };
        point = { series: series.label, label, value, unit: chart?.unit };
      }
    }
    const end = args.offset + 12_000;
    const isText = artefact.format !== 'image';
    const next = isText && end < source.length ? end : null;
    return {
      data: {
        artefact, chatLink: taskArtefactMarkdownLink({ ...artefact, page: args.page, part: args.part }, artefact.title),
        ...(bundle ? { entryPage: bundle.entryPage, files: bundle.files.map(file => file.path) } : {}),
        ...(part ? { part } : {}), ...(point ? { point } : {}),
        ...(isText ? { content: source.slice(args.offset, end), offset: args.offset, next } : {}),
      },
      truncated: next !== null,
    };
  },
});

export const listArtefactVersionsTool = defineTool({
  ...read,
  name: 'list_artefact_versions',
  title: 'List artefact versions',
  description: 'List saved versions of one artefact, newest first. Use next as after to see older versions.',
  inputShape: { ...scope, id: artefactId, after: positive.optional() },
  handler: async (args, ctx) => {
    const { taskId } = await caller(ctx, args.taskId);
    const result = ctx.services.artefacts.versions(taskId, args.id, args.after);
    return { data: { ...result, items: result.items.map(artefact => ({ ...artefact, chatLink: link(artefact) })) } };
  },
});

export const ARTEFACT_TOOLS = [
  publishArtefactTool, artefactFormatGuideTool, listArtefactsTool, readArtefactTool, listArtefactVersionsTool,
];
