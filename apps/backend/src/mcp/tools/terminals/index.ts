import { z } from 'zod';
import { terminalCaller } from './caller.js';
import { defineTool, ToolError } from '../../tool-registry/tool.types.js';

const scope = {
  taskId: z
    .number()
    .int()
    .positive()
    .safe()
    .optional()
    .describe('Current coding task by default. Missions must choose a task.'),
};
const target = {
  ...scope,
  terminal: z
    .string()
    .uuid()
    .describe('Terminal handle returned by run_terminal or list_terminals.'),
};
const requestId = z
  .string()
  .regex(/^[A-Za-z0-9._-]{1,64}$/)
  .describe('Unique request key. Reuse it for an identical retry.');
const outputCursor = z
  .string()
  .regex(/^[a-f0-9-]{36}:\d{1,16}$/)
  .describe('Previous nextCursor for this terminal.');
function cursorOffset(handle: string, cursor?: string): number | undefined {
  if (cursor === undefined) return undefined;
  const [id, offset] = cursor.split(':');
  if (id !== handle || !Number.isSafeInteger(Number(offset)))
    throw new ToolError({
      code: 'terminal_cursor',
      message: 'Use a cursor returned for this terminal.',
    });
  return Number(offset);
}
function forModel<T extends { terminal: string; nextCursor?: number }>(
  page: T,
) {
  return page.nextCursor === undefined
    ? page
    : { ...page, nextCursor: page.terminal + ':' + page.nextCursor };
}
const budget = z
  .number()
  .int()
  .min(2)
  .max(32000)
  .default(8000)
  .describe('Maximum output characters to return, default 8000.');
const wait = z.number().int().min(0).max(30000);
const common = { requiresAgent: true, currentSessionScope: 'task' as const };
const keys = {
  Enter: '\r',
  Tab: '\t',
  Escape: '\x1b',
  Up: '\x1b[A',
  Down: '\x1b[B',
  Right: '\x1b[C',
  Left: '\x1b[D',
  'Ctrl-C': '\x03',
  'Ctrl-D': '\x04',
};

