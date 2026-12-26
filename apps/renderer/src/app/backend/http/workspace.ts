import {
  isWorkspacePriorityStatus, WORKSPACE_BRANCH_NAME_LIMIT, WORKSPACE_BRANCH_REF_LIMIT,
  WORKSPACE_PROJECT_IMAGE_LIMIT, type BackendResult, type WorkspaceApi, type WorkspaceRepositorySetup,
} from '@elevenex/shared';
import type { HttpClient } from './client';
import { invalidResponse, requestBackendJson } from './transport';
import {
  accepted, appearance, archiveAgents, boolean, commitPreview, commitSelection, count, detail,
  gitSummary, id, nullable, object, parseRevision, parseWorkspacePage, parseWorkspaceProjectPage,
  parseWorkspaceTask, query, required, savedCommitId, session, stage, text,
} from './workspace-values';

const base = '/api/desktop-workspace';
const defaultLimit = 768 * 1024;

function queryString(values: object): string {
  return new URLSearchParams(
    Object.entries(values)
      .filter(([, value]) => value !== undefined && value !== null)
      .map(([key, value]) => [key, String(value)]),
  ).toString();
}

function waitIdentity(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9-]{36}$/.test(value)) throw new Error('Invalid navigation request identity.');
  return value;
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
  function read<T>(scope: string, path: string, parse: (value: unknown) => T, limit = defaultLimit): Promise<BackendResult<T>> {
    return client.execute(scope, path, false, async (endpoint, signal) =>
      parse(await requestBackendJson(endpoint, { path, limit }, signal)));
  }

  function write<T>(
    scope: string,
    path: string,
    body: object | undefined,
    parse: (value: unknown) => T,
    method: 'POST' | 'PATCH' = 'POST',
    timeoutMs = 30000,
    conflictMessages?: Readonly<Record<string, string>>,
  ): Promise<BackendResult<T>> {
    const request = { path, method, body, conflictMessages, limit: defaultLimit };
    return client.execute(scope, null, true, async (endpoint, signal) =>
      parse(await requestBackendJson(endpoint, request, signal)), timeoutMs);
  }

  return {
    workspaceRevision(scope) {
      return read(scope, `${base}/revision`, parseRevision);
    },

    workspaceWait(scope, input) {
      const raw = object(input);
      if (Object.keys(raw).some(key => key !== 'after' && key !== 'requestId')) throw new Error('Invalid navigation wait arguments.');
      const after = count(raw['after']), requestId = waitIdentity(raw['requestId']);
      const path = `${base}/revision?after=${after}`;
      return client.execute(scope, `workspace-wait:${requestId}:${after}`, false, async (endpoint, signal) =>
        parseRevision(await requestBackendJson(endpoint, { path, limit: 4096 }, signal)), 30_000);
    },

    async workspaceCancelWait(scope, requestId) {
      client.cancel(scope, `workspace-wait:${waitIdentity(requestId)}`);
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
            ...(raw['apps'] === undefined ? {} : { apps: count(raw['apps']) }),
            unpushed: count(raw['unpushed']),
            ...(raw['uncommitted'] === undefined ? {} : { uncommitted: count(raw['uncommitted']) }),
          };
        },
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
      }, 30000);
    },

    workspaceGit(scope, input) {
      const taskId = id(input);
      return read(scope, `${base}/tasks/${taskId}/git`, (value) => {
        const result = gitSummary(value);
        if (result.taskId !== taskId) throw invalidResponse();
        return result;
      });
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
        type === 'commit' ? 180000 : 30000,
        {
          'branch-detached': 'This checkout is not on a branch. Check out or create a branch, then try again.',
          'commit-changes-moved': 'The staged changes or branch changed. Refresh files, review your selection, then commit again.',
          'commit-conflicts': 'Resolve the merge conflicts before committing.',
          'commit-index-locked': 'Another Git operation is using this workspace. Wait for it to finish, then try again.',
          'commit-message-failed': 'Elevenex could not write a commit message. Enter a message above and try again.',
          'commit-no-changes': 'The selected files have no changes Git can commit. Refresh the file list and review your selection.',
          'commit-rejected': 'Git rejected the commit. Check your Git name/email, commit hooks and signing setup, then try again.',
          'commit-saved-push-failed': 'Your commit was saved, but the push failed. Refresh status, then use Push to try again.',
          'git-push-authentication': 'Push failed because Git could not authenticate. Check Git credentials on this machine. For an SSH machine, unlock your local SSH key and reconnect with agent forwarding available. Your commits are still saved locally.',
          'git-push-behind': 'Push was rejected because the remote branch has newer commits. Fetch and review the remote branch before trying again. Your commits are still saved locally.',
          'git-push-failed': 'Push failed. Check the remote, network connection, repository permissions and pre-push hooks. Your commits are still saved locally.',
          'git-pull-upstream': 'The checked-out branch has no available upstream. Check its tracking branch.',
          'git-pull-fetch': 'Could not fetch the upstream branch. Check the remote, network connection and Git credentials.',
          'git-pull-fast-forward': 'Could not fast-forward the task branch. Check for divergence, worktree conflicts or local changes that would be overwritten.',
        },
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
        180000,
        {
          active_tasks: 'A task opened while this project was being deleted. Try deleting the project again.',
          project_cleanup_failed: 'Could not stop all project processes. The project was kept. Try deleting it again.',
        },
      );
    },

    workspaceProjects(scope, input) {
      const page = query(input);
      return read(
        scope,
        `${base}/projects?${queryString({ ...page, images: true, activity: true })}`,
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
      const raw = object(input),
        projectId = raw['projectId'] === null ? null : id(raw['projectId']),
        state = raw['state'] ?? 'active';
      if (state !== 'active' && state !== 'finished')
        throw new Error('Invalid task state.');
      const page = query(raw);
      return read(
        scope,
        `${base}/tasks?${queryString({ ...page, projectId, state })}`,
        (value) => {
          const result = parseWorkspacePage(value, parseWorkspaceTask);
          if (result.items.length > page.limit ||
            (projectId !== null && result.items.some(task => task.projectId !== projectId)))
            throw invalidResponse();
          return result;
        },
      );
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
      const raw = object(input);
      const taskId = id(raw['taskId']);
      const { order, state, parentSessionId, childOrder } = raw;
      if (order !== undefined && order !== 'latest') throw invalidResponse();
      const priority = state === 'priority';
      if (state !== undefined && state !== 'normal' && state !== 'archived' && !priority) throw invalidResponse();
      if (priority && (parentSessionId !== undefined || childOrder !== undefined)) throw invalidResponse();
      if (childOrder !== undefined && (childOrder !== 'nested' || typeof parentSessionId !== 'number')) throw invalidResponse();
      const nested = childOrder === 'nested';
      const pageQuery = query(raw, nested);
      const before = priority && pageQuery.cursor ? id(Number(pageQuery.cursor)) : Infinity;
      const parent = parentSessionId === undefined ? undefined : parentSessionId === null ? 'root' : id(parentSessionId);
      const params = queryString({ ...pageQuery, childOrder, parentSessionId: parent, order, state });
      return read(
        scope,
        `${base}/tasks/${taskId}/sessions?${params}`,
        (value) => {
          const result = parseWorkspacePage(value, session, nested);
          if (result.items.length > pageQuery.limit || result.items.some(item =>
            item.taskId !== taskId ||
            (typeof parentSessionId === 'number' && item.parentSessionId !== parentSessionId) ||
            (state === 'archived' && item.status !== 'archived') ||
            (state === 'normal' && item.status === 'archived')))
            throw invalidResponse();
          if (!priority) return result;
          const { parentSessions } = object(value);
          if (!Array.isArray(parentSessions) || parentSessions.length > result.items.length)
            throw invalidResponse();
          const next = result.nextCursor === null ? 0 : id(Number(result.nextCursor));
          if (next >= before || result.items.some(item => item.id >= before || item.id < next))
            throw invalidResponse();
          const ids = new Set(result.items.map(item => item.id));
          const referencedParents = new Set(result.items.map(item => item.parentSessionId));
          if (ids.size !== result.items.length || result.items.some(item =>
            !isWorkspacePriorityStatus(item.turnStatus ?? item.status) || item.status === 'archived'))
            throw invalidResponse();
          const parents = parentSessions.map(session);
          for (const parent of parents) {
            if (parent.taskId !== taskId || parent.status === 'archived' || ids.has(parent.id) || !referencedParents.has(parent.id))
              throw invalidResponse();
            ids.add(parent.id);
          }
          return { ...result, parentSessions: parents };
        },
      );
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
        130_000,
      ).then((result) => {
        if (!result.ok && result.error.code === 'http') {
          const message =
            result.error.status === 409
              ? 'Project setup conflicts with an existing folder or project. Check the repository selection.'
              : result.error.status === 400
                ? 'Project could not be created. Check the repository folders, Git access and permissions.'
                : result.error.message;
          return { ok: false, error: { ...result.error, message } };
        }
        return result;
      });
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
        if (moved.id !== sessionId || moved.taskId !== taskId || moved.parentSessionId !== parentSessionId) throw invalidResponse();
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
