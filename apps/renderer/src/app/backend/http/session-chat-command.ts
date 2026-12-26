import {
  isSessionChatDeliveryId,
  type ChatAttachmentUpload,
  type SessionChatAction,
  type SessionChatCommand,
  type SessionChatCommandReply,
  type Theme,
} from '@elevenex/shared';
import {
  chatObject, chatText, defaultRevision, invalid, parseChatAction, parsePresetDefault, requestId,
} from '@elevenex/shared/backend-http';
import type { HttpClient } from './client';
import { BackendRequestError, requestBackendJson } from './transport';

// Each reason follows “Message wasn’t sent.” in the composer.
const CHAT_CONFLICTS: Readonly<Record<string, string>> = {
  chat_message_rejected: 'The agent did not accept it.',
  chat_agent_stopped: 'The agent stopped before it was sent.',
  chat_agent_failed: 'The agent could not start.',
  chat_configuring: 'The agent settings are still being applied. Try again in a moment.',
  chat_action_in_progress: 'Another action is still in progress. Try again in a moment.',
};

function commandReply(value: unknown, action: SessionChatAction): SessionChatCommandReply {
  const reply = chatObject(value);
  if (reply['accepted'] !== true) {
    throw new BackendRequestError({
      code: 'invalid-response',
      message: 'The machine did not confirm the conversation action.',
    });
  }
  const change = reply['defaultChange'] === undefined ? undefined : chatObject(reply['defaultChange']);
  const defaultChange = change && {
    before: parsePresetDefault(change['before']),
    after: parsePresetDefault(change['after']),
  };
  if (defaultChange) {
    if (action.type !== 'preset-default' && !(action.type === 'save-preset' && action.makeDefault)) throw invalid();
    const expected = action.type === 'preset-default' ? action.expectedRevision : action.expectedDefaultRevision;
    if (defaultChange.after.id !== action.id || defaultChange.before.revision !== expected) throw invalid();
  }
  if (action.type === 'preset-delete') {
    const removal = chatObject(reply['presetRemoval']);
    const position = removal['position'];
    if (typeof position !== 'number' || !Number.isInteger(position) || position < 0 || position >= 24) throw invalid();
    return { accepted: true, presetRemoval: { position, revision: defaultRevision(removal['revision']) } };
  }
  if (reply['presetRemoval'] !== undefined) throw invalid();
  return { accepted: true, ...(defaultChange ? { defaultChange } : {}) };
}

export function sendCommand(
  client: HttpClient, scope: string, path: string, input: SessionChatCommand, theme: () => Theme,
) {
  const action = parseChatAction(input.action);
  const { deliveryId } = input;
  if (deliveryId !== undefined && (action.type !== 'send' || !isSessionChatDeliveryId(deliveryId))) {
    throw new Error('Invalid conversation delivery ID.');
  }
  const body = action.type === 'send' || action.type === 'edit-prompt'
    ? { ...action, ...(deliveryId === undefined ? {} : { deliveryId }), artefactTheme: theme() }
    : action;
  return client.execute(scope, null, true, async (endpoint, signal) =>
    commandReply(await requestBackendJson(endpoint, {
      path, method: 'POST', body, limit: 4096, conflictMessages: CHAT_CONFLICTS,
    }, signal), action), action.type === 'edit-prompt' ? 60_000 : 30_000);
}

export function uploadChunk(client: HttpClient, scope: string, path: string, input: ChatAttachmentUpload) {
  const id = requestId(input.id);
  const name = chatText(input.name, 255);
  const data = chatText(input.data, 699052);
  const { size, offset } = input;
  if (!name || !Number.isSafeInteger(size) || size < 0 || size > 20 * 1024 * 1024 ||
      !Number.isSafeInteger(offset) || offset < 0 || offset > size ||
      data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) {
    throw new Error('Invalid attachment chunk.');
  }
  // The composer sends padded Base64. Count bytes without decoding and copying each chunk.
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  const next = offset + data.length / 4 * 3 - padding;
  if (next > size) throw new Error('Invalid attachment chunk.');
  // Chunks are cancellable independently from the final, non-replayable send.
  const key = `session-chat:${requestId(input.requestId)}:${path}:attachments:${id}:${offset}`;
  return client.execute(scope, key, false, async (endpoint, signal) => {
    const reply = chatObject(await requestBackendJson(endpoint, {
      path: path + '/attachments', method: 'POST', body: { id, name, size, offset, data }, limit: 8192,
    }, signal));
    const location = reply['path'] === null ? null : chatText(reply['path'], 4000);
    if (reply['id'] !== id || reply['offset'] !== next || (next === size ? !location : location !== null)) throw invalid();
    return { id, offset: next, path: location };
  }, 30_000);
}
