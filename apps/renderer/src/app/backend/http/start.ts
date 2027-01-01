import { SESSION_CHAT_PROMPT_LIMIT, type FoundRepository, type StartAgent, type StartFile, type StartOptions, type StartReceipt, type StartRequest } from '@elevenex/shared';
import { chatText, parseChatCatalog, parseChatPresets, presetId, requestId } from '@elevenex/shared/backend-http';
import { boolean, count, id, list, nullable, object, optional, text } from './workspace-values';

const largestFile = 20 * 1024 * 1024;

function repository(value: unknown): FoundRepository {
  const row = object(value);
  const known = (value: unknown) => value === null ? null : id(value);
  return { path: text(row['path']), name: text(row['name'], 256), repoId: known(row['repoId']),
    projectId: known(row['projectId']), usedAt: row['usedAt'] === null ? null : count(row['usedAt']) };
}

export function startOptions(value: unknown, provider?: string): StartOptions {
  const raw = object(value), catalog = raw['catalog'] === null ? null : object(raw['catalog']);
  return {
    repositories: list(raw['repositories'], 200, repository),
    searching: boolean(raw['searching']),
    providers: list(raw['providers'], 32, value => {
      const row = object(value);
      return { id: chatText(row['id']), label: chatText(row['label']) };
    }),
    presets: parseChatPresets(raw['presets']),
    defaultPreset: raw['defaultPreset'] === null ? null : presetId(raw['defaultPreset']),
    catalog: catalog && parseChatCatalog(catalog, provider ?? presetId(catalog['provider'])),
  };
}

/** Names and paths are compared on the machine, so spaces at their ends stay. */
function filled(value: unknown, most: number): string {
  const result = text(value, most);
  if (!result.trim()) throw new Error('A nonempty value is required.');
  return result;
}

function agent(value: unknown): StartAgent {
  const raw = object(value);
  return { provider: presetId(raw['provider']), model: nullable(raw['model'], 1000), reasoning: nullable(raw['reasoning'], 1000),
    fast: boolean(raw['fast']), ...optional(raw, 'permissionMode', value => nullable(value, 1000)) };
}

function file(value: unknown): StartFile {
  const raw = object(value), size = count(raw['size']);
  if (size > largestFile) throw new Error('A file can have at most 20 MB.');
  return { id: requestId(raw['id']), name: filled(raw['name'], 255), size };
}

/** Exactly what is sent. The text stays as it was typed. */
export function startRequest(value: unknown): StartRequest {
  const raw = object(value), message = chatText(raw['text'], SESSION_CHAT_PROMPT_LIMIT);
  const paths = optional(raw, 'paths', value => list(value, 20, path => filled(path, 4096)));
  const files = optional(raw, 'files', value => list(value, 8, file));
  if (!message.trim() && !files.files?.length) throw new Error('Write a message first.');
  if (paths.paths?.length === 0) throw new Error('Choose at least one repository, or leave the choice out.');
  if (new Set(files.files?.map(file => file.id)).size !== (files.files?.length ?? 0)) throw new Error('Each file needs its own ID.');
  return { requestId: requestId(raw['requestId']), text: message, ...optional(raw, 'projectId', id), ...paths,
    ...optional(raw, 'preset', presetId), ...optional(raw, 'agent', agent), ...files };
}

export function startReceipt(value: unknown): StartReceipt {
  const raw = object(value);
  return { task: id(raw['task']), session: id(raw['session']), project: id(raw['project']), repo: id(raw['repo']) };
}
