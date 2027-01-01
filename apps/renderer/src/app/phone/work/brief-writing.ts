import { WORKSPACE_BRANCH_REF_LIMIT, type WorkspaceBranch } from '@elevenex/shared';
import { boolean, id, object, text, uuid } from '../../backend/http/workspace-values';
import type { NativeWriting } from '../host/native-writing';
import { parseRoute } from '../navigation/phone-route';
import { StartDraft } from './start-draft';
import type { SavedBrief } from './work-places';

function branch(value: unknown): WorkspaceBranch | null {
  if (!value) return null;
  const raw = object(value), name = text(raw['name'], WORKSPACE_BRANCH_REF_LIMIT);
  const ref = raw['ref'] === undefined ? undefined : text(raw['ref'], WORKSPACE_BRANCH_REF_LIMIT);
  if (!name || ref === '') throw Error();
  // Only the chosen ref survives. verifyBranch checks availability again.
  return { name, ref, current: false, isDefault: false, defaultBase: null, heldTaskName: null };
}

function choice(row: WorkspaceBranch | null) {
  return row && { name: row.name, ref: row.ref };
}

export class BriefWriting {
  private readonly ids = new WeakMap<StartDraft, string>();
  constructor(private readonly writing: NativeWriting) {}

  restore() {
    return this.writing.restore('brief', data => {
      const raw = object(data), key = uuid(raw['id']), path = text(raw['path'], 128), mode = raw['mode'];
      if (parseRoute(path)?.screen !== 'new' || mode !== 'task' && mode !== 'lead' && mode !== 'plan') throw Error();
      const draft = new StartDraft();
      draft.text.set(text(raw['text'], 8000));
      draft.title.set(text(raw['title'], 160));
      if (!draft.text() && !draft.title()) throw Error();
      if (raw['project'] !== undefined) draft.project.set(id(raw['project']));
      if (raw['repo'] !== undefined) draft.repo.set(id(raw['repo']));
      draft.mode.set(mode);
      draft.branch.set(text(raw['branch'], WORKSPACE_BRANCH_REF_LIMIT));
      draft.existing.set(branch(raw['existing']));
      draft.base.set(branch(raw['base']));
      draft.manual.set(true);
      draft.recovered.set(true);
      draft.review.set(true);
      if (raw['task'] !== undefined) {
        const taskId = id(raw['task']), repoId = id(raw['repo']), projectId = id(raw['project']);
        draft.pending.set({
          taskId, projectId, mode, manual: true, projectName: 'Project #' + projectId, repository: 'Repository #' + repoId,
          source: 'Task #' + taskId, input: { repoId, name: draft.title() || 'Task #' + taskId },
          sessionId: raw['session'] === undefined ? undefined : id(raw['session']),
          taskBranch: raw['taskBranch'] === undefined ? undefined : text(raw['taskBranch'], 240),
        });
      }
      this.ids.set(draft, key);
      return { id: key, value: { path, draft, saved: boolean(raw['saved']) } };
    });
  }

  record({ path, draft }: SavedBrief, saved: boolean): void {
    const message = draft.text(), title = draft.title(), pending = draft.pending();
    let key = this.ids.get(draft);
    if (!message && !title) {
      if (key) this.writing.update('brief', key, null);
      this.ids.delete(draft);
      return;
    }
    if (!key) this.ids.set(draft, key = crypto.randomUUID());
    const route = parseRoute(path);
    this.writing.update('brief', key, {
      id: key, path, saved, text: message, title, mode: pending?.mode ?? draft.mode() ?? (route?.screen === 'new' && route.mode || 'task'),
      project: pending?.projectId ?? draft.project(), repo: pending?.input.repoId ?? draft.repo(),
      branch: draft.branch(), base: choice(draft.base()), existing: choice(draft.existing()),
      task: pending?.taskId, session: pending?.sessionId, taskBranch: pending?.taskBranch,
    });
  }
}
