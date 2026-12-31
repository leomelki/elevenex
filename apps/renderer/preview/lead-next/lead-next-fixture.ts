import { DestroyRef, Injectable, inject, signal } from '@angular/core';
import type { BackendResult, LeadCard, LeadCommand, LeadDetail, LeadGoal, LeadPage, LeadQuestion, LeadRequest, LeadWorker, SessionChatCommand, SessionChatItem, SessionChatState } from '@elevenex/shared';
import { withoutContext } from '../../src/app/leads/lead-view';
import { ConnectedWorkspaceFixture } from '../connected-workspace-fixture';
import { previewChatState } from '../session-chat-fixture';
import { previewSession, previewTask } from '../workspace-rows-fixture';
import type { Check, GoalView, LooseEnd, Moment, MomentKind, Phase, Proof, Talk } from './lead-next.models';
import { LeadViews } from './lead-next.store';
import { SHOTS } from './lead-shots';

export type Scene = 'planning' | 'building' | 'failed' | 'ready' | 'done' | 'question' | 'desk';

const success = <T>(value: T): BackendResult<T> => ({ ok: true, value });
const ago = (minutes: number) => Date.now() - minutes * 60_000;
const limits = { parallel: 3, assignments: 24, integrate: true, builder: null, investigator: null, verifier: null };
const TIP = '05c3dfd826a3a7d1473d1103db80ac7d30b83854';
export const COLOR = 201, DUSK = 202, SAVES = 203, QUIET = 204;
const sessionOf = (task: number) => task * 10;

function worker(task: number, name: string, state: LeadWorker['state'], more: Partial<LeadWorker> = {}): LeadWorker {
  return { task, session: sessionOf(task), name, group: 'Desktop review', state, branch: 'task-' + task, role: 'builder', agent: 'gpt-6.3-astra', brief: name, scope: ['apps/renderer'], after: [], note: '', changed: 1, tip: null, ...more };
}

const PICTURES: Proof = { kind: 'shots', shots: [{ src: SHOTS['panel-dark'], label: 'Dark' }, { src: SHOTS['panel-light'], label: 'Light' }, { src: SHOTS['wide-dark'], label: 'Wide, dark' }, { src: SHOTS['wide-light'], label: 'Wide, light' }] };
const OUTCOMES: readonly Check[] = [
  { id: 'c1', text: 'Rust and Go are in color', state: 'open', proof: PICTURES, how: 'Opened Rust and Go changes in both layouts and both themes.', source: 'All captures' },
  { id: 'c2', text: 'Common languages are recognized', state: 'open', proof: { kind: 'count', value: '38', unit: 'languages', items: ['Rust', 'Go', 'Python', 'Java', 'C#', 'C++', 'Swift', 'Kotlin', 'Ruby', 'PHP', 'SQL', 'YAML', 'Dockerfile', 'Makefile', '24 more'] }, how: '48 file endings and 18 special names match the old app.', source: 'Log' },
  { id: 'c3', text: 'The code itself never changes', state: 'open', proof: { kind: 'count', value: '570', unit: 'files compared' }, how: 'Every line is compared with its source after coloring, tabs and emoji included.', source: 'Log' },
  { id: 'c4', text: 'Languages load only when needed', state: 'open', proof: { kind: 'count', value: '0 KB', unit: 'more at start' }, how: 'Each language is 1 to 3 KB and comes with the first file that uses it.', source: 'Log' },
  { id: 'c5', text: 'Large files stay fast', state: 'open', proof: { kind: 'change', before: 62, after: 2, unit: 'ms' }, how: '192 dense lines each of Rust and Go, from a cold start.', source: 'Timing' },
  { id: 'c6', text: 'Light and dark both read well', state: 'open', proof: { kind: 'shots', shots: [{ src: SHOTS['wide-light'], label: 'Light' }, { src: SHOTS['wide-dark'], label: 'Dark' }] }, how: 'Five distinct colors in each theme, all with enough contrast.', source: 'All captures' },
];
const passed = (count: number, more: Partial<Record<number, Partial<Check>>> = {}): readonly Check[] => OUTCOMES.map((check, index) => ({ ...check, state: index < count ? 'passed' : 'open', ...(index === 4 && index < count ? { tries: 2 } : {}), ...more[index] }));
const ENDS: readonly LooseEnd[] = [
  { id: 'e1', kind: 'untested', text: 'The installed app was not opened', ask: 'Open the installed app and check the colors there too', taken: false },
  { id: 'e2', kind: 'risk', text: 'Two quick jumps can lose your place', ask: 'Fix the review losing your place after two quick jumps', taken: false },
];
let made = 0;
const moment = (kind: MomentKind, text: string, minutes: number, more: Partial<Moment> = {}): Moment => ({ id: 'm' + ++made, kind, text, at: ago(minutes), ...more });

