import type { OpenCodeFormRequest } from './opencode-v2-mapping.js';
import type {
  Message,
  Part,
  PermissionRequest,
  PermissionRuleset,
} from '@opencode-ai/sdk/v2/client';
import type {
  ClaudeTranscriptItem,
  ClaudePermissionRequest,
  ClaudeUserInputRequest,
} from '../claude-runtime/claude-runtime.types.js';
import { asRecord, canonicalizeAgentTool } from '../agent-runtime/agent-tool-normalization.js';
import { transcriptNotice } from '../agent-runtime/transcript-notice.js';

type OpenCodeError = NonNullable<Extract<Message, { role: 'assistant' }>['error']>;
export function openCodeError(error: { type: string; message: string }): OpenCodeError {
  return {
    name: error.type === 'aborted' ? 'MessageAbortedError' : 'UnknownError',
    data: { message: error.message },
  };
}

export function openCodeMessageOutcome(message: Message): ClaudeTranscriptItem | undefined {
  if (message.role !== 'assistant' || !message.error) return;
  const timestamp = new Date(message.time.completed ?? message.time.created).toISOString();
  const error = message.error;
  const interrupted = error.name === 'MessageAbortedError';
  return {
    ...(interrupted ? transcriptNotice('interruption', 'OpenCode stopped') : {
      kind: 'error' as const,
      content: 'message' in error.data && typeof error.data.message === 'string' ? error.data.message : 'OpenCode request failed.',
      isError: true,
    }),
    // Keep existing error IDs during the transition from active to saved history.
    id: message.id + ':error', sourceMessageId: message.id, transcriptMessageId: message.id, timestamp,
  };
}

export function openCodePartItems(
  part: Part,
  message?: Message,
): ClaudeTranscriptItem[] {
  const timestamp = new Date(
    (part.type === 'tool' && 'time' in part.state ? part.state.time.start : undefined) ?? message?.time.created ??
      ('time' in part && part.time && 'start' in part.time
        ? part.time.start
        : undefined) ??
      Date.now(),
  ).toISOString();
  const base = {
    id: part.id,
    sourceMessageId: part.messageID,
    transcriptMessageId: part.messageID,
    timestamp,
  };
  if (part.type === 'text' || part.type === 'reasoning') {
    if (part.type === 'text' && part.ignored) return [];
    // OpenCode delivers background results as synthetic user parts in a new
    // native turn. Keep them in the originating work timeline in the desktop.
    if (part.type === 'text' && part.synthetic && message?.role === 'user') {
      const task = openCodeTaskOutput(part.text, part.metadata);
      if (task && task.status !== 'running') return [{
        ...base, nativeTask: task,
        ...transcriptNotice('agent', task.status === 'error' ? 'Agent failed' : task.status === 'stopped' ? 'Agent stopped' : 'Agent finished',
          task.detail, task.status === 'error' ? 'danger' : task.status === 'completed' ? 'success' : 'info'),
      }];
      const skill = part.metadata?.skillName ?? /^<skill_content name="([^"<>]+)">/.exec(part.text)?.[1];
      if (typeof skill === 'string' && skill.trim())
        return [{ ...base, ...transcriptNotice('skill', 'Loaded skill ' + skill) }];
      const notice = part.metadata?.noticeKind;
      if (notice === 'interruption') return [{ ...base, ...transcriptNotice('interruption', 'OpenCode stopped') }];
      if (notice === 'compaction') return [{ ...base, ...transcriptNotice('compaction', 'Context compaction failed', part.text, 'danger') }];
      if (notice === 'model') return [{ ...base, ...transcriptNotice('model', 'Switched model', part.text) }];
      if (part.text.trim()) return [{
        ...base, ...transcriptNotice('notification', 'OpenCode context update', part.text),
      }];
      return [];
    }
    return [
      {
        ...base,
        kind:
          part.type === 'reasoning'
            ? 'thinking'
            : message?.role === 'user'
              ? 'user'
              : 'assistant',
        content: part.text,
        ...(part.type === 'text' &&
        message?.role === 'assistant' &&
        message.agent === 'plan'
          ? { contentType: 'plan' as const }
          : {}),
        ...(part.type === 'text' ? { isSynthetic: part.synthetic } : {}),
      },
    ];
  }
  if (
    part.type === 'file' &&
    /^data:image\/(png|jpeg|gif|webp);base64,/.test(part.url)
  ) {
    const [header, data] = part.url.split(',');
    return [
      {
        ...base,
        kind: message?.role === 'user' ? 'user' : 'assistant',
        images: [{ mediaType: header.slice(5, -7) as 'image/png', data }],
      },
    ];
  }
  if (part.type === 'tool') {
    const canonical = canonicalizeAgentTool(part.tool, part.state.input);
    const nativeTask = canonical.toolKind === 'task_agent' ? openCodeTask(part.state) : undefined;
    const tool = {
      ...base,
      ...canonical,
      toolUseId: part.callID,
      toolName: canonical.toolDisplayName,
      providerToolName: part.tool,
      providerToolInput: part.state.input,
      ...(nativeTask ? { nativeTask } : {}),
    };
    const items: ClaudeTranscriptItem[] = [{ ...tool, kind: 'tool_use' }];
    if (part.state.status === 'completed' || part.state.status === 'error') {
      const metadata = part.state.metadata;
      const exit = metadata?.exitCode ?? metadata?.exit;
      items.push({
        ...tool,
        id: `${part.id}:result`,
        kind: 'tool_result',
        content:
          part.state.status === 'error' ? part.state.error : part.state.output,
        isError: part.state.status === 'error',
        ...(canonical.toolKind === 'bash' && typeof exit === 'number' && Number.isSafeInteger(exit) ?
          { providerToolResult: { exitCode: exit } } : {}),
        timestamp: Number.isFinite(part.state.time.end) ? new Date(part.state.time.end).toISOString() : timestamp,
      });
    }
    return items;
  }
  if (part.type === 'compaction')
    return [
      {
        ...base, ...transcriptNotice('compaction', 'Context compacted'),
      },
    ];
  return [];
}

