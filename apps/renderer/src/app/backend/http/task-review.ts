import type { TaskReviewApi, TaskReviewRead } from '@elevenex/shared';
import { requestId } from '@elevenex/shared/backend-http';
import type { HttpClient } from './client';
import { requestBackendJson } from './transport';
import { reviewRead, reviewPage, reviewFileRead, reviewFilePage } from './task-review-values';

function queryFor(input: TaskReviewRead): URLSearchParams {
  const query = new URLSearchParams({ comparison: input.comparison, offset: String(input.offset) });
  if (input.revision) query.set('revision', input.revision);
  if (input.forceLoad) query.set('forceLoad', '1');
  return query;
}

export function createTaskReviewApi(client: HttpClient): TaskReviewApi {
  return {
    taskReviewList(scope, value) {
      const input = reviewRead(value);
      const query = queryFor(input);
      if (input.query) query.set('query', input.query);
      const path = `/api/desktop-workspace/tasks/${input.taskId}/review/files?${query}`;
      return client.execute(scope, `task-review:${input.requestId}:${path}`, false, async (endpoint, signal) =>
        reviewPage(await requestBackendJson(endpoint, { path, limit: 4 * 1024 * 1024 }, signal), input), 30000);
    },
    taskReviewFile(scope, value) {
      const input = reviewFileRead(value);
      const query = queryFor(input);
      query.set('path', input.path);
      if (input.fileRevision) query.set('fileRevision', input.fileRevision);
      if (input.forceFileLoad) query.set('forceFileLoad', '1');
      if (input.context) {
        query.set('edge', input.context.edge);
        query.set('skip', String(input.context.skip));
        query.set('count', String(input.context.count));
      }
      const path = `/api/desktop-workspace/tasks/${input.taskId}/review/file?${query}`;
      return client.execute(scope, `task-review:${input.requestId}:${path}`, false, async (endpoint, signal) =>
        reviewFilePage(await requestBackendJson(endpoint, { path, limit: 256 * 1024 }, signal), input), 30000);
    },
    async taskReviewCancel(scope, id) {
      client.cancel(scope, 'task-review:' + requestId(id));
    },
  };
}