/** What the same goal gives today's pages: the words the agents really wrote. */
const SAID = [
  'Windows Electron 45.0.0, pnpm desktop:capture scripts/desktop-capture/scenarios/review-languages.mjs --url http://127.0.0.1:4310/connected-workspace. Inspected all six PNGs in panel/. Rust delay_ms, let, numbers and comments plus Go func, const, numbers and quoted format strings clearly colored across both themes, 440px panel, expanded unified and split. Source assertions cover add, delete and both copies of split context. Five distinct computed token colors per theme. panel/report.json verified true.',
  'aliases.log compares apps/frontend’s code-highlight.ts and locked Highlight.js 11.11.1 common against reviewLanguage. All 48 explicit extension keys and 18 named/path cases recognized, including mixed case, Dockerfile variants, Makefile, CMakeLists.txt, .env.local. 105/110 combined explicit and common names/aliases recognized. .txt/.text/.plaintext stay plain, as do the nonstandard .php-template and .python-repl suffixes. All 38 built grammar samples returned colored, exact text in production-lazy.log. Inspected Dockerfile.ci and Makefile in panel/ and web syntax in tasks/.',
  'matrix-calls.log has 570 mixed source round trips over the 38 grammars. recovery/report.json verified true. Held then canceled a Go read, retried after a 503, released stale response, switched to text and back. Unified/split DOM retained exact tabs, CR, trailing spaces, blank lines, Unicode and literal <img> markup, spans only.',
  'production-lazy.log checks 38 separate dynamically imported chunks. Initial bundle unchanged at 443.78 kB.',
  'Original ../elevenex-26/artifacts/dense-review/dense.mjs, 192-line matrix. Rust 2.1 ms and Go 1.9 ms medians, tokenizing stops at overflow.',
  'pnpm desktop:lint, desktop:build (443.78 kB initial), desktop:test. Inspected light and dark captures.',
];

/** The real workspace with goals in every state, and leads that answer. Nothing here ships. */
@Injectable()
export class LeadNextFixture extends ConnectedWorkspaceFixture {
  private readonly views = inject(LeadViews);
  private goals: LeadGoal[] = [];
  private readonly doing = new Map<number, string>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly storyTimers = new Set<ReturnType<typeof setTimeout>>();
  private talks = 0;
  private extra = 0;
  readonly playing = signal(false);
  readonly scene = signal<Scene>('ready');

  constructor() {
    super();
    (this as unknown as { projectRows: unknown }).projectRows = [
      { id: 1, name: 'elevenex', agentInstructions: '', appearance: { hue: 'steel', look: 'icon', icon: 'code' } },
      { id: 2, name: 'webmc', agentInstructions: '', appearance: { hue: 'rust', look: 'letters' } },
    ];
    this.workspaceLeads = async () => success(this.page()) as never;
    this.workspaceLead = async (_scope: string, task: number) => success(this.plan(task)) as never;
    this.workspaceChangeLead = async (_scope: string, request: LeadRequest) => success(this.change(request)) as never;
    const send = this.sessionChatCommand;
    this.sessionChatCommand = async (scope: string, input: SessionChatCommand) => {
      const goal = this.goals.find(item => item.session === input.sessionId);
      if (!goal || input.action.type !== 'send') return send(scope, input);
      this.talking(input.sessionId).take(input.action.text, input);
      this.heard(goal.task, withoutContext(input.action.text));
      return { ok: true, value: { accepted: true } };
    };
    this.views.tell = (goal, text) => void this.sessionChatCommand('', { taskId: goal, sessionId: sessionOf(goal), action: { type: 'send', text, queue: false }, deliveryId: crypto.randomUUID() } as SessionChatCommand);
    this.views.accept = goal => this.accept(goal);
    this.views.close = goal => this.close(goal);
    this.views.reopen = () => { this.kept?.(); this.kept = null; };
    inject(DestroyRef).onDestroy(() => { this.stop(); for (const timer of this.timers) clearTimeout(timer); });
    this.start();
  }

  private start(): void {
    this.goals = [this.color(), this.dusk(), this.saves(), this.quiet()];
    const task = (goal: LeadGoal, row: { task: number; name: string; branch: string }) => previewTask(row.task, goal.project, row.name, row.branch, { projectName: goal.project === 1 ? 'elevenex' : 'webmc', repoName: goal.project === 1 ? 'elevenex' : 'webmc' });
    this.rows.tasks = [previewTask(11, 1, 'Search in the terminal', 'feat/terminal-search', { projectName: 'elevenex', repoName: 'elevenex' }), previewTask(12, 2, 'New project icon', 'feat/project-icon', { projectName: 'webmc', repoName: 'webmc', stage: 'waiting' }),
      ...this.goals.flatMap(goal => [task(goal, { task: goal.task, name: goal.title, branch: goal.branch }), ...goal.workers.map(row => task(goal, row))])];
    this.rows.sessions = [previewSession(101, 11, 'Keep matches while scrolling', 'running'), previewSession(103, 12, 'Pick an icon', 'attention'),
      ...this.goals.flatMap(goal => [previewSession(goal.session, goal.task, goal.title), ...goal.workers.map(row => previewSession(row.session, row.task, row.name))])];
    this.conversation(COLOR, [['For some reason I don’t have any syntax highlighting in the review side pane, in Rust and Go for instance. Ensure we support most languages and it’s optimal.', 'I split this in two: one agent adds the languages, another checks the result without having built it.'], ['Keep the app as small as it is', 'Done. Each language loads with the first file that needs it, so nothing is added at start.']]);
    this.conversation(QUIET, [['Fewer notifications while I work. Only tell me when something needs me.', 'Two agents are on it. You can try the first part in a few minutes.']]);
    this.conversation(DUSK, [['There is a visible seam at the horizon at dusk. Make it go away on every setting.', 'The seam is gone on every setting. It is ready for you to try.']]);
    this.conversation(SAVES, [['Let people keep their worlds when they are offline.', 'Saving and loading is ready to build. I need one decision first.']]);
    const talk = (task: number, turns: readonly (readonly [string, string])[]) => { this.conversation(task, turns); this.setGitSummary({ taskId: task, branch: 'task-' + task, upstream: null, ahead: 0, behind: 0, files: 9, additions: 392, deletions: 34, syncBase: 'origin/main' } as unknown as Parameters<LeadNextFixture['setGitSummary']>[0]); };
    talk(211, [['Color all languages in the review panel. Start with Rust and Go.', 'All 38 languages are in color. Each one loads with the first file that uses it.'], ['Large files take 62 ms. Bring that under 8 ms.', 'Long lines are the slow part. I stop coloring them early and measure again.']]);
    talk(212, [['Check all six outcomes on the finished work. Do not repair anything.', 'Five work. **Large files are too slow:** 62 ms for 192 dense lines, the goal is 8 ms.']]);
    talk(213, [['Check all six outcomes again.', 'All six work now. The same file takes 2 ms.']]);
    talk(233, [['List every saved world, also without a connection.', 'The list opens offline with all 12 test worlds. I am adding their pictures.']]);
    talk(241, [['Bundle finished work into one quiet alert.', 'Finished work now arrives together, every half hour at most.']]);
    this.go('ready');
  }