// OpenCode 2.4 wraps child handoffs as
// `<background-result kind="subagent" sessionID=… state=… description=…>\nBODY\n</background-result>`.
// Only the outer envelope is removed: the body is child output and may itself contain markup,
// including a literal closing tag, so the match is anchored to the start and the final closing tag.
const BACKGROUND_RESULT =
  /^<background-result kind="subagent" sessionID="(ses_[\w-]{1,252})" state="(running|completed|error|failed|stopped|interrupted)"(?: description="[^"\r\n]*")?>\r?\n(?:([\s\S]*?)\r?\n)?<\/background-result>\s*$/;
const SUBAGENT_RESULT =
  /^<subagent sessionID="(ses_[\w-]{1,252})" state="(running|completed|error|failed|stopped|interrupted)"(?: description="[^"\r\n]*")?>\r?\n([\s\S]*?)\r?\n<\/subagent>\s*$/;

function openCodeTaskOutput(output: string, metadata?: Record<string, unknown>): ClaudeTranscriptItem['nativeTask'] {
  const task = /^<task id="(ses_[\w-]{1,252})" state="(running|completed|error|stopped)">\r?\n/.exec(output);
  const envelope =
    BACKGROUND_RESULT.exec(output) ?? SUBAGENT_RESULT.exec(output);
  // OpenCode's synthetic-part metadata names the owning child; an envelope for another session is
  // not treated as this child's handoff.
  const owner = metadata?.source === 'subagent' ? metadata.childID : undefined;
  const agent =
    envelope && (owner === undefined || owner === envelope[1])
      ? envelope
      : null;
  const agentId = agent?.[1] ?? task?.[1] ?? owner;
  const state = agent?.[2] ?? task?.[2] ?? metadata?.state;
  if (typeof agentId !== 'string' || !/^ses_[\w-]{1,252}$/.test(agentId)) return;
  const status = state === 'error' || state === 'failed' ? 'error' :
    state === 'stopped' || state === 'interrupted' ? 'stopped' :
    state === 'completed' ? 'completed' : state === 'running' ? 'running' : undefined;
  if (!status) return;
  const detail =
    status === 'running'
      ? undefined
      : agent
        ? agent[3] || undefined
        : (/<task_(?:result|error)>\s*([\s\S]*?)\s*<\/task_(?:result|error)>/.exec(
            output,
          )?.[1] ?? (metadata?.source === 'subagent' ? output : undefined));
  return { agentId, provider: 'opencode', status, detail: detail?.trim().slice(0, 4000) };
}

function openCodeTask(state: Extract<Part, { type: 'tool' }>['state']): ClaudeTranscriptItem['nativeTask'] {
  const metadata = 'metadata' in state ? state.metadata : undefined;
  const output = state.status === 'completed' ? state.output : state.status === 'error' ? state.error : '';
  const notification = openCodeTaskOutput(output);
  const legacy = /^task_id:\s*(ses_[\w-]+)/.exec(output) ??
    /^The subagent is working in the background \(sessionID: (ses_[\w-]+)\)\./.exec(output);
  const agentId = metadata?.sessionId ?? metadata?.sessionID ?? notification?.agentId ?? legacy?.[1] ?? state.input.task_id;
  if (typeof agentId !== 'string' || !/^ses_[\w-]+$/.test(agentId) || agentId.length > 256) return;
  const model = asRecord(metadata?.model);
  const providerID = model.providerID;
  const modelID = model.modelID ?? model.id;
  const status = state.status === 'error' ? 'error' : notification?.status ??
    (state.status !== 'completed' || metadata?.background === true ||
      state.input.background === true || metadata?.status === 'running' ? 'running' : 'completed');
  const detail = status !== 'running' && output
    ? (notification?.detail ?? output.replace(/^task_id:[^\n]*\n+/, '')).slice(0, 720)
    : undefined;
  return {
    agentId, provider: 'opencode', status, detail,
    ...(typeof providerID === 'string' && typeof modelID === 'string' ? { model: providerID + '/' + modelID } : {}),
  };
}