export const runTerminal = defineTool({
  ...common,
  name: 'run_terminal',
  title: 'Run in task terminal',
  costClass: 'heavy',
  mutates: true,
  requiresExecution: true,
  description:
    'Run once on the task machine and return output plus exit status or a live terminal handle. Use for shared builds, servers and interactive programs. Keep servers in the foreground and use yieldMs:0. A persistent shell can handle repeated interactive steps. Restricted sessions get a desktop launch proposal. Include the Open terminal link. After an interrupted reply look up the requestId.',
  inputShape: {
    ...scope,
    requestId,
    command: z
      .string()
      .min(1)
      .max(4096)
      .refine((text) => !text.includes('\0'))
      .optional()
      .describe(
        'Shell program, using /bin/sh on Unix or Windows PowerShell. Choose command, argv, or mode.',
      ),
    argv: z
      .array(
        z
          .string()
          .max(2048)
          .refine((text) => !text.includes('\0')),
      )
      .min(1)
      .max(64)
      .refine((args) => !!args[0] && JSON.stringify(args).length <= 8192)
      .optional()
      .describe(
        'Literal executable and arguments. Preserves native executable exit status.',
      ),
    mode: z
      .literal('shell')
      .optional()
      .describe('Open a persistent interactive shell.'),
    title: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .regex(/^[^\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+$/)
      .optional()
      .describe('Short terminal tab title.'),
    cwd: z
      .string()
      .max(1024)
      .refine((text) => !text.includes('\0'))
      .optional()
      .describe(
        'Directory relative to the current task checkout. Defaults to its root.',
      ),
    waitFor: z
      .enum(['change', 'exit'])
      .optional()
      .describe(
        'Use change for the first output of an interactive CLI. Defaults to exit for commands and change for a shell.',
      ),
    // ConPTY drains output for roughly a second after a quick child exits.
    yieldMs: wait
      .default(process.platform === 'win32' ? 2500 : 1000)
      .describe(
        'Milliseconds to wait for completion, 0 to return immediately after starting.',
      ),
    reveal: z
      .boolean()
      .optional()
      .describe(
        'Open this terminal in the visible calling conversation without moving keyboard focus. Defaults on for a persistent shell.',
      ),
    maxChars: budget,
  },
  handler: async (args, ctx) => {
    const { actor, policy } = await terminalCaller(ctx, args.taskId);
    const result = await ctx.services.terminals.launch(
      actor,
      args,
      policy,
      args.reveal ?? args.mode === 'shell',
      {
        waitMs: args.yieldMs,
        waitFor: args.waitFor ?? (args.mode === 'shell' ? 'change' : 'exit'),
        maxChars: args.maxChars,
      },
      ctx.signal,
    );
    return {
      data: {
        ...forModel(result),
        openTerminal:
          '[Open terminal](elevenex-terminal:' + result.terminal + ')',
      },
      ...(result.state === 'pending_approval'
        ? {
            nextStep:
              'Show the Open terminal link. The user can approve this exact launch in Terminal.',
          }
        : {}),
    };
  },
});
export const readTerminal = defineTool({
  ...common,
  name: 'read_terminal',
  title: 'Read terminal',
  costClass: 'scoped',
  description:
    'Read bounded new output, the recent tail, or confirmed screen cells. Wait on output or exit without consuming another reader’s cursor or claiming the keyboard.',
  inputShape: {
    ...target,
    cursor: outputCursor.optional(),
    view: z
      .enum(['output', 'tail', 'screen'])
      .default('output')
      .describe(
        'Incremental output, recent output, or current visible screen for an interactive menu.',
      ),
    waitFor: z
      .enum(['change', 'exit'])
      .default('change')
      .describe('Wait for new output or completion.'),
    waitMs: wait
      .default(0)
      .describe(
        'Maximum milliseconds to wait. A timeout leaves the command running.',
      ),
    maxChars: budget,
  },
  handler: async (args, ctx) => {
    const { actor } = await terminalCaller(ctx, args.taskId);
    const page = await ctx.services.terminals.read(
      actor,
      args.terminal,
      { ...args, cursor: cursorOffset(args.terminal, args.cursor) },
      ctx.signal,
    );
    await terminalCaller(ctx, actor.taskId);
    return { data: forModel(page) };
  },
});
export const writeTerminal = defineTool({
  ...common,
  name: 'write_terminal',
  title: 'Send terminal input',
  costClass: 'scoped',
  mutates: true,
  requiresExecution: true,
  invalidatesNavigation: false,
  description:
    'Send literal text or a key to your live shared terminal and return resulting output. Use submit:true for a line answer. Reuse the same input requestId after a lost reply. Respect human takeover.',
  inputShape: {
    ...target,
    requestId,
    text: z
      .string()
      .min(1)
      .max(4096)
      .optional()
      .describe('Exact text to send, up to 4096 characters.'),
    submit: z
      .boolean()
      .default(false)
      .describe('Append Enter to text in the same submission.'),
    key: z
      .enum([
        'Enter',
        'Tab',
        'Escape',
        'Up',
        'Down',
        'Left',
        'Right',
        'Ctrl-C',
        'Ctrl-D',
      ])
      .optional()
      .describe('A terminal key instead of text.'),
    yieldMs: wait
      .default(250)
      .describe('Maximum milliseconds to wait for resulting output.'),
    maxChars: budget,
  },
  handler: async (args, ctx) => {
    if (
      (args.text === undefined) === (args.key === undefined) ||
      (args.key && args.submit)
    )
      throw new ToolError({
        code: 'terminal_input',
        message: 'Choose text (with optional submit) or one named key.',
      });
    const data = args.key
      ? keys[args.key]
      : args.text! + (args.submit ? '\r' : '');
    const { actor, policy } = await terminalCaller(ctx, args.taskId);
    if ((await policy()).mode === 'plan')
      throw new ToolError({
        code: 'terminal_permissions',
        message: 'Plan mode permits terminal observation only.',
      });
    return {
      data: forModel(
        await ctx.services.terminals.write(
          actor,
          args.terminal,
          args.requestId,
          data,
          { waitMs: args.yieldMs, maxChars: args.maxChars },
          ctx.signal,
        ),
      ),
    };
  },
});
export const listTerminals = defineTool({
  ...common,
  name: 'list_terminals',
  title: 'List shared terminals',
  costClass: 'scoped',
  description:
    'Discover the recent shared terminals of the calling conversation in this task, or reconcile a particular launch requestId.',
  inputShape: {
    ...scope,
    requestId: requestId.optional(),
    cursor: z
      .object({
        at: z.number().int().nonnegative().safe(),
        id: z.string().uuid(),
      })
      .strict()
      .optional()
      .describe('Next recent-receipts cursor from a prior list.'),
  },
  handler: async (args, ctx) => ({
    data: ctx.services.terminals.list(
      (await terminalCaller(ctx, args.taskId)).actor,
      args.requestId,
      args.cursor,
    ),
  }),
});
export const stopTerminal = defineTool({
  ...common,
  name: 'stop_terminal',
  title: 'Stop terminal',
  costClass: 'scoped',
  mutates: true,
  requiresExecution: true,
  description:
    'Stop your shared terminal, retaining final output. Use Ctrl-C via write_terminal to interrupt only the foreground command in a shell.',
  inputShape: {
    ...target,
    dispose: z
      .boolean()
      .default(false)
      .describe('Release a terminal tab after it has ended.'),
  },
  handler: async (args, ctx) => {
    const { actor, policy } = await terminalCaller(ctx, args.taskId);
    if ((await policy()).mode === 'plan')
      throw new ToolError({
        code: 'terminal_permissions',
        message: 'Plan mode permits terminal observation only.',
      });
    return {
      data: await ctx.services.terminals.stop(
        actor,
        args.terminal,
        args.dispose,
      ),
    };
  },
});
export const TERMINAL_TOOLS = [
  runTerminal,
  readTerminal,
  writeTerminal,
  listTerminals,
  stopTerminal,
];