  /** Shows one moment of the goal. The other goals carry on beside it. */
  go(scene: Scene): void {
    this.stop();
    this.scene.set(scene);
    const goal = this.color();
    this.goals = this.goals.map(item => item.task === COLOR ? { ...goal, revision: item.revision + 1 } : item);
    if (!this.goals.some(item => item.task === COLOR)) this.goals = [goal, ...this.goals];
    const at = scene === 'question' || scene === 'desk' ? 'ready' : scene;
    if (at === 'planning') this.set({ workers: [], criteria: [], proof: null }, { phase: 'planning', since: Date.now() - 4000, checks: [], ends: [], moments: [], diff: undefined, replaced: [] }, { [COLOR]: 'Reading how reviews are drawn' });
    if (at === 'building') this.set({ proof: null, workers: [worker(211, 'Color all languages', 'assigned')] }, { phase: 'building', since: ago(6.4), started: { 211: ago(5.6) }, checks: passed(0), ends: [], moments: [moment('plan', 'Planned 6 outcomes', 6)], diff: { added: 288, removed: 21, files: 7 }, replaced: [] }, { 211: 'Editing review-languages.ts' });
    if (at === 'failed') this.set({ proof: null, workers: [worker(211, 'Color all languages', 'assigned'), worker(212, 'Check the result', 'failed', { role: 'verifier' })] }, { phase: 'fixing', since: ago(31), started: { 211: ago(1.2) }, checks: passed(4, { 4: { state: 'failed', proof: { kind: 'change', before: 8, after: 62, unit: 'ms' } } }), ends: [],
      moments: [moment('failed', 'Large files are slow', 1.4, { note: '62 ms', task: 212 }), moment('joined', 'All languages joined', 9, { note: '+392 −34', task: 211 }), moment('plan', 'Planned 6 outcomes', 30)], diff: { added: 392, removed: 34, files: 9 }, replaced: [] }, { 211: 'Timing 192 dense lines of Rust' });
    if (at === 'ready') this.finished('ready');
    if (at === 'done') this.finished('done');
    const own = new Set(this.goals.flatMap(item => item.workers.map(row => row.task)));
    this.rows.tasks = this.rows.tasks.filter(row => row.id < 210 || own.has(row.id));
    this.rows.sessions = this.rows.sessions.filter(row => row.taskId < 210 || own.has(row.taskId));
    if (scene === 'desk') this.arrive();
    else this.views.talks.set([]);
    this.rows.announce({ reset: true });
    this.tell(COLOR);
  }

  private finished(phase: Phase): void {
    this.set({ workers: [worker(211, 'Color all languages', 'integrated', { note: 'Joined' }), worker(212, 'Check the result', 'failed', { role: 'verifier', note: 'FAIL on dense-file CPU work. Functional, build, and visual checks passed.' }), worker(213, 'Check it again', 'checked', { role: 'verifier' })] },
      { phase, checks: passed(6), ends: phase === 'ready' ? ENDS : [], replaced: [212], minutes: 47, checkedAt: ago(4), since: ago(47), diff: { added: 412, removed: 38, files: 9 }, headline: phase === 'done' ? 'On its branch, not pushed yet.' : 'Rust, Go and 36 more languages are in color.',
        moments: [...(phase === 'done' ? [moment('done', 'You accepted it', 1)] : []), moment('passed', 'All 6 outcomes work', 4, { task: 213 }), moment('fixed', 'Large files are fast', 9, { note: '62 → 2 ms', task: 211 }), moment('failed', 'Large files were slow', 21, { note: '62 ms', task: 212 }), moment('joined', 'All languages joined', 28, { note: '+392 −34', task: 211 }), moment('plan', 'Planned 6 outcomes', 46)] }, {});
  }

