import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

/**
 * A model that costs nothing. The real Pi asks it, so the agent, its tools and its files are
 * those of the product. `answer` gets the messages and the names of the tools, and returns
 * parts of a reply: `{ text }`, `{ call: [name, arguments] }` or `{ pause: ms }`.
 */
export function serveModel(folder, answer) {
  const server = createServer(async (request, response) => {
    let text = '';
    for await (const part of request.setEncoding('utf8')) text += part;
    const body = JSON.parse(text || '{}'), id = randomUUID();
    const send = (delta, finish = null) => response.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: body.model,
      choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    let calls = 0;
    for (const part of await answer(body.messages ?? [], (body.tools ?? []).map(tool => tool.function.name))) {
      if ('pause' in part) await rest(part.pause);
      else if (part.call) send({ tool_calls: [{ index: calls, id: `${id}-${calls++}`, type: 'function', function: { name: part.call[0], arguments: JSON.stringify(part.call[1]) } }] });
      else for (const word of part.text.match(/\S+\s*/gu)) { send({ content: word }); await rest(15); }
    }
    send({}, calls ? 'tool_calls' : 'stop');
    response.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1', () => {
    const model = (id, reasoning) => ({ id, name: id, reasoning, input: ['text', 'image'], contextWindow: 200_000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
    const scripted = { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: 'openai-completions', apiKey: 'none', models: [model('small', false), model('large', true)] };
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'models.json'), JSON.stringify({ providers: { scripted } }));
    writeFileSync(join(folder, 'settings.json'), JSON.stringify({ defaultProvider: 'scripted', defaultModel: 'small' }));
  });
  return server;
}
const rest = time => new Promise(done => setTimeout(done, time));
export const textOf = message => typeof message.content === 'string' ? message.content : (message.content ?? []).map(part => part.text ?? '').join('\n');
const engine = name => 'mcp__elevenex__' + name;

/** What an agent did since somebody last spoke to it, with the answers. */
function steps(messages) {
  const answers = new Map(messages.filter(message => message.role === 'tool').map(message => [message.tool_call_id, textOf(message)]));
  const since = messages.findLastIndex(message => message.role === 'user');
  return messages.slice(since + 1).flatMap(message => message.tool_calls ?? []).map(({ id, function: { name } }) => {
    let answer = answers.get(id) ?? '';
    try { answer = JSON.parse(answer); answer = answer.data ?? answer; } catch { /* Words, or what went wrong. */ }
    return { name: name.replace(engine(''), ''), answer };
  });
}

/**
 * Plays a lead, its builders and its checker. It knows only what the engine tells it. A message
 * with "both" becomes a goal over two repositories, `shop` and `shop-api`, with a question. If it
 * also says "cannot", one of its tasks stops and says why.
 * Everything else is answered at once.
 */
export function play(messages, tools) {
  const asked = messages.filter(message => message.role === 'user').map(textOf), done = steps(messages);
  const person = asked[0]?.split('<elevenex-context>')[0] ?? '', note = asked.findLast(text => text.includes('"ticket":'));
  if (!tools.length) return [{ text: person.includes('both') ? 'Price on the site' : 'A first look' }];
  if (note) return work(JSON.parse(/^\{.*"ticket":.*\}$/mu.exec(note)[0]), done);
  if (!/\bboth\b/u.test(person)) return [{ pause: person.includes('slowly') ? 8000 : 0 }, { text: 'I looked at the files. There is one small module, and nothing is broken.' }];
  return direct(asked, done, name => messages.some(message => message.tool_calls?.some(call => call.function.name === engine(name))));
}