/** The assignment from the parent's first call that opened `agentId`, from saved parent history. */
export function openCodeChildAssignment(
  parentHistory: readonly ClaudeTranscriptItem[],
  agentId: string,
): string | undefined {
  const call = parentHistory.find(
    (item) => item.kind === 'tool_use' && item.nativeTask?.agentId === agentId,
  );
  const prompt = asRecord(call?.providerToolInput).prompt;
  return typeof prompt === 'string' ? prompt : undefined;
}

/** OpenCode opens every child session with this line followed by the parent's assignment. */
const CHILD_PREAMBLE = 'You are a subagent spawned by another session.\n';

/**
 * The child inspector pins the assignment separately, so the generated opening prompt only
 * repeats it. Remove that row when it is exactly the preamble plus the known assignment; any
 * other opening text, attachments or later prompts are user-visible content and are kept.
 */
export function withoutChildAssignmentEcho(
  history: ClaudeTranscriptItem[],
  opening: Message | undefined,
  assignment: string | undefined,
): ClaudeTranscriptItem[] {
  if (opening?.role !== 'user' || !assignment) return history;
  const rows = history.filter(
    (item) => item.transcriptMessageId === opening.id,
  );
  const [row] = rows;
  if (
    rows.length !== 1 ||
    row.kind !== 'user' ||
    row.images?.length ||
    row.content !== CHILD_PREAMBLE + assignment
  )
    return history;
  return history.filter((item) => item !== row);
}

export function openCodePermission(
  request: PermissionRequest,
): ClaudePermissionRequest {
  const canonical = canonicalizeAgentTool(request.permission, request.metadata);
  return {
    requestId: request.id,
    toolUseId: request.tool?.callID ?? request.id,
    toolName: canonical.toolDisplayName,
    providerToolName: request.permission,
    ...canonical,
    input: canonical.toolInput,
    providerInput: request.metadata,
    description: request.patterns.join('\n'),
    createdAt: new Date().toISOString(),
  };
}

export function openCodeQuestion(
  request: OpenCodeFormRequest,
): ClaudeUserInputRequest {
  if (request.fields) {
    const external = request.fields.find((field) => field.type === 'external');
    const fields = request.fields.filter(
      (field) => field.type !== 'external' && !field.hidden,
    );
    return {
      requestId: request.id,
      serverName: 'OpenCode',
      message: request.title ?? 'OpenCode needs your input.',
      createdAt: new Date().toISOString(),
      ...(external && external.type === 'external'
        ? { mode: 'url', url: external.url }
        : {}),
      requestedSchema: {
        type: 'object',
        required: fields
          .filter((field) => 'required' in field && field.required)
          .map((field) => field.key),
        properties: Object.fromEntries(
          fields.map((field) => [
            field.key,
            {
              ...field,
              type: field.type === 'multiselect' ? 'array' : field.type,
              ...('options' in field && field.options
                ? field.type === 'multiselect'
                  ? {
                      items: {
                        type: 'string',
                        enum: field.options.map((option) => option.value),
                      },
                    }
                  : { enum: field.options.map((option) => option.value) }
                : {}),
            },
          ]),
        ),
      },
    };
  }
  return {
    requestId: request.id,
    serverName: 'OpenCode',
    message: 'OpenCode needs your input.',
    createdAt: new Date().toISOString(),
    questions: request.questions.map((question, index) => ({
      id: String(index),
      question: question.question,
      header: question.header,
      options: question.options,
      multiSelect: question.multiple,
    })),
  };
}

/** Explicit user-selected policies override project defaults only for this session. */
export function openCodePermissionRules(
  mode: string | null,
): PermissionRuleset | undefined {
  if (!mode || mode === 'default') return undefined;
  const rules: PermissionRuleset = [
    {
      permission: '*',
      pattern: '*',
      action:
        mode === 'bypassPermissions'
          ? 'allow'
          : mode === 'dontAsk'
            ? 'deny'
            : 'ask',
    },
  ];
  if (mode === 'acceptEdits' || mode === 'auto') {
    for (const permission of [
      'read',
      'glob',
      'grep',
      'list',
      'edit',
      'write',
      'apply_patch',
      'todowrite',
      'todoread',
    ])
      rules.push({ permission, pattern: '*', action: 'allow' });
  }
  return rules;
}

export function openCodeModel(
  model: string | null,
): { providerID: string; modelID: string } | undefined {
  if (!model) return undefined;
  const separator = model.indexOf('/');
  if (separator < 1 || separator === model.length - 1)
    throw new Error('OpenCode model IDs must use provider/model format.');
  return {
    providerID: model.slice(0, separator),
    modelID: model.slice(separator + 1),
  };
}
