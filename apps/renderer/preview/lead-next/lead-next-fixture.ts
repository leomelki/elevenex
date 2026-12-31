import { DestroyRef, Injectable, inject, signal } from '@angular/core';
import type { LeadGoal, LeadMoment, LeadProof, LeadQuestion, LeadWorker, TaskArtefactView } from '@elevenex/shared';
import { withoutContext } from '../../src/app/leads/lead-view';
import { ConnectedWorkspaceFixture } from '../connected-workspace-fixture';
import { SHOTS } from './lead-shots';

export type Scene = 'planning' | 'building' | 'checking' | 'failed' | 'ready' | 'done' | 'question' | 'desk';
export const COLOR = 201, SAVES = 203;
const candidate = '05c3dfd826a3a7d1473d1103db80ac7d30b83854';
const ago = (minutes: number) => Date.now() - minutes * 60_000;
const shots = Object.keys(SHOTS).map(id => ({ id, version: 1, label: id.replace('-', ' ') }));
const checks: LeadProof['checks'] = [
  { criterion: 'Rust and Go are in color', verdict: 'passed', observation: 'Opened Rust and Go changes in both layouts and both themes.', proof: { kind: 'shots', shots } },
  { criterion: 'Common languages are recognized', verdict: 'passed', observation: '48 file endings and 18 special names match.', proof: { kind: 'count', value: 38, unit: 'languages' } },
  { criterion: 'The code itself never changes', verdict: 'passed', observation: 'Compared every line with the source, including tabs and emoji.', proof: { kind: 'count', value: 570, unit: 'files compared' } },
  { criterion: 'Languages load only when needed', verdict: 'passed', observation: 'Each grammar loads when the first matching file opens.', proof: { kind: 'count', value: 0, unit: 'KB added at startup' } },
  { criterion: 'Large files stay fast', verdict: 'passed', observation: 'Timed 192 dense lines each of Rust and Go from a cold start.', proof: { kind: 'change', before: 62, after: 2, unit: 'ms' } },
  { criterion: 'Light and dark both read well', verdict: 'passed', observation: 'Five colors in each theme met the contrast target.', proof: { kind: 'shots', shots: shots.slice(2) } },
];
const question: LeadQuestion = { id: 'b3a4c1f2-6e0d-4a43-9f7e-6a2b1a9f3c11', deferred: false, choice: { title: 'Where should worlds be saved?', reason: 'Both work offline. Files can be shared, the browser needs no clicks.', evidence: 'Saved and loaded the 12 test worlds both ways.', measures: ['Clicks to save', 'Largest world', 'Share with friends'], better: [0, 1, 1], recommend: 0, delegable: true, waiting: 'Saving and loading', continues: 'The world list',
      options: [{ title: 'In the browser', values: ['None', '2 GB', 'Export first'], risk: 'Gone when site data is cleared', impacts: [{ task: 231, brief: 'Save in the browser' }] }, { title: 'In a file you pick', values: ['One', 'Any size', 'Send the file'], risk: 'Not in Firefox yet', impacts: [{ task: 231, brief: 'Save to a chosen file' }, { task: 232, brief: 'Open files by double click' }] }] } };

function worker(task: number, name: string, state: LeadWorker['state'], note = '', role: LeadWorker['role'] = 'builder'): LeadWorker {
  return { task, session: task * 10, name, group: 'Desktop', state, branch: role === 'verifier' ? '' : 'task-' + task, role,
    agent: 'codex', brief: name, scope: ['apps/renderer'], after: [], note, changed: 1, tip: null };
}

function moment(revision: number, kind: LeadMoment['kind'], text: string, minutes: number, task: number | null = null): LeadMoment {
  return { revision, kind, text, at: ago(minutes), task };
}

function goal(scene: Scene, revision: number): LeadGoal {
  const planned = scene !== 'planning';
  const verified = scene === 'ready' || scene === 'done';
  const workers = planned ? [worker(211, 'Color all languages', scene === 'building' || scene === 'failed' ? 'assigned' : 'integrated',
    scene === 'failed' ? 'Timing 192 dense lines of Rust' : 'Editing review-languages.ts')] : [];
  const moments = planned ? [moment(1, 'plan', 'Planned 6 checks', 46)] : [];
  if (verified || scene === 'failed' || scene === 'checking') {
    workers.push(worker(212, 'Check the result', scene === 'checking' ? 'assigned' : 'failed', 'Testing Rust and Go', 'verifier'));
    moments.unshift(moment(2, 'joined', 'Language support', 28, 211));
    if (scene !== 'checking') moments.unshift(moment(3, 'failed', 'Large files took 62 ms', 21, 212));
  }
  if (verified) {
    workers.push({ ...worker(213, 'Check it again', 'checked', 'All six checks passed.', 'verifier'), replaces: 212 });
    moments.unshift(moment(5, 'passed', 'All six checks passed', 4, 213), moment(4, 'fixed', 'Large files now take 2 ms', 9, 211));
  }
  if (scene === 'done') moments.unshift(moment(6, 'done', 'Accepted locally', 1));
  const checker = verified ? 213 : 212;
  return { task: COLOR, session: COLOR * 10, project: 1, title: 'Color every language in reviews', branch: 'feat/review-languages',
    revision, paused: false, used: workers.length, workers, canUndo: false, candidate, question: null, moments,
    limits: { parallel: null, assignments: null, integrate: true, builder: null, investigator: null, verifier: null },
    brief: 'Add syntax highlighting to reviews for Rust, Go and other common languages. Keep large files fast.',
    summary: 'Rust, Go and 36 more languages are in color.', next: 'Reading how reviews are drawn',
    criteria: planned ? checks.map(check => check.criterion) : [], changes: [],
    proof: !verified && scene !== 'failed' ? null : {
      task: checker, session: checker * 10, checker: 'codex', candidate, stale: false, accepted: scene === 'done',
      checkedAt: ago(4), headline: 'Rust, Go and 36 more languages are in color.', attempts: [1, 1, 1, 1, 2, 1],
      checks: verified ? checks : checks.map((c, i) => i === 4 ? { criterion: c.criterion, verdict: 'failed', observation: '62 ms. The limit is 8 ms.' } : c),
      open: [{ kind: 'untested', text: 'Colors in the installed app' }, { kind: 'risk', text: 'Two quick jumps can lose your place' }],
      gaps: '', risk: '', undo: '', result: { id: 'result', version: 1, title: 'Rust and Go in the Changes panel' },
    } };
}