  /** The whole way from the brief to the result, with a check that fails on the way. */
  play(): void {
    this.go('planning');
    this.playing.set(true);
    let at = 0;
    const then = (after: number, act: () => void) => { at += after; const timer = setTimeout(() => { this.storyTimers.delete(timer); act(); this.tell(COLOR); }, at); this.storyTimers.add(timer); };
    const says = (task: number, text: string) => { this.doing.set(sessionOf(task), text); };
    const outcome = (index: number, change: Partial<Check>) => this.views.patch(COLOR, view => ({ checks: view.checks.map((check, i) => i === index ? { ...check, ...change } : check) }));
    const happened = (kind: MomentKind, text: string, more: Partial<Moment> = {}) => this.views.patch(COLOR, view => ({ moments: [moment(kind, text, 0, more), ...view.moments] }));
    const workers = (rows: readonly LeadWorker[]) => { this.edit(COLOR, { workers: rows }); };
    const stage = (phase: Phase, busy: number | null, text = '') => {
      this.views.patch(COLOR, view => ({ phase, started: busy ? { ...view.started, [busy]: Date.now() } : view.started }));
      this.doing.clear(); this.others();
      this.run(COLOR, busy ? [busy] : [], busy === null && phase === 'planning');
      if (busy) says(busy, text);
    };
    then(2200, () => says(COLOR, 'Comparing with the old app'));
    then(2200, () => { this.views.patch(COLOR, { checks: passed(0) }); this.edit(COLOR, { criteria: OUTCOMES.map(check => check.text) }); happened('plan', 'Planned 6 outcomes'); says(COLOR, 'Handing out the work'); });
    then(1700, () => { workers([worker(211, 'Color all languages', 'assigned')]); this.track(211, 'Color all languages'); stage('building', 211, 'Editing review-languages.ts'); });
    then(1900, () => { this.views.patch(COLOR, { diff: { added: 146, removed: 9, files: 4 } }); says(211, 'Adding 38 languages'); });
    then(1900, () => { this.views.patch(COLOR, { diff: { added: 392, removed: 34, files: 9 } }); says(211, 'Running 98 tests'); });
    then(1900, () => { workers([worker(211, 'Color all languages', 'integrated'), worker(212, 'Check the result', 'assigned', { role: 'verifier' })]); this.track(212, 'Check the result'); happened('joined', 'All languages joined', { note: '+392 −34', task: 211 }); stage('checking', 212, 'Opening a Rust change'); outcome(0, { state: 'running' }); });
    ['Reading 48 file endings', 'Comparing 570 files', 'Measuring the start size', 'Timing 192 dense lines'].forEach((text, index) => then(1250, () => { outcome(index, { state: 'passed' }); outcome(index + 1, { state: 'running' }); says(212, text); }));
    then(1600, () => { outcome(4, { state: 'failed', proof: { kind: 'change', before: 8, after: 62, unit: 'ms' } }); happened('failed', 'Large files are slow', { note: '62 ms', task: 212 }); workers([worker(211, 'Color all languages', 'assigned'), worker(212, 'Check the result', 'failed', { role: 'verifier' })]); stage('fixing', 211, 'Timing 192 dense lines of Rust'); });
    then(2600, () => says(211, 'Stopping early on long lines'));
    then(2300, () => { workers([worker(211, 'Color all languages', 'integrated'), worker(212, 'Check the result', 'failed', { role: 'verifier' }), worker(213, 'Check it again', 'assigned', { role: 'verifier' })]); this.track(213, 'Check it again'); this.views.patch(COLOR, { replaced: [212], diff: { added: 412, removed: 38, files: 9 } }); outcome(4, { state: 'running', tries: 2 }); stage('checking', 213, 'Timing 192 dense lines again'); });
    then(1700, () => { outcome(4, { state: 'passed', proof: OUTCOMES[4]!.proof }); outcome(5, { state: 'running' }); happened('fixed', 'Large files are fast', { note: '62 → 2 ms', task: 211 }); says(213, 'Looking at both themes'); });
    then(1700, () => { outcome(5, { state: 'passed' }); });
    then(500, () => { happened('passed', 'All 6 outcomes work', { task: 213 }); workers([worker(211, 'Color all languages', 'integrated'), worker(212, 'Check the result', 'failed', { role: 'verifier' }), worker(213, 'Check it again', 'checked', { role: 'verifier' })]); stage('ready', null); this.edit(COLOR, { proof: this.color().proof });
      this.views.patch(COLOR, { headline: 'Rust, Go and 36 more languages are in color.', minutes: 47, checkedAt: Date.now(), ends: ENDS }); this.scene.set('ready'); this.playing.set(false); });
  }
  stop(): void { for (const timer of this.storyTimers) clearTimeout(timer); this.storyTimers.clear(); this.playing.set(false); }

  // What a lead does with what it is told.

  private heard(goal: number, text: string): void {
    const session = this.talking(sessionOf(goal)), id = ++this.talks, item = this.goals.find(row => row.task === goal)!;
    const answer = reply(text), later = (after: number, act: () => void) => { const timer = setTimeout(() => { this.timers.delete(timer); act(); }, after); this.timers.add(timer); };
    this.views.talks.update(all => [...all.filter(talk => talk.goal !== goal || !talk.seen && talk.state !== 'answered'), { id, goal, text, at: Date.now(), reply: '', state: 'waiting', doing: 'Reading your message', tasks: [], seen: false }].slice(-8) as Talk[]);
    this.run(goal, item.workers.filter(row => this.rows.sessions.some(live => live.id === row.session && live.status === 'running')).map(row => row.task), true);
    this.doing.set(sessionOf(goal), 'Reading your message'); this.tell(goal);
    const says = (doing: string) => { this.views.talk(id, { doing }); this.doing.set(sessionOf(goal), doing); this.tell(goal); };
    later(1700, () => says(answer.task ? 'Fitting it into the plan' : 'Looking at the changes'));
    later(answer.task ? 3700 : 4400, () => { if (answer.task) { says('Starting an agent'); this.take(goal, id, answer); } });
    const words = answer.text.split(' '), begin = answer.task ? 4900 : 4700;
    words.forEach((_, index) => later(begin + index * 55, () => { const said = words.slice(0, index + 1).join(' '); session.say(said); this.views.talk(id, { reply: said, state: 'replying' }); }));
    later(begin + words.length * 55 + 120, () => { session.end(); this.views.talk(id, { state: 'answered' }); this.doing.delete(sessionOf(goal)); this.rows.patchSession(sessionOf(goal), { status: 'done' }); this.tell(goal); });
  }

