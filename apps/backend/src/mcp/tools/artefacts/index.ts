import { z } from 'zod';
import {
  isTaskArtefactId,
  isTaskArtefactFilePath,
  isTaskArtefactLabel,
  isTaskArtefactPart,
  markdownArtefactSections,
  parseTaskArtefactChart,
  parseTaskArtefactLink,
  splitArtefactReferences,
  taskArtefactMarkdownLink,
  taskArtefactFileType,
  TASK_ARTEFACT_BUNDLE_FILES,
  TASK_ARTEFACT_BUNDLE_BYTES,
  TASK_ARTEFACT_FORMATS,
  TASK_ARTEFACT_PART_LIMIT,
  type TaskArtefact,
} from '@elevenex/shared';
import { defineTool, ToolError, type ToolContext } from '../../tool-registry/tool.types.js';
import { htmlPartSource } from '../../../task-artefacts/artefact-html-inspection.js';
import { documentStyle } from '../../../task-artefacts/document-v1.js';
import { artefactIntents, artefactRecipes } from './recipes.js';

const positive = z.number().int().positive().safe();
const scope = { taskId: positive.optional().describe('Defaults to the authenticated coding session’s own task ID. An explicit ID must match.') };
// caller() resolves and enforces the owning task, including when a taskId is explicit.
const currentTask = { requiresAgent: true, costClass: 'scoped' as const };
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

export const writeArtefactFileTool = defineTool({
  ...currentTask,
  name: 'write_artefact_file',
  title: 'Save a managed artefact file',
  mutates: true,
  annotations: { idempotentHint: true },
  description: 'Save a draft or bundle file in the current task’s Elevenex-managed directory outside Git. Returns its directory, relative path and file revision. Call save_task_artefact with source "managed" to add a snapshot to the task’s Artefacts tab. For a short self-contained document, save inline in one call.',
  inputShape: {
    ...scope,
    path: z.string().refine(isTaskArtefactFilePath).describe('File path relative to the managed directory. Parent directories are created automatically.'),
    content: z.string().max(Math.ceil(TASK_ARTEFACT_BUNDLE_BYTES / 3) * 4).optional().describe('Up to 3 MiB of UTF-8 text or bytes encoded as base64. Supply either content or asset.'),
    asset: z.literal('document-v1.css').optional().describe('Stage the optional Elevenex document stylesheet in a managed bundle. Choose a .css path, then link it from any HTML page.'),
    encoding: z.enum(['utf8', 'base64']).optional().describe('Defaults to UTF-8.'),
    expectedFileRevision: z.string().regex(/^[a-f0-9]{64}$/).optional()
      .describe('Pass the fileRevision from the previous write to replace different bytes. Omit to create a file.'),
  },
  handler: async (args, ctx) => {
    const { taskId, sessionId } = await caller(ctx, args.taskId);
    if (args.asset && (args.content !== undefined || args.encoding === 'base64' || !args.path.toLowerCase().endsWith('.css'))) {
      throw new ToolError({ code: 'artefact_asset', message: 'For the stylesheet asset supply a .css path and omit content and base64 encoding.' });
    }
    const content = args.asset ? documentStyle : args.content;
    if (content === undefined) throw new ToolError({ code: 'artefact_content', message: 'Supply content or choose an asset.' });
    return { data: await ctx.services.artefacts.writeFile(taskId, sessionId, { ...args, content }, ctx.signal) };
  },
});

const publicationShape = {
  ...scope,
  id: artefactId,
  title: userLabel(120).describe('Human-facing title, independent of file name or format.'),
  folder: z.array(userLabel(60)).max(5).default([])
    .describe('Virtual folders from outermost to innermost, e.g. ["Release", "Benchmarks"].'),
  entry: z.boolean().default(false).describe('Prefer this artefact when opening its folder.'),
  format: z.enum(TASK_ARTEFACT_FORMATS),
  body: z.string().max(524_288).optional().describe('Optional HTML body fragment for a responsive Elevenex-styled document. Use instead of content, path or chart. Custom CSS and scripts work. For a fully custom page use content or path.'),
  source: z.enum(['managed', 'checkout']).optional()
    .describe('Use "managed" for files in the supplied artefact directory, including native file-tool writes. Defaults to "checkout" for repository files.'),
  path: z.string().min(1).max(1024).optional()
    .describe('File to open first, relative to bundleRoot if supplied or to the selected source directory.'),
  bundleRoot: z.string().refine(isTaskArtefactFilePath).optional().describe('Optional directory for all bundle files, relative to the selected source directory.'),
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
};

