const scope = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const calls = [
  ['taskArtefactList', 'task-artefact:list', [scope, 1, undefined]],
  ['taskArtefactVersions', 'task-artefact:versions', [scope, 1, 'report', undefined]],
  ['taskArtefactOpen', 'task-artefact:open', [scope, { taskId: 1, id: 'report', revision: 4 }, scope]],
  ['taskArtefactRelease', 'task-artefact:release', [scope, scope]],
];
module.exports = { calls, methods: calls.map(([name]) => name) };
