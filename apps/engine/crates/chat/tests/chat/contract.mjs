// Runs the desktop's own validators on what the engine sends. Reads one JSON
// request per line, `{ op, args }`, and answers each with `{ ok }` or `{ error }`.
//
// Node understands the TypeScript sources itself, so nothing has to be built:
//   node --experimental-transform-types contract.mjs <repository>
import { createHash } from 'node:crypto';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

const repository = pathToFileURL(process.argv[2] + '/').href;
const shared = new URL('packages/shared/src/', repository).href;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@elevenex/shared') specifier = shared + 'index.ts';
    else if (specifier === '@elevenex/shared/backend-http') specifier = shared + 'backend-http/index.ts';
    else if (specifier.startsWith('.')) specifier = specifier.replace(/\.js$/, '').replace(/(?<!\.ts)$/, '.ts');
    return next(specifier, context);
  },
});
const load = path => import(new URL(path, repository).href);
const parse = await load('packages/shared/src/backend-http/index.ts');
const { createChatCacheProof } = await load('packages/shared/src/session-chat-cache-encoding.ts');
const { sessionChatToolHeading } = await load('packages/shared/src/session-chat-tool-heading.ts');
const { parseChatStreamPage } = await load('apps/renderer/src/app/backend/http/session-chat-stream-reader.ts');
const { ChatOpeningWindow } = await load('apps/renderer/src/app/session-chat/session-chat-tail.ts');
const { restoreChatOpening } = await load('apps/renderer/src/app/session-chat/session-chat-conditional.ts');

const sha256 = text => createHash('sha256').update(text).digest('hex');
function sorted(value) {
  if (Array.isArray(value)) return value.map(sorted);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().filter(key => value[key] !== undefined)
    .map(key => [key, sorted(value[key])]));
}
/** A validator keeps the fields it knows. If one is missing afterwards, the
 * engine sent something that nobody reads or in the wrong place. */
function kept(parsed, raw, path = '') {
  const [a, b] = [JSON.stringify(sorted(parsed)), JSON.stringify(sorted(raw))];
  if (a === b) return parsed;
  if (raw && typeof raw === 'object') for (const key of Object.keys(raw))
    kept(parsed?.[key], raw[key], path + '/' + key);
  throw new Error(`not kept at ${path || '/'}: ${b.slice(0, 300)} became ${a?.slice(0, 300)}`);
}
const window = new ChatOpeningWindow();
const ops = {
  page: ({ page, task, session, opening, known }) =>
    kept(parse.parseChatPage(page, task, session, opening, known), page),
  frame({ update, watch, after, first }) {
    const page = parseChatStreamPage({ id: update.page.cursor, event: 'chat', data: JSON.stringify(update) },
      { watchId: 'w', ...watch }, after ?? undefined, first);
    return kept(page, update.page);
  },
  proof: ({ items }) => createChatCacheProof(items, sha256),
  restore({ page, base }) {
    const restored = restoreChatOpening(page, window, base);
    if (!restored) throw new Error('the desktop could not restore the opening');
    return restored.items;
  },
  timeline: ({ reply, input }) => parse.parseTurnWorkPage(reply, parse.parseTurnWorkRead(input)),
  tool: ({ reply, input }) => kept(parse.parseToolDetailsReply(reply, parse.parseToolDetailsRead(input)), reply),
  agent: ({ reply, agentId }) => kept(parse.parseChatAgentPage(reply, agentId), reply),
  catalog: ({ reply, provider }) => kept(parse.parseChatCatalog(reply, provider), reply),
  slash: ({ reply, target }) => kept(parse.parseChatSlashReply(reply, target), reply),
  changes: ({ reply, turnId, source }) => kept(parse.parseChangesPage(reply, turnId, undefined, source), reply),
  action: ({ action }) => parse.parseChatAction(action),
  heading: ({ tool, input, result, output }) => sessionChatToolHeading(tool, input, result, output),
};
/** Not `readline`, which also ends lines at characters that JSON may contain. */
async function* lines(input) {
  let rest = '';
  for await (const chunk of input.setEncoding('utf8')) {
    const parts = (rest + chunk).split('\n');
    rest = parts.pop();
    yield* parts;
  }
}
console.log('ready');
for await (const line of lines(process.stdin)) {
  const { op, args } = JSON.parse(line);
  let answer;
  try { answer = { ok: (await ops[op](args)) ?? null }; }
  catch (error) { answer = { error: String(error?.stack ?? error).split('\n').slice(0, 4).join('\n') }; }
  console.log(JSON.stringify(answer));
}