  /** The lead turns what was asked into a task and an outcome of its own. Nobody fills in a form. */
  private take(goal: number, talk: number, answer: Reply): void {
    const task = 260 + ++this.extra, item = this.goals.find(row => row.task === goal)!, check: Check = { id: 'x' + task, text: answer.outcome, state: 'running' };
    const later = (after: number, act: () => void) => { const timer = setTimeout(() => { this.timers.delete(timer); act(); this.tell(goal); }, after); this.timers.add(timer); };
    this.track(task, answer.task!, item.project);
    this.edit(goal, { workers: [...item.workers, worker(task, answer.task!, 'assigned', { changed: item.revision + 1 })] });
    this.views.patch(goal, view => ({ phase: view.phase === 'ready' || view.phase === 'done' ? 'building' : view.phase, since: view.phase === 'ready' || view.phase === 'done' ? Date.now() : view.since, started: { ...view.started, [task]: Date.now() }, checks: [...view.checks, check], moments: [moment('added', answer.task!, 0, { task }), ...view.moments] }));
    this.views.talk(talk, { tasks: [task] });
    this.rows.patchSession(sessionOf(task), { status: 'running' });
    const says = (text: string) => { this.doing.set(sessionOf(task), text); };
    says(answer.steps[0]!);
    this.tell(goal);
    answer.steps.slice(1).forEach((text, index) => later(3600 * (index + 1), () => says(text)));
    later(3600 * answer.steps.length + 1400, () => {
      this.rows.patchSession(sessionOf(task), { status: 'done' }); this.doing.delete(sessionOf(task));
      this.edit(goal, { workers: this.goals.find(row => row.task === goal)!.workers.map(row => row.task === task ? { ...row, state: 'integrated' } : row) });
      this.views.patch(goal, view => { const checks = view.checks.map(row => row.id === check.id ? { ...row, state: 'passed' as const, proof: answer.proof, how: answer.how } : row);
        const all = checks.every(row => row.state === 'passed');
        return { checks, ends: view.ends.filter(end => end.ask !== answer.end), moments: [moment('passed', answer.outcome, 0, { task }), ...view.moments], ...(all ? { phase: 'ready' as const, headline: view.headline || 'Everything you asked for works.', checkedAt: Date.now() } : {}) }; });
    });
  }

  /** One reply came while nobody looked, another is on its way. */
  private arrive(): void {
    const text = 'Does this make reviews slower to open?', said = 'No. Reviews open as fast as before. Each language loads with the first file that needs it, which takes about 3 ms.';
    this.views.talks.set([]);
    const later = (after: number, act: () => void) => { const timer = setTimeout(() => { this.storyTimers.delete(timer); act(); }, after); this.storyTimers.add(timer); };
    later(500, () => {
      this.views.talks.set([{ id: ++this.talks, goal: COLOR, text, at: ago(12), reply: said, state: 'answered', doing: '', tasks: [], seen: false }]);
      if (!this.arrived) { this.arrived = true; const session = this.talking(COLOR * 10); session.add('user', text); session.add('assistant', said); }
    });
    later(1600, () => this.views.tell(QUIET, 'Also stay quiet while I share my screen'));
  }

  private arrived = false;
  private accept(goal: number): void {
    this.views.patch(goal, view => ({ phase: 'done', headline: 'Accepted. On its branch, not pushed yet.', ends: [], moments: [moment('done', 'You accepted it', 0), ...view.moments] }));
    this.tell(goal);
  }
  private kept: (() => void) | null = null;
  private close(goal: number): void {
    const { goals } = this, item = goals.find(row => row.task === goal)!, { tasks } = this.rows, { sessions } = this.rows;
    const own = new Set([goal, ...item.workers.map(row => row.task)]);
    this.goals = goals.filter(row => row.task !== goal);
    this.rows.tasks = tasks.filter(row => !own.has(row.id));
    this.rows.sessions = sessions.filter(row => !own.has(row.taskId));
    this.kept = () => { this.goals = goals; this.rows.tasks = tasks; this.rows.sessions = sessions; this.rows.announce({ reset: true }); this.tell(goal); };
    this.closed.set({ task: goal, title: item.title });
    this.rows.announce({ reset: true, leads: [goal] });
  }
  readonly closed = signal<{ readonly task: number; readonly title: string } | null>(null);

  // Goals that are not the story.

