import {
  isSessionChatDeliveryId,
  SESSION_CHAT_FULL_TIMELINE_BYTES,
  SESSION_CHAT_PROMPT_LIMIT,
  SESSION_CHAT_TURN_WORK_BATCH_BYTES,
  SESSION_CHAT_TURN_WORK_LIMIT,
  type SessionChatApi,
  type SessionChatDelivery,
  type SessionChatTarget,
  type Theme,
} from '@elevenex/shared';
import {
  chatCacheProof, invalid, parseChangesPage, parseChatSlashReply,
  chatId, chatObject, chatText, defaultRevision, deferredToolDetails, parseChatAgentPage, parseChatCatalog,
  parseChatPage, parseChatTextSource, parseToolDetailsRead, parseToolDetailsReply,
  parseTurnWorkPage, parseTurnWorkRead, requestId,
} from '@elevenex/shared/backend-http';
import type { HttpClient } from './client';
import { sendCommand, uploadChunk } from './session-chat-command';
import { requestBackendJson } from './transport';

function chatPath({ taskId, sessionId }: SessionChatTarget): string {
  return '/api/desktop-workspace/tasks/' + chatId(taskId) + '/sessions/' + chatId(sessionId) + '/chat';
}

function providerId(value: unknown): string {
  const provider = chatText(value, 64);
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(provider)) throw new Error('Invalid harness.');
  return provider;
}