/** An agent with a ticket. What it is there for stands in the plan. The words of its assignment can change. */
function work({ ticket, task, candidate, acceptance }, done) {
  const report = (status, more) => ({ call: [engine('worker_report'), { requestId: `${status}-${ticket}`, ticket, status, ...more }] });
  if (done.at(-1)?.name === 'worker_report') return [{ text: 'Done.' }];
  const plan = done.find(step => step.name === 'lead_brief' && step.answer.goal)?.answer.goal, self = plan?.workers.find(worker => worker.task === task);
  if (!plan) return [{ call: [engine('lead_brief'), { full: true }] }];
  if (!self) return [{ text: 'The plan does not have my task.' }];
  if (self.role === 'verifier') return [{ text: 'I run both together.' }, { pause: 300 }, report('checked', { note: 'Ran both together.', evidence: { candidate, headline: 'The price is shown, and the API has it',
    checks: acceptance.map(criterion => ({ criterion, verdict: 'passed', ran: 'node src/main.js', observation: 'Opened the page with the API running and read the price.' })) } })];
  if (self.brief.includes('cannot')) return [{ text: 'I look for the prices.' }, { pause: 300 }, report('blocked', { note: 'There is no price list in this repository. Say where the prices are.' })];
  return done.length > 1 ? [{ pause: 800 }, report('ready', { note: 'Added the price.', files: ['src/price.js'] })]
    : [{ text: 'I add the price.' }, { call: ['write', { path: 'src/price.js', content: 'export const price = 42;\n' }] }];
}

/** One step of a lead. It reads the plan after everything it does, and the plan says what comes next. */
function direct(asked, done, ever) {
  const act = (name, input) => ({ call: [engine(name), { requestId: randomUUID(), ...input }] }), read = { call: [engine('lead_brief'), { full: true }] };
  if (!done.length) return asked.length > 1 ? [read] : [{ text: 'I show the price on the site and serve it from the API. First a short plan.' }, read];
  const { name, answer } = done.at(-1);
  // What the engine refuses, because an agent reported in the same moment for example, is looked at again.
  if (typeof answer === 'string' && done.filter(step => typeof step.answer === 'string').length > 4) return [{ text: 'This did not work: ' + answer }];
  if (name !== 'lead_brief') return [read];
  const { revision, workers, criteria, question, proof, candidate, repos } = answer.goal;
  const builders = workers.filter(worker => worker.role === 'builder'), planned = workers.filter(worker => worker.state === 'planned'), returned = builders.find(worker => worker.state === 'returned');
  const task = more => act('lead_task', { group: 'Price', role: 'builder', brief: 'Add the price.', scope: ['src'], after: [], why: 'A small change', ...more });
  if (!criteria.length) return [act('lead_plan', { revision, summary: 'Price on the site, served by the API', next: 'Build both sides', criteria: ['The price is shown', 'The API answers with it'] })];
  if (!builders.length) return [task({ name: 'Show the price' })];
  if (builders.length === 1) return [task({ name: 'Serve the price', ...(asked[0].includes('cannot') ? { brief: 'Serve it, which cannot be done without the prices.' } : {}), repo: /^- \d* ?shop(?:-api)? (?!.*home\) )(?:\(.*?\) )?(.+)$/mu.exec(asked[0])[1] })];
  if (planned.length) return planned.map(worker => act('lead_dispatch', { child: worker.task, instruction: 'Begin.' }));
  if (!ever('lead_question')) return [act('lead_question', { revision, choice: {
    title: 'How should the price look?', reason: 'Both are quick to build.', evidence: 'The design has room for either.', measures: ['Width', 'Clear abroad'],
    options: [{ title: 'With the currency sign', values: ['4 characters', 'Yes'], risk: 'None', impacts: [] }, { title: 'Just the number', values: ['2 characters', 'No'], risk: 'Unclear abroad', impacts: [] }],
    better: [1, 0], recommend: 0, waiting: 'The price has no sign until you choose.', continues: 'Both sides are being built.', urgent: false, delegable: true } })];
  if (returned) return [act('lead_integrate', { revision, child: returned.task, tip: returned.tip, candidate: repos?.find(row => row.repo === returned.repo)?.candidate ?? candidate })];
  if (question) return [{ text: 'Both parts are on their way. I need one decision from you.' }];
  if (builders.every(worker => worker.state === 'integrated') && builders.length === workers.length) return [act('lead_task', { name: 'Check both together', group: 'Check', role: 'verifier', brief: 'Open the page with the API.', scope: ['.'],
    after: builders.map(worker => worker.task), why: 'Nobody who built it' })];
  return [{ text: proof ? 'The price is on the site, and the API serves it. It is ready for you.' : 'The work goes on. I tell you when it is checked.' }];
}