  private color(): LeadGoal {
    return { task: COLOR, session: COLOR * 10, project: 1, title: 'Color every language in reviews', branch: 'feat/review-languages', revision: 9, paused: false, used: 4, limits, canUndo: false, candidate: TIP, question: null,
      brief: 'For some reason I don’t have any syntax highlighting in the review side pane, in Rust and Go for instance. Ensure we support most languages and it’s optimal.',
      summary: 'PR #15’s preview is published and verified, with Rust and Go now taking about 2 ms each in the dense diff test.', next: 'Try a Rust or Go change in the Changes panel using the preview linked here. The Windows installer is unsigned.',
      criteria: OUTCOMES.map(check => check.text), workers: [],
      proof: { task: 213, session: 2130, candidate: TIP, checker: 'gpt-6.3-astra', stale: false, accepted: false, result: { id: 'result', version: 1, title: 'Rust and Go in the Changes panel' },
        checks: OUTCOMES.map((check, index) => ({ criterion: check.text, verdict: 'passed', observation: SAID[index]! })),
        gaps: 'Evidence under elevenex-28/artifacts/verify-05c3dfd/. Windows preview transport in native Electron, not a packaged launch, real backend or cross-platform test. Prior medians supplied, not rerun here. Initial cold capture interrupted by preview rebuild (dense/), unchanged warm rerun passed. Offline --ignore-scripts initially missed ffmpeg.exe, restored matching hash from local cache and reran full suite. CommonJS build and jsdom canvas warnings. Used Elevenex diff inspection instead of Git CLI.',
        risk: 'Separate known navigation issue reproduced in unchanged diff-review.component.ts. On /review-window synchronously call goTo(\'tests/payments/cases/retry-091.spec.ts\') then goTo(\'src/payments/retry.ts\') in one component callback. Selection returns to retry.ts while viewport remains near 090/091 (revisit/001-two-programmatic-jumps.png). Next jump and three trusted End/Home cycles recover. No highlighting failure. Multiline or embedded syntax can be partial by design.',
        undo: 'No source changes or promotion to undo. If a release regression occurs, retain the previous known-good release or roll back both renderer commits together, including the dependency and lockfile. Dropping only the overflow fix would restore the dense-file regression.' },
      changes: ['Verify dense review fix · All six passed on the exact snapshot. Evidence under elevenex-28/artifacts/verify-05c3dfd/verification.md, dense.json, aliases.log and *-panel.png. No tracked changes or cross-checkout writes. Direct lead warning was unavailable under goal permissions, so caveats are included here.',
        'Verify review highlighting · Clean fd40d4b and matched all 9 files with exact context. In elevenex-27/artifacts/verify-fd40d4b/review-languages-warm/report.json both layouts consume reviewHunks spans. Checking legacy aliases, scroll recovery, bounded work and broader tests.', 'Highlight review languages joined feat/review-languages at fd40d4b759'],
      dated: [ago(4), ago(21), ago(28)] };
  }
  private dusk(): LeadGoal {
    this.views.patch(DUSK, { phase: 'ready', headline: 'The seam is gone, at noon and at dusk.', minutes: 128, since: ago(420), checkedAt: ago(9), diff: { added: 236, removed: 51, files: 13 }, ends: [{ id: 'd1', kind: 'untested', text: 'Not tried on a phone', ask: 'Try the horizon on a phone', taken: false }], replaced: [],
      checks: [{ id: 'd1', text: 'No visible seam at dusk', state: 'passed', proof: { kind: 'change', before: 137, after: 1, unit: 'steps' }, how: 'The brightness jump at the horizon, measured on both renderers.' }, { id: 'd2', text: 'Same picture on both renderers', state: 'passed', proof: { kind: 'count', value: '32', unit: 'pixels compared' } }, { id: 'd3', text: 'Fog stays smooth', state: 'passed', proof: { kind: 'count', value: '5,857', unit: 'cases' } }, { id: 'd4', text: 'No extra work when it is off', state: 'passed', proof: { kind: 'count', value: '0', unit: 'draws' } }],
      moments: [moment('passed', 'All 4 outcomes work', 9), moment('joined', 'New horizon joined', 38, { note: '+236 −51' }), moment('plan', 'Planned 4 outcomes', 128)] });
    return { ...this.color(), task: DUSK, session: DUSK * 10, project: 2, title: 'Smooth horizon at dusk', branch: 'fix/horizon-seam', brief: 'There is a visible seam at the horizon at dusk. Make it go away on every setting.', summary: 'The seam is gone.', next: 'Look at the horizon at dusk', criteria: ['No visible seam at dusk'],
      workers: [worker(221, 'Blend the horizon', 'integrated'), worker(222, 'Check the horizon', 'checked', { role: 'verifier' })] };
  }
  private saves(): LeadGoal {
    this.views.patch(SAVES, { phase: 'asking', since: ago(18), headline: '', ends: [], replaced: [], started: { 233: ago(3.1) }, moments: [moment('asked', 'Asked you where to save', 6), moment('plan', 'Planned 4 outcomes', 17)],
      checks: [{ id: 's1', text: 'The world list loads offline', state: 'passed', proof: { kind: 'count', value: '12', unit: 'worlds' } }, { id: 's2', text: 'A world survives a restart', state: 'open' }, { id: 's3', text: 'Saving never blocks the game', state: 'open' }, { id: 's4', text: 'Old worlds still open', state: 'open' }] });
    const question: LeadQuestion = { id: 'b3a4c1f2-6e0d-4a43-9f7e-6a2b1a9f3c11', deferred: false, choice: { title: 'Where should worlds be saved?', reason: 'Both work offline. Files can be shared, the browser needs no clicks.', evidence: 'Saved and loaded the 12 test worlds both ways.', measures: ['Clicks to save', 'Largest world', 'Share with friends'], better: [0, 1, 1], recommend: 0, delegable: true, waiting: 'Saving and loading', continues: 'The world list',
      options: [{ title: 'In the browser', values: ['None', '2 GB', 'Export first'], risk: 'Gone when site data is cleared', impacts: [{ task: 231, brief: 'Save in the browser' }] }, { title: 'In a file you pick', values: ['One', 'Any size', 'Send the file'], risk: 'Not in Firefox yet', impacts: [{ task: 231, brief: 'Save to a chosen file' }, { task: 232, brief: 'Open files by double click' }] }] } };
    return { ...this.color(), task: SAVES, session: SAVES * 10, project: 2, title: 'Save worlds offline', branch: 'feat/offline-worlds', brief: 'Let people keep their worlds when they are offline.', summary: 'Two tasks wait for one answer.', next: 'Try the world list', question, proof: null, criteria: ['The world list loads offline'],
      workers: [worker(231, 'Save and load', 'blocked'), worker(232, 'Open old worlds', 'blocked'), worker(233, 'World list', 'assigned', { agent: 'opus' })] };
  }
  private quiet(): LeadGoal {
    this.views.patch(QUIET, { phase: 'building', since: ago(6.2), headline: '', ends: [], replaced: [], started: { 241: ago(5.5), 242: ago(2.3) }, diff: { added: 121, removed: 40, files: 6 }, moments: [moment('joined', 'Bundled alerts joined', 2.4, { note: '+74 −12' }), moment('plan', 'Planned 3 outcomes', 6)],
      checks: [{ id: 'q1', text: 'Only decisions make a sound', state: 'passed', proof: { kind: 'count', value: '41 → 3', unit: 'a day' } }, { id: 'q2', text: 'Finished work waits quietly', state: 'running' }, { id: 'q3', text: 'Nothing is lost', state: 'open' }] });
    return { ...this.color(), task: QUIET, session: QUIET * 10, title: 'Quieter notifications', branch: 'feat/quiet-alerts', brief: 'Fewer notifications while I work. Only tell me when something needs me.', summary: 'Two agents are on it.', next: 'Finish a task and listen', proof: null, criteria: ['Only decisions make a sound'],
      workers: [worker(241, 'Bundle alerts', 'assigned', { agent: 'opus' }), worker(242, 'Quiet hours', 'assigned')] };
  }