export const saveTaskArtefactTool = defineTool({
  ...currentTask,
  name: 'save_task_artefact',
  title: 'Save artefact to the current task',
  mutates: true,
  annotations: { idempotentHint: true, openWorldHint: false },
  description:
    'Save a versioned snapshot to the authenticated coding session’s own task in the Elevenex SQLite database on the task machine. The result appears in the task’s Artefacts tab. The internal elevenex-artefact: chatLink requires existing task access and grants no permissions. Use body for styled HTML, content for inline data or path for a file. Reuse the ID and expectedRevision for updates.',
  inputShape: publicationShape,
  handler: async (args, ctx) => {
    const { taskId, sessionId } = await caller(ctx, args.taskId);
    const artefact = await ctx.services.artefacts.publish(taskId, sessionId, args, ctx.signal);
    return {
      data: { artefact, chatLink: link(artefact) },
      nextStep: 'Include chatLink in your reply so the user can open the artefact. Add #part-id to the link destination to open a specific part.',
    };
  },
});

export const publishArtefactTool = defineTool({
  ...saveTaskArtefactTool,
  name: 'publish_artefact',
  description: 'Compatibility alias for save_task_artefact. ' + saveTaskArtefactTool.description,
});

export const artefactFormatGuideTool = defineTool({
  requiresAgent: true,
  costClass: 'instant',
  annotations: { readOnlyHint: true },
  name: 'artefact_format_guide',
  title: 'Artefact format guide',
  description: 'Discover formats and optional design help. Supply an intent for one editable, ready-to-publish example.',
  inputShape: { intent: z.enum(artefactIntents).optional().describe('Choose one example for the reader’s task.') },
  handler: async ({ intent }) => ({
    data: intent ? { recipe: artefactRecipes[intent] } : {
      intents: artefactIntents,
      authoring: 'The normal side panel is 440px wide and can expand. Use save_task_artefact with an HTML body for offline document styles, or content/path for your own design. To reuse the styles in a bundle, call write_artefact_file with asset "document-v1.css" and a .css path. check_artefact offers a static draft check.',
      html: 'HTML, CSS, inline SVG and JavaScript, including modules and same-origin fetch. A bundle can include HTML, CSS, JavaScript, JSON, images, fonts, audio and video.',
      frames: 'Embedded HTML can use srcdoc or bundled HTML pages addressed by relative URL.',
      previewPolicy: 'The preview serves listed bundle files and public HTTPS resources. Private network access, workers, popups and native permissions are disabled.',
      otherFormats: 'Markdown, plain text, PNG, JPEG, WebP, GIF, and native bar or line charts.',
      limits: '512 KiB per text file, 2 MiB per raster image, 64 files and 3 MiB total per bundle. Charts support up to 60 labels and 6 series.',
      publishExamples: {
        inline: { id: 'rollout', title: 'Rollout options', format: 'markdown', content: '## Options\n\nCompare a staged rollout with a single release.' },
        bundle: { id: 'preview', title: 'Preview', format: 'html', source: 'managed', bundleRoot: 'preview', path: 'index.html', files: ['app.js', 'styles.css'] },
      },
    },
  }),
});

