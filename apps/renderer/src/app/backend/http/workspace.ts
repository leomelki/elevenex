import {
  WORKSPACE_BRANCH_NAME_LIMIT, WORKSPACE_BRANCH_REF_LIMIT,
  WORKSPACE_PROJECT_IMAGE_LIMIT, type BackendResult, type WorkspaceApi, type WorkspaceRepositorySetup,
} from '@elevenex/shared';
import { presetId } from '@elevenex/shared/backend-http';
import type { HttpClient } from './client';
import { checkoutReadMs } from './request-lifetime';
import { invalidResponse, requestBackendJson } from './transport';
import {
  accepted, appearance, archiveAgents, boolean, commitPreview, commitSelection, count, detail,
  gitSummary, id, nullable, object, parseWorkspacePage, parseWorkspaceProjectPage,
  parseWorkspaceTask, parseWorkspaceTaskPage, query, required, savedCommitId, session, stage, text,
} from './workspace-values';
import { leadDetail, leadPage, leadReceipt } from './leads';
import { startOptions, startReceipt, startRequest } from './start';
import { workspaceEvents } from './workspace-events';

const base = '/api/desktop-workspace';
const defaultLimit = 768 * 1024;
// Both can clone repositories before they answer.
const projectSetupMs = 130_000;

function queryString(values: object): string {
  return new URLSearchParams(
    Object.entries(values)
      .filter(([, value]) => value !== undefined && value !== null)
      .map(([key, value]) => [key, String(value)]),
  ).toString();
}

function taskFor(value: unknown, taskId: number) {
  const task = parseWorkspaceTask(value);
  if (task.id !== taskId) throw invalidResponse();
  return task;
}

function projectFor(value: unknown, projectId: number) {
  const result = detail(value);
  if (result.project.id !== projectId) throw invalidResponse();
  return result;
}