function systemTheme(): Theme {
  return globalThis.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function createSessionChatApi(client: HttpClient, theme: () => Theme = systemTheme): SessionChatApi {
  // Cancellation addresses a request group. Only identical resources and query options may share a read.
  function read<T>(
    scope: string, input: SessionChatTarget & { readonly requestId: string }, suffix: string,
    limit: number, parse: (reply: unknown) => T, timeoutMs?: number,
  ) {
    const path = chatPath(input) + suffix;
    const key = 'session-chat:' + requestId(input.requestId) + ':' + path;
    return client.execute(scope, key, false, async (endpoint, signal) =>
      parse(await requestBackendJson(endpoint, { path, limit }, signal)), timeoutMs);
  }

  return {
    async sessionChatCancel(scope, id) {
      client.cancel(scope, 'session-chat:' + requestId(id));
    },

    sessionChatCommand(scope, input) {
      return sendCommand(client, scope, chatPath(input), input, theme);
    },

    sessionChatUpload(scope, input) {
      return uploadChunk(client, scope, chatPath(input), input);
    },

    sessionChatDelivery(scope, input) {
      const { taskId, sessionId, deliveryId } = input;
      if (!isSessionChatDeliveryId(deliveryId)) throw new Error('Invalid conversation delivery ID.');
      return read<SessionChatDelivery>(scope, input, '/delivery/' + deliveryId, 1024, value => {
        const reply = chatObject(value);
        const status = reply['status'];
        if (reply['taskId'] !== taskId || reply['sessionId'] !== sessionId || reply['deliveryId'] !== deliveryId ||
            (status !== null && status !== 'pending' && status !== 'accepted' && status !== 'failed' && status !== 'unconfirmed')) {
          throw invalid();
        }
        return { taskId, sessionId, deliveryId, status };
      }, 3000);
    },

    sessionChatRead(scope, input) {
      const { taskId, sessionId, loadingMode, summarizeCompleted, summarizeRecent, opening, before, following, after } = input;
      const query = new URLSearchParams();
      if (loadingMode !== undefined && loadingMode !== 'window' && loadingMode !== 'progressive')
        throw new Error('Invalid conversation loading mode.');
      if (loadingMode) query.set('loadingMode', loadingMode);
      if (summarizeCompleted !== undefined && (summarizeCompleted !== true || loadingMode !== 'progressive'))
        throw new Error('Invalid completed turn view.');
      if (summarizeCompleted) query.set('summarizeCompleted', '1');
      if (summarizeRecent !== undefined && (summarizeRecent !== true || !summarizeCompleted))
        throw new Error('Invalid recent turn view.');
      if (summarizeRecent) query.set('summarizeRecent', '1');
      const deferDetails = deferredToolDetails(input.deferToolDetails);
      if (deferDetails) query.set('deferToolDetails', '1');
      if (opening !== undefined && (opening !== true || !summarizeCompleted || !deferDetails ||
          before !== undefined || following !== undefined || after !== undefined))
        throw new Error('Invalid conversation opening.');
      if (opening) query.set('opening', '1');
      const known = chatCacheProof(input.known, opening);
      if (known) query.set('known', known);
      if (after !== undefined) query.set('after', chatText(after, 200));
      if (before !== undefined) query.set('before', chatText(before));
      if (following !== undefined && (after !== undefined || before !== undefined))
        throw new Error('Choose one conversation cursor.');
      if (following !== undefined) query.set('following', chatText(following));
      return read(scope, input, '?' + query, 4 * 1024 * 1024, value =>
        parseChatPage(value, taskId, sessionId, loadingMode, summarizeCompleted, deferDetails, opening, known), 15_000);
    },

    sessionChatTurnWork(scope, value) {
      const input = parseTurnWorkRead(value);
      const { turnId, revision, offset, limit } = input;
      const query = new URLSearchParams({ turnId, revision, offset: String(offset) });
      if (input.deferToolDetails) query.set('deferToolDetails', '1');
      if (limit !== undefined) query.set('limit', String(limit));
      if (input.timeline) query.set('timeline', '1');
      // Older engines ignore complete and return a first page. Continuations keep the legacy contract.
      const complete = input.timeline && offset === 0;
      if (complete) query.set('complete', '1');
      const bytes = complete ? SESSION_CHAT_FULL_TIMELINE_BYTES
        : (limit ?? 0) > SESSION_CHAT_TURN_WORK_LIMIT ? SESSION_CHAT_TURN_WORK_BATCH_BYTES + 16 * 1024 : 512 * 1024;
      return read(scope, input, '/turn-work?' + query, bytes, reply => parseTurnWorkPage(reply, input), 15_000);
    },

    sessionChatToolDetails(scope, value) {
      const input = parseToolDetailsRead(value);
      const { item, result } = input;
      const query = new URLSearchParams({ itemId: item.id, revision: item.revision });
      if (input.turnId) query.set('turnId', input.turnId);
      if (result) {
        query.set('resultId', result.id);
        query.set('resultRevision', result.revision);
      }
      return read(scope, input, '/tool-details?' + query, 512 * 1024, reply => parseToolDetailsReply(reply, input), 15_000);
    },

    sessionChatAgent(scope, input) {
      const agentId = chatText(input.agentId, 256);
      if (!/^[\w-]{1,256}$/.test(agentId)) throw new Error('Invalid agent.');
      const query = new URLSearchParams({ agentId });
      if (input.before !== undefined) {
        const before = chatText(input.before, 2000);
        if (!/^[\w-]+$/.test(before)) throw new Error('Invalid agent cursor.');
        query.set('before', before);
      }
      return read(scope, input, '/agent?' + query, 1024 * 1024, reply => parseChatAgentPage(reply, agentId));
    },

    sessionChatCatalog(scope, input) {
      const provider = providerId(input.provider);
      if (input.refresh !== undefined && typeof input.refresh !== 'boolean') throw new Error('Invalid catalog refresh.');
      const query = new URLSearchParams({ provider });
      if (input.refresh) query.set('refresh', '1');
      return read(scope, input, '/catalog?' + query, 256 * 1024, reply => parseChatCatalog(reply, provider));
    },

    sessionChatSlash(scope, input) {
      const { taskId, sessionId } = input;
      const provider = providerId(input.provider);
      const query = new URLSearchParams({ provider });
      return read(scope, input, '/slash?' + query, 512 * 1024, reply =>
        parseChatSlashReply(reply, { taskId, sessionId, provider }), 15_000);
    },

    sessionChatChanges(scope, input) {
      const turnId = chatText(input.turnId);
      const { offset, lineOffset = 0, source = 'net' } = input;
      const path = input.path === undefined ? undefined : chatText(input.path);
      const revision = input.revision === undefined ? undefined : defaultRevision(input.revision);
      if ((source !== 'net' && source !== 'provider' && source !== 'command') ||
          !turnId || path === '' || !Number.isSafeInteger(offset) || offset < 0 ||
          !Number.isSafeInteger(lineOffset) || lineOffset < 0) throw new Error('Invalid review window.');
      const query = new URLSearchParams({ turnId, offset: String(offset), lineOffset: String(lineOffset) });
      if (path !== undefined) query.set('path', path);
      if (input.query !== undefined) query.set('query', chatText(input.query, 200));
      if (source !== 'net') query.set('source', source);
      if (revision !== undefined) query.set('revision', revision);
      return read(scope, input, '/changes?' + query, 512 * 1024, reply => {
        const page = parseChangesPage(reply, turnId, path, source);
        if ((path === undefined && page.offset !== offset) ||
            (revision !== undefined && page.revision !== revision) ||
            (page.content?.nextOffset != null && page.content.nextOffset !== lineOffset + page.content.lines.length))
          throw invalid();
        return page;
      });
    },

    sessionChatPromptEdit(scope, input) {
      const { taskId, sessionId } = input;
      const itemId = chatText(input.itemId);
      if (!itemId.trim()) throw new Error('Invalid prompt ID.');
      const query = new URLSearchParams({ itemId });
      return read(scope, input, '/prompt-edit?' + query, 400 * 1024, value => {
        const reply = chatObject(value);
        const laterPrompts = reply['laterPrompts'], keepsContext = reply['keepsContext'];
        if (reply['taskId'] !== taskId || reply['sessionId'] !== sessionId || reply['itemId'] !== itemId ||
            typeof laterPrompts !== 'number' || !Number.isSafeInteger(laterPrompts) || laterPrompts < 0 ||
            typeof keepsContext !== 'boolean') throw invalid();
        return { taskId, sessionId, itemId, laterPrompts, keepsContext,
          text: chatText(reply['text'], SESSION_CHAT_PROMPT_LIMIT), revision: defaultRevision(reply['revision']) };
      }, 15_000);
    },

    sessionChatContent(scope, input) {
      const { part, offset } = input;
      const itemId = chatText(input.itemId);
      const source = input.textSource === undefined ? undefined : parseChatTextSource(input.textSource);
      if ((part !== 'input' && part !== 'text') || !Number.isSafeInteger(offset) || offset < 0 ||
          (source && (part !== 'text' || offset >= source.total))) throw new Error('Invalid content window.');
      const query = new URLSearchParams({
        itemId, part, offset: String(offset),
        ...(source ? { revision: source.revision, total: String(source.total) } : {}),
      });
      return read(scope, input, '/content?' + query, 128 * 1024, value => {
        const reply = chatObject(value);
        const text = chatText(reply['text'], 16000);
        const total = reply['total'], nextOffset = reply['nextOffset'];
        if (reply['itemId'] !== itemId || reply['part'] !== part || reply['offset'] !== offset ||
            typeof total !== 'number' || !Number.isSafeInteger(total) || offset + text.length > total ||
            (nextOffset === null ? offset + text.length !== total : !text.length || nextOffset !== offset + text.length || nextOffset >= total) ||
            (source && (reply['revision'] !== source.revision || total !== source.total))) throw invalid();
        return { itemId, part, offset, total, nextOffset: nextOffset === null ? null : offset + text.length, text,
          ...(source ? { revision: source.revision } : {}) };
      });
    },

    sessionChatMedia(scope, input) {
      const itemId = chatText(input.itemId);
      const mediaId = chatText(input.mediaId, 2);
      if (!itemId || !/^\d{1,2}$/.test(mediaId)) throw new Error('Invalid media reference.');
      const query = new URLSearchParams({ itemId, mediaId });
      const limit = 28 * 1024 * 1024;
      return read(scope, input, '/media?' + query, limit, value => {
        const reply = chatObject(value);
        const source = chatText(reply['source'], limit);
        if (reply['itemId'] !== itemId || reply['mediaId'] !== mediaId ||
            !/^data:(?:image\/(?:png|jpeg|gif|webp)|video\/(?:mp4|webm|ogg));base64,[A-Za-z0-9+/]+={0,2}$/.test(source))
          throw invalid();
        return { itemId, mediaId, source };
      });
    },
  };
}