/** Scripted data only. The renderer, panel, chat and stores are the production components. */
@Injectable()
export class LeadNextFixture extends ConnectedWorkspaceFixture {
  readonly playing = signal(false);
  readonly scene = signal<Scene>('ready');
  private revision = 10;
  private extra = 260;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();

  constructor() {
    super();
    this.projectRows = [
      { id: 1, name: 'elevenex', agentInstructions: '', appearance: { hue: 'steel', look: 'icon', icon: 'code' } },
      { id: 2, name: 'webmc', agentInstructions: '', appearance: { hue: 'rust', look: 'letters' } },
    ];
    const pictures = Object.entries(SHOTS).map(([id, url]): TaskArtefactView => ({
      artefact: { taskId: 213, sessionId: 2130, id, revision: 1, title: id, publishedAt: new Date().toISOString(),
        entry: true, folder: [], format: 'image', bytes: url.length, parts: [] }, payload: { kind: 'image', url },
    }));
    const first = pictures[0]!;
    this.artefacts.extra = [...pictures, { ...first, artefact: { ...first.artefact, id: 'result', title: 'Rust and Go', taskId: COLOR, sessionId: COLOR * 10 } }];
    this.leads.onAsk = (owner, talk) => {
      const text = withoutContext(talk.text);
      const task = text.endsWith('?') ? null : ++this.extra;
      const name = /installed app/i.test(text) ? 'Check the installed app' : /jumps/i.test(text) ? 'Keep your place' : text.slice(0, 36);
      if (task) this.later(1400, () => {
        this.leads.assign(owner.task, worker(task, name, 'assigned', 'Reading the relevant tests'));
        this.leads.message(owner.task, { ...talk, tasks: [task] });
      });
      this.later(3000, () => this.leads.answer(owner.task, task ? 'I started **' + name + '**. I’ll check the result when it comes back.' :
        'Reviews open as fast as before. Each language loads with the first file that needs it.', talk.id));
    };
    this.go('ready');
    inject(DestroyRef).onDestroy(() => this.stop());
  }

  private show(scene: Scene): void {
    this.scene.set(scene);
    const color = goal(scene === 'desk' || scene === 'question' ? 'ready' : scene, ++this.revision);
    const saves: LeadGoal = { ...goal('building', this.revision), task: SAVES, session: SAVES * 10, project: 2, title: 'Save worlds offline', branch: 'feat/offline-worlds',
      brief: 'Let people keep their worlds offline.', summary: 'Choose where to save worlds.', next: 'Try the world list', question,
      moments: [moment(2, 'asked', 'Where to save worlds', 3), moment(1, 'plan', 'Planned 3 checks', 18)],
      criteria: ['The world list loads offline', 'A world survives a restart', 'Old worlds still open'],
      workers: [worker(231, 'Save and load', 'blocked'), worker(232, 'Open old worlds', 'blocked'), worker(233, 'World list', 'assigned', 'Editing world-list.ts')] };
    const quiet: LeadGoal = { ...goal('building', this.revision), task: 204, session: 2040, title: 'Quieter notifications', branch: 'feat/quiet-alerts',
      brief: 'Only tell me when something needs me.', summary: 'Two agents are on it.', next: 'Finish a task and listen',
      moments: [moment(1, 'plan', 'Planned 2 checks', 7)],
      criteria: ['Only decisions make a sound', 'Nothing gets lost'], workers: [worker(241, 'Bundle alerts', 'assigned', 'Grouping finished work'), worker(242, 'Quiet hours', 'assigned', 'Running 31 tests')] };
    this.leads.scenario([color, saves, quiet]);
    this.rows.tasks = this.rows.tasks.map(t => ({ ...t, projectName: t.projectId === 1 ? 'elevenex' : 'webmc' }));
    if (scene === 'desk') this.leads.message(204, { id: crypto.randomUUID(), text: 'Will I still see approvals?', at: ago(3), state: 'answered',
      reply: 'Yes. Permissions and decisions still appear here. Routine updates stay quiet.', tasks: [241] });
  }

  private later(ms: number, action: () => void): void {
    const timer = setTimeout(() => { this.timers.delete(timer); action(); }, ms);
    this.timers.add(timer);
  }
  go(scene: Scene): void { this.stop(); this.show(scene); }
  play(): void {
    this.go('planning');
    this.playing.set(true);
    (['building', 'checking', 'failed', 'ready'] as const).forEach((scene, index) => this.later((index + 1) * 2700, () => {
      this.show(scene);
      if (scene === 'ready') this.playing.set(false);
    }));
  }
  stop(): void { for (const timer of this.timers) clearTimeout(timer); this.timers.clear(); this.playing.set(false); }
}
