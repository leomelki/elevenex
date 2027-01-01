import { boolean, id, object, text } from '../../backend/http/workspace-values';
import type { NativeWriting } from '../host/native-writing';
import { maxFileBytes, revision, safePath, sensitive } from './code-read';
import { EditorDocument } from './editor-document';

export class FileWriting {
  constructor(private readonly writing: NativeWriting, private readonly owns: (doc: EditorDocument) => boolean) {}

  restore(): EditorDocument[] {
    return this.writing.restore('file', data => {
      const raw = object(data), taskId = id(raw['taskId']), path = text(raw['path']), identity = text(raw['identity'], 64);
      const eol = raw['eol'];
      if (!safePath(path) || sensitive(path) || !/^[\w-]+$/.test(identity) ||
          eol !== '\n' && eol !== '\r\n' && eol !== '\r') throw Error();
      const doc = new EditorDocument(taskId, identity, {
        kind: 'file', path, content: '', revision: revision(raw['revision']), readOnly: '',
        bom: boolean(raw['bom']), eol,
      }, { projectId: id(raw['projectId']), repoId: id(raw['repoId']), branchName: text(raw['branchName'], 240) }, this.record);
      doc.restore(text(raw['text'], maxFileBytes));
      return { id: taskId + '/' + path, value: doc };
    });
  }

  readonly record = (doc: EditorDocument, discard = false) => {
    const { taskId, identity, workspace } = doc, { path, revision, bom, eol } = doc.base();
    if (!workspace || !safePath(path) || sensitive(path) || !this.owns(doc)) return;
    // A watcher can raise a conflict in an untouched editor. That alone
    // must never turn the previous disk response into private writing.
    this.writing.update('file', taskId + '/' + path, !discard && (doc.dirty() || doc.saving()) ? {
      taskId, identity, path, revision, bom, eol, text: doc.text(),
      projectId: workspace.projectId, repoId: workspace.repoId, branchName: workspace.branchName,
    } : null);
  };
}