  // The engine's side.

  private page(): LeadPage {
    const own = new Set(this.goals.flatMap(goal => [goal.session, ...goal.workers.map(row => row.session)]));
    return { more: false, running: this.rows.sessions.filter(row => row.status === 'running').map(row => row.id),
      requests: this.rows.sessions.filter(row => row.status === 'attention' && !own.has(row.id)).map(row => ({ task: row.taskId, session: row.id, name: row.name, project: 2, projectName: 'New project icon' })),
      items: this.goals.map((goal): LeadCard => ({ ...goal, children: goal.workers, done: goal.workers.filter(row => row.state === 'integrated' || row.state === 'checked').length,
        question: goal.question ? { ...goal.question.choice, id: goal.question.id, deferred: goal.question.deferred, created: ago(6), urgent: false, blocked: goal.workers.filter(row => row.state === 'blocked').length } : null })) };
  }
  private plan(task: number): LeadDetail {
    const goal = this.goals.find(item => item.task === task)!;
    return { goal, problem: null, live: [{ session: goal.session, agent: 'gpt-6.3-astra' }, ...goal.workers].map(row => {
      const running = this.rows.sessions.some(live => live.id === row.session && live.status === 'running');
      return { session: row.session, agent: row.agent, harness: row.agent === 'opus' ? 'claude' : 'codex', status: running ? 'running' : 'done', doing: running ? this.doing.get(row.session) ?? null : null };
    }) };
  }
  private change({ task, command }: LeadRequest) {
    const goal = this.goals.find(item => item.task === task)!;
    this.edit(task, this.applied(goal, command));
    this.tell(task);
    return { task, session: goal.session, revision: goal.revision + 1, child: null, prompt: null, delivery: command.action === 'tell' ? 'queued' : null };
  }
  private before = new Map<number, LeadGoal>();
  private applied(goal: LeadGoal, command: LeadCommand): Partial<LeadGoal> {
    switch (command.action) {
      case 'decide': {
        const question = goal.question!, option = command.answer.kind === 'option' ? question.choice.options[command.answer.index]! : null;
        this.before.set(goal.task, goal);
        this.views.patch(goal.task, view => ({ phase: 'building', since: Date.now(), started: { ...view.started, 231: Date.now() }, moments: [moment('done', option ? 'You chose “' + option.title + '”' : 'You answered', 0), ...view.moments] }));
        this.run(goal.task, [231, 233], false); this.doing.set(2310, 'Writing the save format');
        return { question: null, canUndo: !!option, chosen: option?.title, workers: goal.workers.map(row => row.task === 231 ? { ...row, state: 'assigned' } : row.task === 232 ? { ...row, state: 'planned', after: [231] } : row) };
      }
      case 'undo': { const was = this.before.get(goal.task); this.views.patch(goal.task, view => ({ phase: 'asking', moments: view.moments.slice(1) })); this.run(goal.task, [233], false); return was ? { question: was.question, workers: was.workers, canUndo: false } : {}; }
      case 'defer': return { question: { ...goal.question!, deferred: !goal.question!.deferred } };
      case 'pause': this.views.patch(goal.task, view => ({ phase: command.paused ? 'paused' : view.checks.some(check => check.state === 'failed') ? 'fixing' : 'building', since: Date.now() })); this.run(goal.task, command.paused ? [] : goal.workers.filter(row => row.state === 'assigned').map(row => row.task), false); return { paused: command.paused };
      case 'take': this.rows.patchSession(sessionOf(command.child), { status: 'done' }); return { workers: goal.workers.map(row => row.task === command.child ? { ...row, state: 'held' } : row) };
      case 'handback': this.rows.patchSession(sessionOf(command.child), { status: 'running' }); return { workers: goal.workers.map(row => row.task === command.child ? { ...row, state: 'assigned', note: command.note } : row) };
      case 'tell': this.views.tell(goal.task, command.text); return {};
      default: return {};
    }
  }
  private edit(task: number, patch: Partial<LeadGoal>): void { this.goals = this.goals.map(goal => goal.task === task ? { ...goal, ...patch, revision: goal.revision + 1 } : goal); }
  private set(goal: Partial<LeadGoal>, view: Partial<GoalView>, doing: Readonly<Record<number, string>>): void {
    this.edit(COLOR, goal);
    this.views.patch(COLOR, { headline: '', minutes: undefined, checkedAt: undefined, ...view });
    for (const row of goal.workers ?? []) this.track(row.task, row.name);
    this.doing.clear(); this.others();
    const busy = Object.keys(doing).map(Number);
    this.run(COLOR, busy.filter(task => task !== COLOR), busy.includes(COLOR));
    for (const task of busy) this.doing.set(sessionOf(task), doing[task]!);
  }
  private others(): void {
    this.doing.set(2330, 'Editing world-list.ts'); this.doing.set(2410, 'Grouping finished work'); this.doing.set(2420, 'Running 31 tests');
    for (const id of [2330, 2410, 2420]) if (this.rows.sessions.find(row => row.id === id)?.status !== 'running') this.rows.patchSession(id, { status: 'running' });
  }
  /** Exactly these agents of a goal are at work. */
  private run(goal: number, tasks: readonly number[], lead: boolean): void {
    const item = this.goals.find(row => row.task === goal)!, busy = new Set([...tasks.map(sessionOf), ...(lead ? [item.session] : [])]);
    this.rows.sessions = this.rows.sessions.map(row => {
      if (row.id !== item.session && !item.workers.some(own => own.session === row.id)) return row;
      const status = busy.has(row.id) ? 'running' : 'done';
      return row.status === status ? row : { ...row, status };
    });
  }
  private track(task: number, name: string, project = 1): void {
    if (this.rows.tasks.some(row => row.id === task)) return;
    this.rows.tasks = [...this.rows.tasks, previewTask(task, project, name, 'task-' + task, { projectName: project === 1 ? 'elevenex' : 'webmc' })];
    this.rows.sessions = [...this.rows.sessions, previewSession(sessionOf(task), task, name)];
  }
  private tell(goal: number): void { this.rows.announce({ leads: [goal], doing: [...this.doing].map(([session, detail]) => ({ session, detail })) }); }