/** Scope-bound domain requests. The transport owns cancellation and in-flight reads. */
export function createWorkspaceApi(client: HttpClient): WorkspaceApi {
  function read<T>(scope: string, path: string, parse: (value: unknown) => T, limit = defaultLimit, timeoutMs?: number): Promise<BackendResult<T>> {
    return client.execute(scope, path, false, async (endpoint, signal) =>
      parse(await requestBackendJson(endpoint, { path, limit }, signal)), timeoutMs);
  }

  function write<T>(
    scope: string,
    path: string,
    body: object | undefined,
    parse: (value: unknown) => T,
    method: 'POST' | 'PATCH' = 'POST',
    timeoutMs = 30_000,
  ): Promise<BackendResult<T>> {
    const request = { path, method, body, limit: defaultLimit };
    return client.execute(scope, null, true, async (endpoint, signal) =>
      parse(await requestBackendJson(endpoint, request, signal)), timeoutMs);
  }

  return {
    workspaceEvents: (scope, watch, receive) => workspaceEvents(client, scope, watch, receive),

    workspaceLeads(scope, before, task, options) {
      if (options?.keep && options.keep.length > 64) throw new Error('Keep at most two older pages of goals.');
      const cursor = queryString({ before: before === undefined ? undefined : id(before), task: task === undefined ? undefined : id(task),
        project: options?.project === undefined ? undefined : id(options.project),
        keep: options?.keep?.length ? options.keep.map(id).join(',') : undefined });
      return read(scope, base + '/leads' + (cursor ? '?' + cursor : ''), leadPage, 4 * 1024 * 1024);
    },
    workspaceLead: (scope, task) => read(scope, base + '/leads/' + id(task), value => leadDetail(value, task)),
    workspaceChangeLead(scope, request) {
      id(request.task); count(request.revision); required(request.requestId, 128);
      return write(scope, base + '/leads', request, value => leadReceipt(value, request.task), 'POST', 125_000);
    },

    workspaceStartOptions(scope, input) {
      const provider = input.provider === undefined ? undefined : presetId(input.provider);
      const wait = input.wait !== undefined && boolean(input.wait) ? 1 : undefined;
      const query = queryString({ provider, wait });
      return read(scope, base + '/start' + (query ? '?' + query : ''), value => startOptions(value, provider), 2 * 1024 * 1024);
    },
    workspaceStart(scope, input) {
      const request = startRequest(input);
      return write(scope, base + '/start', request, value => {
        const receipt = startReceipt(value);
        if (request.projectId !== undefined && receipt.project !== request.projectId) throw invalidResponse();
        return receipt;
      }, 'POST', projectSetupMs);
    },

    workspaceClosePreview(scope, input) {
      const taskId = id(input);
      return read(
        scope,
        `${base}/tasks/${taskId}/close-preview`,
        (value) => {
          const raw = object(value);
          if (raw['taskId'] !== taskId) throw invalidResponse();
          return {
            taskId,
            sessions: count(raw['sessions']),
            running: count(raw['running']),
            terminals: count(raw['terminals']),
            actions: count(raw['actions']),
            apps: count(raw['apps']),
            unpushed: count(raw['unpushed']),
            uncommitted: count(raw['uncommitted']),
          };
        },
        defaultLimit,
        checkoutReadMs,
      );
    },

    workspaceCommitPreview(scope, input) {
      const raw = object(input), taskId = id(raw['taskId']), selection = commitSelection(raw);
      const cursor = raw['cursor'] === undefined ? undefined : required(raw['cursor'], 9);
      if (cursor && !/^[1-9]\d{0,8}$/.test(cursor)) throw invalidResponse();
      const body = { ...selection, query: raw['query'] === undefined ? '' : text(raw['query'], 4096), ...(cursor ? { cursor } : {}) };
      const key = JSON.stringify(['commit-preview', taskId, body]);
      return client.execute(scope, key, false, async (endpoint, signal) => {
        const path = `${base}/tasks/${taskId}/commit-preview`;
        const result = commitPreview(await requestBackendJson(endpoint, { path, method: 'POST', body, limit: defaultLimit }, signal));
        if (result.taskId !== taskId) throw invalidResponse();
        return result;
      }, checkoutReadMs);
    },

    workspaceGit(scope, input) {
      const taskId = id(input);
      return read(scope, `${base}/tasks/${taskId}/git`, (value) => {
        const result = gitSummary(value);
        if (result.taskId !== taskId) throw invalidResponse();
        return result;
      }, defaultLimit, checkoutReadMs);
    },

    workspaceGitAction(scope, input) {
      const raw = object(input),
        taskId = id(raw['taskId']),
        type = raw['type'];
      if (raw['selection'] !== undefined && (typeof raw['revision'] !== 'string' || !/^[a-f0-9]{64}$/.test(raw['revision']))) throw invalidResponse();
      if (
        type !== 'commit' &&
        type !== 'push' &&
        type !== 'sync' &&
        type !== 'rename-branch'
      )
        throw new Error('Unsupported git action.');
      return write(
        scope,
        `${base}/tasks/${taskId}/git`,
        {
          type,
          ...(type === 'commit'
            ? { message: text(raw['message'], 4000), ...(raw['selection'] === undefined ? {} : { selection: commitSelection(raw['selection']), revision: required(raw['revision'], 64) }), ...(raw['push'] === undefined ? {} : { push: boolean(raw['push']) }) }
            : {}),
          ...(type === 'rename-branch'
            ? { branchName: required(raw['branchName'], 240) }
            : {}),
        },
        value => { const result = gitSummary(value); if (result.taskId !== taskId) throw invalidResponse(); return result; },
        'POST',
        180_000,
      );
    },

    workspaceRestoreProject(scope, input) {
      return write(
        scope,
        `${base}/projects/${id(input)}/restore`,
        undefined,
        accepted,
      );
    },

    workspaceDeleteProject(scope, input) {
      return write(
        scope,
        `${base}/projects/${id(input)}/delete`,
        undefined,
        accepted,
        'POST',
        180_000,
      );
    },

    workspaceProjects(scope, input) {
      const page = query(input), project = input.project === undefined ? undefined : id(input.project);
      return read(
        scope,
        `${base}/projects?${queryString({ ...page, project })}`,
        value => {
          const result = parseWorkspaceProjectPage(value);
          if (result.items.length > page.limit) throw invalidResponse();
          return result;
        },
        defaultLimit + page.limit * WORKSPACE_PROJECT_IMAGE_LIMIT,
      );
    },

    workspaceProjectNameAvailability(scope, input) {
      return read(scope, `${base}/projects/name-availability?${new URLSearchParams({ name: required(input, 100) })}`, value => ({ available: boolean(object(value)['available']) }));
    },

    workspaceProject(scope, input) {
      const projectId = id(input);
      return read(scope, `${base}/projects/${projectId}`, value => projectFor(value, projectId));
    },

    workspaceSearchTasks(scope, input) {
      const raw = object(input), projectId = raw['projectId'] === null ? null : id(raw['projectId']);
      const query = required(raw['query'], 160).trim(), state = raw['state'];
      if (query.length < 2 || state !== 'active' && state !== 'finished') throw new Error('Invalid task search.');
      return read(scope, `${base}/task-search?${queryString({ query, projectId, state })}`, value => {
        if (!Array.isArray(value) || value.length > 24) throw invalidResponse();
        return value.map(item => {
          const row = object(item), project = id(row['projectId']);
          if (projectId !== null && project !== projectId) throw invalidResponse();
          return { id: id(row['id']), projectId: project, name: required(row['name'], 200), branchName: text(row['branchName'], 512) };
        });
      });
    },

    workspaceTasks(scope, input) {
      const { projectId, state, task, session } = input;
      const page = query(input);
      if (session !== undefined && task === undefined) throw new Error('A session needs its task.');
      return read(scope, `${base}/tasks?${queryString({ ...page, projectId, state, task, session })}`, value => {
        const result = parseWorkspaceTaskPage(value);
        if (result.items.length > page.limit || (state !== undefined && result.state !== state) ||
            (projectId !== null && result.items.some(row => row.projectId !== projectId))) throw invalidResponse();
        return result;
      }, 4 * 1024 * 1024);
    },

    workspaceTaskRequest(scope, input) {
      const raw = object(input), repoId = id(raw['repoId']), requestId = required(raw['requestId'], 100);
      return read(scope, `${base}/task-requests?${new URLSearchParams({ repoId: String(repoId), requestId })}`, value => {
        const raw = object(value), task = raw['task'] === null ? null : parseWorkspaceTask(raw['task']);
        if (task && task.repoId !== repoId) throw invalidResponse();
        return { task };
      });
    },

    workspaceTask(scope, input) {
      const taskId = id(input);
      return read(scope, `${base}/tasks/${taskId}`, value => taskFor(value, taskId));
    },

    workspaceSessions(scope, input) {
      const taskId = id(input.taskId), page = query(input), { view } = input;
      const parent = input.view === 'children' ? id(input.parentSessionId) : undefined;
      return read(scope, `${base}/tasks/${taskId}/sessions?${queryString({ ...page, view, parent })}`, value => {
        const result = parseWorkspacePage(value, session);
        if (result.items.length > page.limit || result.items.some(item => item.taskId !== taskId ||
            (item.status === 'archived') !== (view === 'archived') ||
            view !== 'archived' && item.parentSessionId !== parent)) throw invalidResponse();
        return result;
      });
    },

    workspaceCreateProject(scope, input) {
      const raw = object(input),
        additionalPaths = raw['additionalPaths'] ?? [];
      if (!Array.isArray(additionalPaths) || additionalPaths.length > 19)
        throw new Error('At most 20 repositories are allowed.');
      const paths = [
        required(raw['path'], 4096),
        ...additionalPaths.map((path) => required(path, 4096)),
      ];
      let repositorySetup: WorkspaceRepositorySetup[] | undefined;
      if (raw['repositorySetup'] !== undefined) {
        const setup = raw['repositorySetup'];
        if (!Array.isArray(setup) || setup.length !== paths.length)
          throw new Error('Invalid repository setup.');
        repositorySetup = setup.map((value, index) => {
          const entry = object(value),
            path = required(entry['path'], 4096);
          if (
            path !== paths[index] ||
            (entry['initialize'] !== undefined &&
              typeof entry['initialize'] !== 'boolean') ||
            (entry['clone'] !== undefined && entry['initialize'])
          )
            throw new Error('Invalid repository setup.');
          return {
            path,
            ...(entry['clone'] === undefined
              ? {}
              : { clone: required(entry['clone'], 4096) }),
            ...(entry['initialize'] === undefined
              ? {}
              : { initialize: boolean(entry['initialize']) }),
          };
        });
      }
      return write(
        scope,
        `${base}/projects`,
        {
          ...(repositorySetup === undefined ? {} : { repositorySetup }),
          name: required(raw['name'], 100),
          path: paths[0],
          additionalPaths: paths.slice(1),
          ...(raw['appearance'] === undefined
            ? {}
            : { appearance: appearance(raw['appearance']) }),
        },
        detail,
        'POST',
        projectSetupMs,
      );
    },

    workspaceAddRepository(scope, input) {
      const raw = object(input);
      const projectId = id(raw['projectId']);
      return write(
        scope,
        `${base}/projects/${projectId}/repositories`,
        { path: required(raw['path'], 4096) },
        value => projectFor(value, projectId),
      );
    },

    workspaceUpdateProject(scope, input) {
      const raw = object(input);
      const projectId = id(raw['projectId']);
      return write(
        scope,
        `${base}/projects/${projectId}`,
        {
          ...(raw['name'] === undefined
            ? {}
            : { name: required(raw['name'], 100) }),
          ...(raw['agentInstructions'] === undefined
            ? {}
            : { agentInstructions: text(raw['agentInstructions'], 100000) }),
          ...(raw['appearance'] === undefined
            ? {}
            : { appearance: appearance(raw['appearance']) }),
        },
        value => projectFor(value, projectId),
        'PATCH',
      );
    },

    workspaceArchiveProject(scope, input) {
      return write(
        scope,
        `${base}/projects/${id(input)}/archive`,
        undefined,
        accepted,
      );
    },

    workspaceCreateTask(scope, input) {
      const raw = object(input),
        repoId = id(raw['repoId']),
        mode = raw['mode'] ?? 'new';
      if (mode !== 'new' && mode !== 'existing')
        throw new Error('Invalid branch mode.');
      return write(
        scope,
        `${base}/tasks`,
        {
          repoId,
          name: required(raw['name'], 160),
          requestId: required(raw['requestId'], 100),
          mode,
          ...(raw['branchName'] === undefined
            ? {}
            : { branchName: required(raw['branchName'], mode === 'existing' ? WORKSPACE_BRANCH_REF_LIMIT : WORKSPACE_BRANCH_NAME_LIMIT) }),
          ...(raw['baseRef'] === undefined
            ? {}
            : { baseRef: required(raw['baseRef'], WORKSPACE_BRANCH_REF_LIMIT) }),
        },
        value => {
          const task = parseWorkspaceTask(value);
          if (task.repoId !== repoId) throw invalidResponse();
          return task;
        },
      );
    },

    workspaceDeleteSession(scope, input) {
      const raw = object(input), taskId = id(raw['taskId']), sessionId = id(raw['sessionId']);
      return write(scope, `${base}/tasks/${taskId}/sessions/${sessionId}/delete`, undefined, accepted);
    },

    workspaceArchiveSession(scope, input) {
      const raw = object(input), taskId = id(raw['taskId']), sessionId = id(raw['sessionId']);
      return write(scope, `${base}/tasks/${taskId}/sessions/${sessionId}/archive`, { confirmStop: boolean(raw['confirmStop']),
        ...(raw['includeChildren'] === undefined ? {} : { includeChildren: boolean(raw['includeChildren']) }),
        ...(raw['stopAgents'] === undefined ? {} : { stopAgents: archiveAgents(raw['stopAgents'], sessionId) }) }, accepted);
    },

    workspaceMoveSession(scope, input) {
      const raw = object(input), taskId = id(raw['taskId']), sessionId = id(raw['sessionId']);
      const parentSessionId = raw['parentSessionId'] === null ? null : id(raw['parentSessionId']);
      if (parentSessionId === sessionId) throw invalidResponse();
      return write(scope, `${base}/tasks/${taskId}/sessions/${sessionId}/parent`, { parentSessionId }, value => {
        const moved = session(value);
        if (moved.id !== sessionId || moved.taskId !== taskId || (moved.parentSessionId ?? null) !== parentSessionId) throw invalidResponse();
        return moved;
      });
    },

    workspaceRestoreSession(scope, input) {
      const raw = object(input), taskId = id(raw['taskId']), sessionId = id(raw['sessionId']);
      return write(scope, `${base}/tasks/${taskId}/sessions/${sessionId}/restore`, undefined, value => {
        const restored = session(value);
        if (restored.id !== sessionId || restored.taskId !== taskId || restored.status === 'archived') throw invalidResponse();
        return restored;
      });
    },

    workspaceCreateSession(scope, input) {
      const raw = object(input);
      const taskId = id(raw['taskId']);
      return write(
        scope,
        `${base}/sessions`,
        {
          taskId,
          ...(raw['name'] === undefined
            ? {}
            : { name: required(raw['name'], 160) }),
        },
        value => {
          const created = session(value);
          if (created.taskId !== taskId) throw invalidResponse();
          return created;
        },
      );
    },

    workspaceRenameTask(scope, input) {
      const raw = object(input);
      const taskId = id(raw['taskId']);
      return write(
        scope,
        `${base}/tasks/${taskId}`,
        { name: required(raw['name'], 160) },
        value => taskFor(value, taskId),
        'PATCH',
      );
    },

    workspaceSetStage(scope, input) {
      const raw = object(input);
      const taskId = id(raw['taskId']);
      return write(
        scope,
        `${base}/tasks/${taskId}/stage`,
        { stage: stage(raw['stage']) },
        value => taskFor(value, taskId),
        'PATCH',
      );
    },

    workspaceKeepTaskOpen(scope, input) {
      const taskId = id(input);
      return write(scope, `${base}/tasks/${taskId}/keep-open`, undefined, value => {
        const task = parseWorkspaceTask(value);
        if (task.id !== taskId || task.temporary || task.state === 'finishing' || task.state === 'finished') throw invalidResponse();
        return task;
      });
    },

    workspaceFinishTask(scope, input) {
      const raw = object(input);
      const taskId = id(raw['taskId']);
      return write(
        scope,
        `${base}/tasks/${taskId}/finish`,
        { confirmStop: boolean(raw['confirmStop']),
          ...(raw['confirmedApps'] === undefined ? {} : { confirmedApps: count(raw['confirmedApps']) }) },
        value => taskFor(value, taskId),
        'POST',
        100_000,
      );
    },

    // The optional commit binds a saved-base retry to the offer that was displayed.
    workspaceRetryTask(scope, taskId, recovery, savedCommit) {
      if (savedCommit !== undefined) {
        if (recovery !== 'use-saved-ref') throw invalidResponse();
        savedCommitId(savedCommit);
      }
      if (recovery !== undefined && recovery !== 'use-existing' && recovery !== 'snapshot' && recovery !== 'exceed-worktree-limit' && recovery !== 'restore-branch' && recovery !== 'new-workspace' && recovery !== 'use-saved-ref') throw new Error('Invalid task recovery scope arguments.');
      const targetId = id(taskId);
      const body = recovery === undefined ? undefined : { recovery, ...(savedCommit ? { savedCommit } : {}) };
      return write(scope, `${base}/tasks/${targetId}/retry`, body, value => taskFor(value, targetId));
    },

    workspaceReopenTask(scope, input) {
      const taskId = id(input);
      return write(scope, `${base}/tasks/${taskId}/reopen`, undefined, value => taskFor(value, taskId));
    },

    workspaceBranches(scope, input) {
      const raw = object(input),
        repoId = id(raw['repoId']),
        limit = raw['limit'] === undefined ? 50 : id(raw['limit']),
        includeRemote = raw['includeRemote'] === undefined ? undefined : boolean(raw['includeRemote']),
        query = raw['query'] === undefined ? '' : text(raw['query'], includeRemote ? WORKSPACE_BRANCH_REF_LIMIT : WORKSPACE_BRANCH_NAME_LIMIT);
      if (limit > 100) throw new Error('Branch limit exceeds 100.');
      return read(
        scope,
        `${base}/branches?${queryString({ repoId, query, limit, includeRemote })}`,
        (value) => {
          if (!Array.isArray(value) || value.length > limit)
            throw invalidResponse();
          return value.map((value) => {
            const branch = object(value),
              name = text(branch['name'], WORKSPACE_BRANCH_NAME_LIMIT),
              ref = branch['ref'] === undefined ? undefined : text(branch['ref'], WORKSPACE_BRANCH_REF_LIMIT),
              remoteBranch = branch['remoteBranch'] === undefined ? undefined : text(branch['remoteBranch'], WORKSPACE_BRANCH_NAME_LIMIT);
            if (ref !== undefined && ref !== `refs/heads/${name}` && ref !== `refs/remotes/${name}`)
              throw invalidResponse();
            if (remoteBranch !== undefined && (!remoteBranch || !ref?.startsWith('refs/remotes/') || !name.endsWith(`/${remoteBranch}`)))
              throw invalidResponse();
            return {
              name,
              ...(ref === undefined ? {} : { ref }),
              ...(remoteBranch === undefined ? {} : { remoteBranch }),
              current: boolean(branch['current']),
              isDefault: boolean(branch['isDefault']),
              defaultBase: nullable(branch['defaultBase'], WORKSPACE_BRANCH_REF_LIMIT),
              heldTaskName: nullable(branch['heldTaskName'], 160),
            };
          });
        },
      );
    },

    workspaceFolders(scope, input) {
      const raw = object(input),
        limit = raw['limit'] === undefined ? 20 : id(raw['limit']);
      if (limit > 50) throw new Error('Folder limit exceeds 50.');
      return read(
        scope,
        `${base}/folders?${queryString({ query: text(raw['query'], 4096), limit })}`,
        (value) => {
          if (!Array.isArray(value) || value.length > limit)
            throw invalidResponse();
          return value.map((value) => {
            const folder = object(value);
            return {
              path: text(folder['path']),
              name: text(folder['name'], 256),
              git: nullable(folder['git'], 256),
              dir: boolean(folder['dir']),
              ...(folder['clone'] === undefined
                ? {}
                : { clone: required(folder['clone'], 4096) }),
            };
          });
        },
      );
    },
  };
}