export const checkArtefactTool = defineTool({
  ...read,
  name: 'check_artefact',
  title: 'Check artefact draft',
  description: 'Check inputs for save_task_artefact and report snapshot size, missing local HTML references and missing entry-page parts. Uses the same arguments. Does not save, render, run scripts or check revision conflicts.',
  inputShape: publicationShape,
  handler: async (args, ctx) => {
    const { taskId, sessionId } = await caller(ctx, args.taskId);
    return { data: await ctx.services.artefacts.check(taskId, sessionId, args, ctx.signal) };
  },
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
  description: 'Open a task artefact by chat link or ID. A link preserves its revision, page and part. Documents and charts return a bounded source excerpt. Pass next as offset to continue. For an image set includeImage to view the saved pixels.',
  inputShape: {
    ...scope, id: artefactId.optional(), revision: positive.optional(),
    link: z.string().max(1100).optional().describe('Paste a single chatLink or its elevenex-artefact: destination instead of id, revision, page and part.'),
    includeImage: z.boolean().optional().describe('Attach the saved raster image as MCP image content. Defaults to metadata only for images.'),
    part: z.string().refine(isTaskArtefactPart).optional().describe('Optional section or chart point from the link fragment.'),
    page: z.string().refine(isTaskArtefactFilePath).optional().describe('Optional bundled HTML page from the link query.'),
    offset: z.number().int().nonnegative().max(524_288).default(0),
  },
  handler: async (args, ctx) => {
    const { taskId } = await caller(ctx, args.taskId);
    let { id, revision, page, part: partId } = args;
    if (args.link !== undefined) {
      if ([id, revision, page, partId].some(value => value !== undefined)) {
        throw new ToolError({ code: 'artefact_address', message: 'Supply a link alone or an ID with optional revision, page and part.' });
      }
      const link = args.link.trim();
      const [reference, trailing] = splitArtefactReferences(link);
      const target = reference && 'target' in reference && !trailing ? reference.target : link;
      const address = parseTaskArtefactLink(target);
      if (!address) throw new ToolError({ code: 'artefact_address', message: 'Supply a single artefact link or its destination.' });
      if (address.taskId !== taskId) throw new ToolError({ code: 'artefact_scope', message: 'Choose an artefact in your current coding task.' });
      ({ id, revision, page, part: partId } = address);
    }
    if (!id) throw new ToolError({ code: 'artefact_address', message: 'Supply an artefact ID or a link.' });
    const { artefact, content, bundle } = ctx.services.artefacts.read({ taskId, id, revision });
    let source = content;
    if (page && page !== bundle?.entryPage) {
      const file = bundle?.files.find(file => file.path === page && taskArtefactFileType(file.path) === 'text/html');
      if (!file) throw new ToolError({ code: 'artefact_page', message: 'This HTML page is unavailable in the saved version.' });
      source = new TextDecoder().decode(Buffer.from(file.base64, 'base64'));
    }
    let part = artefact.parts.find(part => part.id === partId);
    let point: { readonly series: string; readonly label: string; readonly value: number; readonly unit?: string } | undefined;
    let htmlPartFound: boolean | undefined;
    if (partId && artefact.format === 'html') {
      const section = htmlPartSource(source, partId);
      htmlPartFound = section !== undefined;
      if (section !== undefined) source = section;
    } else if (partId && artefact.format === 'markdown') {
      const section = markdownArtefactSections(content).find(section => section.part?.id === partId);
      if (section) source = section.text;
    } else if (partId && artefact.format === 'chart') {
      const chart = parseTaskArtefactChart(JSON.parse(content) as unknown);
      const match = /^point-(\d{1,2})-(\d{1,2})$/.exec(partId);
      const series = match && chart?.series[Number(match[1])], index = Number(match?.[2]);
      const label = chart?.labels[index], value = series ? series.values[index] : undefined;
      if (series && label !== undefined && value !== undefined) {
        part = { id: partId, label };
        point = { series: series.label, label, value, unit: chart?.unit };
      }
    }
    const end = args.offset + 12_000;
    const isText = artefact.format !== 'image';
    const next = isText && end < source.length ? end : null;
    return {
      data: {
        artefact, chatLink: taskArtefactMarkdownLink({ ...artefact, page, part: partId }, artefact.title),
        ...(bundle ? { entryPage: bundle.entryPage, files: bundle.files.map(file => file.path) } : {}),
        ...(part ? { part } : {}), ...(point ? { point } : {}),
        ...(htmlPartFound !== undefined ? { htmlPartFound } : {}),
        ...(isText ? { content: source.slice(args.offset, end), offset: args.offset, next } : {}),
      },
      truncated: next !== null,
      ...(args.includeImage && artefact.format === 'image' ? {
        images: [{ mimeType: content.slice(5, content.indexOf(';')), data: content.slice(content.indexOf(',') + 1) }],
      } : {}),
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
  writeArtefactFileTool, saveTaskArtefactTool, publishArtefactTool, checkArtefactTool, artefactFormatGuideTool, listArtefactsTool, readArtefactTool, listArtefactVersionsTool,
];