  private conversation(goal: number, turns: readonly (readonly [string, string])[]): void {
    const row = (id: string, kind: SessionChatItem['kind'], text: string, at: number): SessionChatItem => ({ id: goal + '-' + id, kind, text, timestamp: new Date(at).toISOString(), toolId: null, toolName: null, toolKind: null, input: '', error: false, truncated: false });
    this.chat.seed(goal * 10, { items: turns.flatMap(([said, answer], index) => [row('u' + index, 'user', said, ago(47 - index * 9)), row('a' + index, 'assistant', answer, ago(46 - index * 9))]), state: { ...previewChatState(), providerLocked: true } });
  }
  /** The chat fixture answers with a fixed sentence. A lead has something to say. */
  private talking(id: number) {
    const chat = this.chat as unknown as { session(id: number): { items: SessionChatItem[]; state: SessionChatState }; changed(): void; deliveryReceipts: Map<string, unknown> };
    const session = chat.session(id), answer = 'said-' + crypto.randomUUID();
    const row = (kind: SessionChatItem['kind'], text: string, key: string = crypto.randomUUID()): SessionChatItem => ({ id: key, kind, text, timestamp: new Date().toISOString(), toolId: null, toolName: null, toolKind: null, input: '', error: false, truncated: false });
    return {
      take: (text: string, input: SessionChatCommand) => {
        if (input.deliveryId) chat.deliveryReceipts.set(input.deliveryId, { taskId: input.taskId, sessionId: input.sessionId, deliveryId: input.deliveryId, status: 'accepted' });
        session.items = [...session.items, row('user', text)];
        session.state = { ...session.state, providerLocked: true, phase: 'running', canInterrupt: true };
        chat.changed();
      },
      say: (text: string) => { session.items = session.items.some(item => item.id === answer) ? session.items.map(item => item.id === answer ? { ...item, text } : item) : [...session.items, row('assistant', text, answer)]; chat.changed(); },
      end: () => { session.state = { ...session.state, phase: 'idle', canInterrupt: false }; chat.changed(); },
      add: (kind: 'user' | 'assistant', text: string) => { session.items = [...session.items, row(kind, text)]; chat.changed(); },
    };
  }
}

interface Reply { readonly text: string; readonly task?: string; readonly outcome: string; readonly steps: readonly string[]; readonly proof?: Proof; readonly how?: string; readonly end?: string }
const said = (text: string): Reply => ({ text, outcome: '', steps: [] });
function reply(text: string): Reply {
  const shots: Proof = { kind: 'shots', shots: [{ src: SHOTS['wide-dark'], label: 'Installed app' }] };
  if (/installed app/i.test(text)) return { task: 'Open the installed app', outcome: 'Colors work in the installed app', text: 'An agent opens the installed app now. This takes about two minutes.', steps: ['Building the installer', 'Opening the app', 'Looking at a Go change'], proof: shots, how: 'Installed on Windows and opened a Rust and a Go change.', end: text };
  if (/quick jumps|lose|losing/i.test(text)) return { task: 'Keep your place', outcome: 'Quick jumps keep your place', text: 'Found it: the second jump starts before the first one ends. An agent is fixing it.', steps: ['Reproducing two quick jumps', 'Editing diff-review.component.ts', 'Jumping 200 times'], proof: { kind: 'count', value: '200', unit: 'jumps' }, how: 'Two jumps in the same frame, 200 times.', end: text };
  if (/share my screen|sharing/i.test(text)) return { task: 'Quiet while sharing', outcome: 'Silent while you share the screen', text: 'Good idea, it is in the plan. Alerts wait until you stop sharing.', steps: ['Finding when sharing starts', 'Holding alerts back'], proof: { kind: 'count', value: '0', unit: 'alerts shown' } };
  if (/\bwhy\b/i.test(text)) return said('One check failed first: large files took 62 ms. An agent fixed that, and a second check passed at 2 ms. Nothing is left to do.');
  if (/\?\s*$/.test(text) || /^(how|what|does|did|is|are|can|will|when|which)\b/i.test(text)) return said('Yes. It works in the panel and in the wide review, for all 38 languages. Files in a language nobody knows stay plain, as before.');
  const short = text.replace(/^(please|also|and|now|then|can you|could you|add|make|support|color)\s+/gi, '').replace(/^(please|also|and|add|make|support|color)\s+/i, '').replace(/[.!]+$/, '').trim(), name = (short.charAt(0).toUpperCase() + short.slice(1)).split(' ').slice(0, 5).join(' ').slice(0, 34);
  return { task: name, outcome: name, text: 'Added to the plan. An agent has started, and I check it with the rest.', steps: ['Reading the code around it', 'Editing two files', 'Running the tests'], proof: { kind: 'count', value: '24', unit: 'tests' }, how: 'Tried it in the running app and ran its tests.' };
}
