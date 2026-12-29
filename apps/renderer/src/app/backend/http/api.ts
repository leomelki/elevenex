import type { BackendApi } from '@elevenex/shared';
import { HttpClient } from './client';
import { createSessionChatApi } from './session-chat';
import { sessionChatStream } from './session-chat-stream';
import { readImported } from './imported';
import { createInboxApi } from './inbox';
import { createWorkspaceApi } from './workspace';
import { createTaskReviewApi } from './task-review';
import { invalidResponse, requestBackendJson } from './transport';

export function createBackendApi(client: HttpClient): BackendApi {
  return {
    ...createInboxApi(client),
    ...createWorkspaceApi(client),
    ...createSessionChatApi(client),
    sessionChatStream: (scope, watch, receive) => sessionChatStream(client, scope, watch, receive),
    ...createTaskReviewApi(client),
    backendInfo(scope) {
      return client.execute(scope, '/api/info', false, async (endpoint, signal) => {
        const value = await requestBackendJson(endpoint, { path: '/api/info', limit: 16 * 1024 }, signal);
        if (!value || typeof value !== 'object' || !('backendSha' in value)
            || typeof value.backendSha !== 'string' || !/^[a-f0-9]{40}$/.test(value.backendSha))
          throw invalidResponse();
        const imported = 'imported' in value ? readImported(value.imported) : undefined;
        return { backendSha: value.backendSha, ...(imported ? { imported } : {}) };
      }, 20_000);
    },
  };
}
