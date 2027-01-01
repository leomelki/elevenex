import { z } from 'zod';
const tabId = z.string().uuid();
const url = z
  .string()
  .max(2048)
  .url()
  .refine((value) => {
    try {
      const url = new URL(value);
      return (
        ['http:', 'https:'].includes(url.protocol) &&
        !url.username &&
        !url.password &&
        !/\s/.test(value)
      );
    } catch {
      return false;
    }
  });
const unit = z.number().finite().min(0).max(16384),
  modifiers = z.number().int().min(0).max(15);
export const viewerCommand = z.union([
  z.object({ kind: z.literal('agent-request-pick'), requestId: tabId, visual: z.literal(1).optional() }).strict(),
  z.object({ kind: z.enum(['agent-request-complete', 'agent-request-cancel']), requestId: tabId }).strict(),
  z.object({ kind: z.literal('move-tab'), tabId, beforeTabId: tabId.nullable() }).strict(),
  z.object({ kind: z.literal('new-tab') }).strict(),
  z.object({ kind: z.literal('dialog-response'), tabId, requestId: tabId, accept: z.boolean(), text: z.string().max(4096) }).strict(),
  z.object({ kind: z.literal('cancel-workflow'), tabId, requestId: tabId }).strict(),
  z.object({ kind: z.literal('dismiss-attention') }).strict(),
  z.object({ kind: z.literal('open'), url }).strict(),
  z
    .object({
      kind: z.enum([
        'select',
        'close',
        'back',
        'forward',
        'reload',
        'recover',
        'takeover',
        'outside',
        'focus',
      ]),
      tabId,
    })
    .strict(),
  z.object({ kind: z.literal('navigate'), tabId, url }).strict(),
  z
    .object({
      kind: z.literal('handoff'),
      tabId,
      sessionId: z.number().int().positive().safe(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('width'),
      tabId,
      width: z.enum(['full', 'phone']),
    })
    .strict(),
  z.object({ kind: z.literal('pick'), enabled: z.boolean(), visual: z.literal(1).optional() }).strict(),
  z.object({ kind: z.literal('feedback'), enabled: z.boolean() }).strict(),
  z
    .object({
      kind: z.literal('theme'),
      tabId,
      theme: z.enum(['system', 'light', 'dark']),
    })
    .strict(),
  z.object({ kind: z.literal('network'), tabId, slow: z.boolean() }).strict(),
]);
const inputEvent = z.union([
  z.object({ kind: z.literal('release') }).strict(),
  z.object({ kind: z.literal('pointer-exit') }).strict(),
  z
    .object({
      kind: z.literal('pointer'),
      type: z.enum(['down', 'up', 'move']),
      x: unit,
      y: unit,
      button: z.enum(['left', 'middle', 'right', 'none']),
      buttons: z.number().int().min(0).max(31),
      clicks: z.number().int().min(0).max(3),
      modifiers,
    })
    .strict(),
  z
    .object({
      kind: z.literal('wheel'),
      x: unit,
      y: unit,
      deltaX: z.number().finite().min(-10000).max(10000),
      deltaY: z.number().finite().min(-10000).max(10000),
      modifiers,
    })
    .strict(),
  z
    .object({
      kind: z.literal('key'),
      type: z.enum(['down', 'up']),
      key: z.string().max(80),
      code: z.string().max(80),
      keyCode: z.number().int().min(0).max(255),
      modifiers,
      text: z.string().max(65536).optional(),
    })
    .strict()
    .refine(event => event.text === undefined || event.type === 'down'),
  z.object({ kind: z.literal('text'), text: z.string().max(65536) }).strict(),
  z
    .object({
      kind: z.literal('composition'),
      text: z.string().max(4096),
      selectionStart: z.number().int().min(0).max(4096),
      selectionEnd: z.number().int().min(0).max(4096),
    })
    .strict()
    .refine(event => event.selectionStart <= event.selectionEnd && event.selectionEnd <= event.text.length),
  z
    .object({ kind: z.literal('edit'), operation: z.enum(['undo', 'redo']) })
    .strict(),
  z
    .object({
      kind: z.literal('clipboard'),
      operation: z.enum(['copy', 'cut', 'paste', 'selectAll']),
    })
    .strict(),
]);

export const viewerInput = z.union([
  inputEvent,
  z
    .object({
      kind: z.literal('batch'),
      events: z.array(inputEvent).min(1).max(32),
    })
    .strict()
    .refine(
      (batch) =>
        batch.events.every((event) => event.kind !== 'clipboard' && event.kind !== 'release') &&
        batch.events.reduce(
          (size, event) =>
            size +
            (event.kind === 'text' || event.kind === 'composition' || event.kind === 'key'
              ? (event.text?.length ?? 0)
              : 0),
          0,
        ) <= 65536,
    ),
]);

export const uploadStart = z.object({
  kind: z.literal('upload-start'),
  files: z.array(z.object({
    name: z.string().min(1).max(200).refine(name => !/[\\/\p{Cc}]/u.test(name) && name !== '.' && name !== '..'),
    size: z.number().int().min(0).max(33554432),
  }).strict()).min(1).max(16),
}).strict();
export const uploadChunk = z.object({
  kind: z.literal('upload-chunk'), index: z.number().int().min(0).max(15),
  offset: z.number().int().min(0).max(33554432), data: z.string().min(4).max(65536),
}).strict();
export const uploadFinish = z.object({ kind: z.literal('upload-finish') }).strict();
export const viewerTransfer = z.object({
  tabId, requestId: tabId,
  transfer: z.union([
    uploadStart, uploadChunk, uploadFinish,
    z.object({ kind: z.literal('download-read'), offset: z.number().int().min(0).max(33554432) }).strict(),
  ]),
}).strict();
export type ViewerInput = z.infer<typeof viewerInput>;
export type ViewerEvent = z.infer<typeof inputEvent>;

export const viewerLayout = z.object({
  tabId: tabId.optional(),
  /** False gives a tab that had a window of its own back to the panel. */
  detached: z.boolean().optional(),
  width: z.number().int().min(100).max(2560),
  height: z.number().int().min(100).max(1600),
  visible: z.boolean(),
  interactive: z.boolean(),
  pixelRatio: z.number().min(1).max(2),
  colorScheme: z.enum(['light', 'dark']).default('light'),
  sequence: z.number().int().min(0).safe(),
}).strict();
export type ViewerLayout = z.infer<typeof viewerLayout>;
