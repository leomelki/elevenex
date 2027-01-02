import { DestroyRef, Injectable, computed, effect, inject, linkedSignal, signal, untracked } from '@angular/core';
import { SESSION_CHAT_PROMPT_LIMIT, type LeadLimits, type SavedStartAttempt, type StartWriting, type StartOptions, type StartReceipt, type StartRequest, type WorkspaceTask } from '@elevenex/shared';
import { BACKEND_API, ELEVENEX_BRIDGE } from '../backend/backend-client.service';
import { SessionChatClient } from '../backend/session-chat-client.service';
import type { MessageSendOrigin } from '../conversation';
import { listed } from '../leads/lead-view';
import { LeadStore } from '../leads/lead.store';
import { projectHue } from '../projects';
import { acceptChatFiles, ChatFileReader, CHAT_FILE_LIMITS, uploadChatFile } from '../session-chat/chat-files';
import type { AttachmentDraft } from '../session-chat/session-chat-drafts';
import type { FirstMessage } from '../session-chat/session-chat-first-message';
import { WorkspaceStore } from '../workspace/workspace.store';
import { StartAgents } from './start-agents';
import { StartMemory, type StartGlimpse } from './start-memory';
import { OlderStart, StartFailure, uncertain } from './start-older';
import { placeLine, repositoryPlace, samePlace, writtenPlace, type StartPlace } from './start-place';

/** How often a lost reply is looked up before a person decides, and after how long. */
const CHECKS = [400, 2000, 6000] as const;
/** Options are read again when they are older than this and somebody starts something. */
const FRESH_MS = 20_000;
const UNLIMITED: LeadLimits = { parallel: null, assignments: null, integrate: true, builder: null, investigator: null, verifier: null };
const nothing: StartGlimpse = { goals: false, presets: [], defaultPreset: null };

interface Attempt {
  readonly requestId: string;
  readonly text: string;
  readonly files: readonly AttachmentDraft[];
  readonly place: StartPlace | null;
  readonly agent: FirstMessage['agent'];
  readonly choice: Pick<StartRequest, 'preset' | 'agent'>;
  /** `waiting` for the machine, on its way, looked up after a lost reply, with the engine, or stopped. */
  readonly state: 'waiting' | 'sending' | 'checking' | 'started' | 'failed';
  readonly activity: string;
  readonly error?: string;
  readonly action?: 'retry' | 'check' | 'open';
  readonly checks: number;
  /** Exactly what was sent. Only this is repeated under the same ID. */
  readonly request: StartRequest | null;
  readonly older: boolean;
  /** Its repository is being made. Unconfirmed, it is looked for and not made again. */
  readonly setup?: 'making' | 'uncertain';
  readonly receipt?: StartReceipt;
  readonly sendOrigin?: MessageSendOrigin;
  readonly isNew: boolean;
}
/** A message that the engine has, while its conversation does not show it yet. */
interface Begun {
  readonly requestId: string;
  readonly text: string;
  readonly files: readonly AttachmentDraft[];
  readonly agent: FirstMessage['agent'];
  readonly receipt: StartReceipt;
  readonly older: boolean;
  /** Files are on their way, or an older engine is given the message. */
  readonly handing: boolean;
  readonly left: number;
  readonly percent: number;
  readonly error?: string;
  /** Files that the engine was told of and that went with an earlier window. It waits for them, and then gives the text back. */
  readonly missing: readonly string[];
}

const UNKEPT = 'What you write here cannot be kept on this computer. Leave this window open until it was sent.';

function savedAttempt({ request, requestId, text, choice, files, place, setup, older }: Attempt): SavedStartAttempt {
  return { request: request ?? { requestId, text, ...choice, ...(files.length ? { files: files.map(({ id, name, file }) => ({ id, name, size: file.size })) } : {}) },
    sent: !!request, place, ...(setup ? { making: true } : {}), ...(older ? { older } : {}) };
}

export const startKey = (requestId: string): string => 'start:' + requestId;

/** The first message of a piece of work: what is written, where it starts, who answers, and what became of it.
 * One per connected workspace. It outlives the view, so that leaving never loses a message. */
@Injectable()
export class StartStore {
  private readonly api = inject(BACKEND_API);
  private readonly client = inject(SessionChatClient);
  private readonly workspace = inject(WorkspaceStore);
  private readonly leads = inject(LeadStore, { optional: true });
  private readonly destroy = inject(DestroyRef);
  private readonly olderStart = new OlderStart(this.api, this.workspace.taskChanges);
  private readonly reader = new ChatFileReader();

  // What is written.
  readonly draft = signal('');
  readonly files = signal<readonly AttachmentDraft[]>([]);
  private readonly fileError = signal('');
  private readonly unkept = signal('');
  /** What this machine still has to say or send is on its way here. Until then nothing new is sent off. */
  readonly restoring = signal(false);
  readonly tooLong = computed(() => Math.max(0, this.draft().trim().length - SESSION_CHAT_PROMPT_LIMIT));
  readonly limit = computed(() => this.tooLong()
    ? `A message can have up to ${SESSION_CHAT_PROMPT_LIMIT.toLocaleString('en')} characters. Remove ${this.tooLong().toLocaleString('en')}, or attach it as a file.` : this.fileError() || this.unkept());

  // What the machine offers.
  readonly options = signal<StartOptions | null>(null);
  readonly optionsError = signal('');
  /** This engine has no first message of its own. */
  readonly older = signal(false);
  private readonly glimpse = signal<StartGlimpse>(nothing);
  readonly hadGoals = computed(() => this.glimpse().goals);
  readonly expectedCards = computed(() => this.glimpse().presets.length || 3);
  readonly agents = new StartAgents(this.options, this.glimpse);
  private readAt = 0;
  private reading?: Promise<void>;

  // Where it starts.
  private readonly chosen = linkedSignal<string, StartPlace | null>({ source: () => this.workspace.activeProject(), computation: () => null });
  readonly place = computed(() => this.placeOf(this.draft()), { equal: samePlace });
  readonly line = computed(() => placeLine(this.place(), this.options(), this.older()));
  /** An older engine makes no repository by itself. */
  readonly placeNeeded = computed(() => this.older() && !this.place());

  /** What somebody picked, what the message says, and then what was used last. What is shown here is where it starts. */
  private placeOf(text: string): StartPlace | null {
    const chosen = this.chosen(), selected = this.workspace.selectedProject(), known = this.options()?.repositories ?? [];
    if (chosen) return chosen;
    if (selected) return { kind: 'project', id: selected.id, name: selected.name };
    const written = this.older() ? null : writtenPlace(text, known);
    if (written) return written;
    if (known[0]) return repositoryPlace(known[0]);
    const first = this.older() ? this.workspace.projects()[0] : undefined;
    return first ? { kind: 'project', id: Number(first.id), name: first.name } : null;
  }

  // What became of it.
  private readonly attempted = signal<Attempt | null>(null);
  readonly attempt = this.attempted.asReadonly();
  private readonly begun = signal<Begun | null>(null);
  readonly written = computed(() => !!this.draft().trim() || !!this.files().length || !!this.attempted());
  /** Views that show it. Only somebody who is still looking is taken to the conversation. */
  readonly watched = signal(0);
  readonly receipt = computed(() => this.attempted()?.receipt ?? null);
  private readonly machine = computed(() => this.workspace.machine()?.name ?? 'the machine');
  /** Why the machine could not be reached. It stays while the next try is under way. */
  readonly trouble = linkedSignal<{ readonly id?: string; readonly live: boolean; readonly why?: string }, string>({
    source: () => { const machine = this.workspace.machine(); return { id: machine?.id, live: !!this.workspace.scopeId(), why: machine?.busy?.retrying ? machine.busy.meta : undefined }; },
    computation: ({ id, live, why }, before) => live ? '' : why ?? (before?.source.id === id ? before?.value ?? '' : ''),
  });
  /** The scope requests can go to, once the workspace is open in it. */
  private readonly live = computed(() => this.workspace.canRead() && !this.workspace.restoring() ? this.workspace.scopeId() : null);
  private readonly bridge = inject(ELEVENEX_BRIDGE, { optional: true });
  private memory: StartMemory | null = null;
  private machineId = '';
  private disposed = false;

  readonly message = computed<FirstMessage | null>(() => {
    const attempt = this.attempted();
    if (!attempt) return null;
    const { requestId, text, files, sendOrigin, isNew, error, action, state } = attempt, agent = this.agentOf(attempt);
    return {
      key: startKey(requestId), text, attachments: files, agent, isNew, ...(sendOrigin ? { sendOrigin } : {}),
      activity: this.activity(attempt), editable: state === 'waiting' || state === 'failed' && action === 'retry',
      ...(error ? { error, action: action === 'check' ? 'Check again' : action === 'open' ? 'Open it' : 'Try again' } : {}),
    };
  });

  constructor() {
    effect(() => {
      const machine = this.workspace.machine()?.id ?? '';
      if (machine && machine !== this.machineId) untracked(() => this.open(machine));
    });
    effect(() => {
      const scope = this.live(), wanted = this.watched() > 0 || !!this.attempted();
      if (scope && wanted) untracked(() => void this.read(scope));
    });
    effect(() => {
      const provider = this.agents.missing(), scope = this.live();
      if (provider && scope) untracked(() => void this.learn(scope, provider));
    });
    // A message goes as soon as the machine can take it. A lost reply is looked up, never sent as a new one.
    effect(onCleanup => {
      const attempt = this.attempted(), scope = this.live();
      if (!scope || !attempt || attempt.state !== 'waiting' && attempt.state !== 'checking') return;
      const { requestId, state, checks } = attempt;
      if (state === 'waiting') { untracked(() => void this.send(scope, requestId)); return; }
      const timer = setTimeout(() => void this.send(scope, requestId), CHECKS[checks - 1] ?? 0);
      onCleanup(() => clearTimeout(timer));
    });
    effect(onCleanup => {
      const draft = this.draft(), attempt = this.attempted();
      const timer = setTimeout(() => void this.keep(), 250);
      onCleanup(() => clearTimeout(timer));
      void draft; void attempt;
    });
    effect(() => {
      const leads = this.leads, known = leads?.known();
      if (!leads || !known || !this.live() || leads.error()) return;
      const goals = leads.cards().length > 0;
      untracked(() => { if (goals !== this.glimpse().goals) { this.glimpse.update(look => ({ ...look, goals })); this.memory?.remember({ goals }); } });
    });
    const keep = () => void this.keep();
    globalThis.addEventListener?.('pagehide', keep);
    this.destroy.onDestroy(() => {
      globalThis.removeEventListener?.('pagehide', keep);
      void this.keep(); this.disposed = true; this.reader.stop();
    });
  }

  write(text: string): void { this.draft.set(text); }
  choose(place: StartPlace): void {
    this.chosen.set(place);
    const attempt = this.attempted();
    // Another place is another request.
    if (attempt?.state === 'failed' && attempt.action === 'retry') this.patch({ place, requestId: crypto.randomUUID(), request: null, setup: undefined, error: undefined, state: 'waiting' });
  }
  attach(files: readonly File[]): void {
    const { accepted, refused } = acceptChatFiles(files, this.files());
    this.fileError.set(refused ? CHAT_FILE_LIMITS : '');
    // They are sent once there is a conversation. Until then having them is enough.
    this.files.update(rows => [...rows, ...accepted.map(file => ({ ...file, status: 'ready' as const, progress: 100 }))]);
    for (const file of accepted) if (file.kind === 'image') {
      void this.reader.read(file.file).then(preview => this.files.update(rows => rows.map(row => row.id === file.id ? { ...row, preview } : row)), () => undefined);
    }
  }
  detach(id: string): void { this.files.update(rows => rows.filter(row => row.id !== id)); this.fileError.set(''); }

  /** Shows the message at once. It goes now, or when the machine can take it. */
  submit(text: string, sendOrigin?: MessageSendOrigin): boolean {
    if (this.attempted() || this.restoring() || this.tooLong() || this.placeNeeded() || !text.trim() && !this.files().length) return false;
    this.attempted.set({
      requestId: crypto.randomUUID(), text: text.trim(), files: this.files(), place: this.placeOf(text), choice: this.agents.request(), state: 'waiting', activity: '',
      agent: this.answering(),
      checks: 0, request: null, older: false, isNew: true, ...(sendOrigin && !this.files().length ? { sendOrigin } : {}),
    });
    this.draft.set(''); this.files.set([]); this.fileError.set('');
    // The window can close with the next key.
    void this.keep();
    return true;
  }
  private answering(): FirstMessage['agent'] {
    const agent = this.agents.agent();
    return agent && { label: agent.harnessLabel ?? agent.harness, harness: agent.harness, mark: agent.mark };
  }
  /** Somebody who wrote before the machine was there gets its usual agent, once that is known. */
  private agentOf({ agent, choice }: Attempt): FirstMessage['agent'] {
    return agent ?? (choice.preset || choice.agent ? undefined : this.answering());
  }
  /** Gives the message back to the field it came from. */
  edit(): void {
    const attempt = this.attempted();
    if (!attempt || attempt.state !== 'waiting' && attempt.action !== 'retry') return;
    this.attempted.set(null);
    this.draft.update(rest => attempt.text + (rest.trim() ? '\n\n' + rest : ''));
    this.files.update(rest => [...attempt.files, ...rest]);
  }
  /** The one thing a stopped start offers. */
  act(): void {
    const attempt = this.attempted();
    if (attempt?.state !== 'failed') return;
    if (attempt.action === 'open') { this.patch({ state: 'started', error: undefined }); void this.show(attempt.requestId); }
    else this.patch({ state: attempt.action === 'check' ? 'checking' : 'waiting', checks: 0, error: undefined, isNew: false, ...(attempt.action === 'check' ? {} : { setup: undefined }) });
  }
  /** The conversation shows it now. What was written meanwhile goes along. */
  release(): string {
    const rest = this.draft();
    this.attempted.set(null); this.draft.set('');
    return rest;
  }

  /** The first message of a task, until its transcript has it. Every window sees the same. */
  messageOf(task: WorkspaceTask | null, session?: number): FirstMessage | null {
    const own = this.begun(), mine = own && own.receipt.task === task?.id ? own : null, start = task?.start;
    if (!task || !start && !mine || mine && session !== undefined && session !== mine.receipt.session) return null;
    const requestId = start?.requestId ?? mine!.requestId;
    if (this.taken().has(requestId)) return null;
    const shown = {
      key: startKey(requestId), text: start?.text ?? mine!.text, activity: '',
      ...(mine ? { attachments: mine.files, agent: mine.agent } : {}),
    };
    if (mine?.error) return { ...shown, error: mine.error, action: 'Try again' };
    if (task.state === 'failed') return { ...shown, error: task.setupIssue?.message ?? 'The workspace could not be prepared.', action: this.plainRetry(task) ? 'Try again' : 'Review setup' };
    if (start?.state === 'failed') return { ...shown, error: start.message ?? 'The message could not be handed over.', action: 'Edit and send' };
    return { ...shown, held: !!start || !!mine?.handing, activity: mine?.missing.length ? `Waits for ${listed(mine.missing, 3)}, not kept when the window closed` : mine?.left ? `Uploading ${mine.left === 1 ? 'a file' : mine.left + ' files'} · ${mine.percent}%` : setupActivity(task) };
  }
  /** What `messageOf` offers. Answers with text that belongs in the field. */
  async actOn(task: WorkspaceTask): Promise<string | null> {
    const own = this.begun(), scope = this.live();
    if (own?.error && own.receipt.task === task.id) { if (scope) void this.hand(scope, own); return null; }
    if (task.state === 'failed') {
      if (this.plainRetry(task)) await this.workspace.retryPreparation(undefined, task); else this.workspace.openEmptyTask(String(task.id));
      return null;
    }
    // Nobody has it any more, except this window.
    const back = task.start?.state === 'failed' ? task.start : !task.start && own?.receipt.task === task.id ? own : null;
    if (!back) return null;
    const { requestId, text } = back;
    this.taken.update(ids => new Set([...ids, requestId].slice(-20)));
    return text;
  }
  /** Failed messages that somebody took back into the field. */
  private readonly taken = signal<ReadonlySet<string>>(new Set());
  private plainRetry({ setupIssue }: WorkspaceTask): boolean {
    return !setupIssue || setupIssue.code === 'other' && !setupIssue.canUseSnapshot && !setupIssue.canUseSavedRef && !setupIssue.canExceedWorktreeLimit &&
      !setupIssue.closeFailed && (!setupIssue.workspaceRecovery || setupIssue.workspaceRecovery === 'prepare');
  }

  /** Read again, for somebody who is about to start something. */
  refresh(): void {
    const scope = this.live();
    if (scope && Date.now() - this.readAt > FRESH_MS) void this.read(scope, true);
  }

  reload(): void { const scope = this.live(); this.optionsError.set(''); if (scope) void this.read(scope, true); }

  private open(machine: string): void {
    void this.keep();
    const memory = this.memory = new StartMemory(machine, this.bridge);
    this.machineId = machine;
    this.options.set(null); this.optionsError.set(''); this.older.set(false); this.agents.reset(); this.readAt = 0; this.reading = undefined;
    this.glimpse.set(this.memory.glimpse());
    this.chosen.set(null); this.begun.set(null); this.files.set([]); this.fileError.set('');
    this.draft.set(''); this.attempted.set(null); this.unkept.set(''); this.restoring.set(true);
    void memory.open().then(writing => {
      if (this.disposed || this.memory !== memory) return;
      if (writing) this.restore(writing);
      this.restoring.set(false);
    }, () => {
      if (this.disposed || this.memory !== memory) return;
      this.restoring.set(false); this.unkept.set(UNKEPT);
    });
  }
  /** What another window left here, or this one before it was loaded again. */
  private restore({ draft, files, attempt }: StartWriting): void {
    // Without its files a message is not what somebody sent off. It is theirs to complete.
    const back = attempt && !attempt.sent && !attempt.older && attempt.request.files?.length ? attempt.request : null;
    const names = [...files, ...back?.files?.map(file => file.name) ?? []];
    this.draft.update(typed => [back?.text, draft, typed].filter(part => part?.trim()).join('\n\n'));
    if (names.length) this.fileError.set(`${listed(names, 8)} ${names.length === 1 ? 'was' : 'were'} not kept when the window closed. Attach ${names.length === 1 ? 'it' : 'them'} again.`);
    if (!attempt || back) return;
    const { request, sent, place, making, older = false } = attempt, { requestId, text, preset, agent } = request;
    this.attempted.set({ requestId, text, files: [], place, older, request: sent ? request : null, choice: { ...(preset ? { preset } : {}), ...(agent ? { agent } : {}) },
      agent: undefined, checks: 0, activity: '', isNew: false, ...(making ? { setup: 'uncertain' as const } : {}), state: sent || older || making ? 'checking' : 'waiting' });
  }
  /** Answers once it is on the disk of this computer, so that not even a crash sends a message as another one. */
  private async keep(): Promise<void> {
    const memory = this.memory, attempt = this.attempted();
    if (this.disposed || !memory || this.restoring()) return;
    const kept = await memory.keep({ draft: this.draft(), files: this.files().map(({ name }) => name.replace(/\p{Cc}/gu, ' ')), attempt: attempt && savedAttempt(attempt) });
    if (!this.disposed && this.memory === memory) this.unkept.set(kept ? '' : UNKEPT);
  }

  private read(scope: string, again = false): Promise<void> {
    if (this.reading || !again && (this.options() || this.older())) return this.reading ?? Promise.resolve();
    const machine = this.machineId, current = () => !this.disposed && machine === this.machineId && this.workspace.scopeId() === scope;
    const reading = (async () => {
      if (typeof this.api.workspaceStartOptions !== 'function') { this.older.set(true); return; }
      const reply = await this.api.workspaceStartOptions(scope, {}).catch(() => null);
      if (!current()) return;
      this.readAt = Date.now();
      if (!reply?.ok) {
        if (reply?.error.status === 404) this.older.set(true);
        else this.optionsError.set(reply?.error.message ?? 'The machine did not answer.');
        return;
      }
      this.accept(reply.value);
      if (reply.value.searching) void this.follow(scope, current);
    })().finally(() => { if (this.reading === reading) this.reading = undefined; });
    this.reading = reading;
    return reading;
  }
  /** One more read that answers when the whole machine was looked through. */
  private async follow(scope: string, current: () => boolean): Promise<void> {
    const reply = await this.api.workspaceStartOptions(scope, { wait: true }).catch(() => null);
    if (!current()) return;
    if (reply?.ok) this.accept(reply.value);
    else this.options.update(options => options && { ...options, searching: false });
  }
  private accept(options: StartOptions): void {
    this.older.set(false); this.optionsError.set(''); this.options.set(options); this.agents.learn(options.catalog);
    const { presets, defaultPreset } = options;
    this.glimpse.update(look => ({ ...look, presets, defaultPreset }));
    this.memory?.remember({ presets, defaultPreset });
  }
  private async learn(scope: string, provider: string): Promise<void> {
    if (this.agents.loading() || typeof this.api.workspaceStartOptions !== 'function') return;
    this.agents.loading.set(true);
    // An agent needs a moment to say what it offers. Without waiting the answer would only be that it has not yet.
    const reply = await this.api.workspaceStartOptions(scope, { provider, wait: true }).catch(() => null);
    if (this.disposed || this.workspace.scopeId() !== scope) return;
    this.agents.loading.set(false);
    // An empty answer is remembered too. Asking in a loop would not change it.
    this.agents.learn(reply?.ok && reply.value.catalog?.provider === provider ? reply.value.catalog
      : { provider, label: provider, models: [], model: null, reasoning: null, fast: false, reasoningAvailable: false, fastAvailable: false, error: null });
  }

  private patch(change: Partial<Attempt>): void { this.attempted.update(attempt => attempt && { ...attempt, ...change }); }
  private current(requestId: string): Attempt | null {
    const attempt = this.attempted();
    return !this.disposed && attempt?.requestId === requestId ? attempt : null;
  }

  private async send(scope: string, requestId: string): Promise<void> {
    const checking = this.current(requestId)?.state === 'checking';
    this.patch({ state: 'sending' });
    try {
      // They say where it starts, and whether this engine can do it in one step.
      await this.read(scope);
      const attempt = this.current(requestId);
      if (!attempt) return;
      const place = attempt.place ?? this.placeOf(attempt.text);
      if (attempt.older || this.older() && !attempt.request) { await this.sendOlder(scope, attempt, place, checking); return; }
      let request = attempt.request;
      if (!request) {
        const projectId = place?.kind === 'setup' ? await this.makeProject(scope, attempt, place) : place?.kind === 'project' ? place.id : undefined;
        if (!this.current(requestId)) return;
        request = { requestId, text: attempt.text, ...(projectId !== undefined ? { projectId } : place?.kind === 'repository' ? { paths: [place.path] } : {}), ...attempt.choice,
          ...(attempt.files.length ? { files: attempt.files.map(({ id, name, file }) => ({ id, name, size: file.size })) } : {}) };
        this.patch({ request, place });
        await this.keep();
        if (!this.current(requestId)) return;
      }
      const reply = await this.api.workspaceStart(scope, request);
      if (!reply.ok) throw new StartFailure(reply.error.message, uncertain(reply.error));
      const sent = this.current(requestId);
      if (sent) this.arrived(scope, sent, reply.value);
    } catch (error) {
      if (!this.current(requestId)) return;
      const known = error instanceof StartFailure;
      this.stopped(known ? error.message : 'The machine did not answer.', !known || error.uncertain);
    }
  }
  private stopped(message: string, unknown: boolean): void {
    const attempt = this.attempted();
    if (!attempt) return;
    if (unknown && attempt.checks < CHECKS.length) this.patch({ state: 'checking', checks: attempt.checks + 1 });
    else if (unknown && attempt.setup) this.patch({ state: 'failed', error: `${attempt.place?.name ?? 'The repository'} did not arrive. Nothing was started.`, action: 'retry' });
    else this.patch({ state: 'failed', error: unknown ? 'No answer yet. It may have started.' : message, action: unknown ? 'check' : 'retry' });
  }

  /** An address is cloned, and a folder without Git is set up, as a project of their own. */
  private async makeProject(scope: string, attempt: Attempt, place: Extract<StartPlace, { kind: 'repository' | 'setup' }>): Promise<number> {
    const found = async () => {
      if (typeof this.api.workspaceStartOptions !== 'function' || this.older()) return null;
      const reply = await this.api.workspaceStartOptions(scope, {}).catch(() => null);
      return reply?.ok ? reply.value.repositories.find(row => row.path === place.path)?.projectId ?? null : null;
    };
    if (attempt.setup === 'uncertain') {
      const id = await found();
      if (id === null) throw new StartFailure('', true);
      this.patch({ setup: undefined });
      return id;
    }
    let name = place.name;
    for (let copy = 2; copy < 10; copy++) {
      const free = await this.api.workspaceProjectNameAvailability(scope, name);
      if (!free.ok || free.value.available) break;
      name = `${place.name} ${copy}`;
    }
    this.patch({ setup: 'making' });
    await this.keep();
    const reply = await this.api.workspaceCreateProject(scope, { name, path: place.path, additionalPaths: [],
      repositorySetup: [{ path: place.path, ...(place.kind !== 'setup' ? {} : place.clone ? { clone: place.clone } : { initialize: true }) }], appearance: { look: 'letters', hue: projectHue(name) } });
    if (reply.ok) return reply.value.project.id;
    if (uncertain(reply.error)) { this.patch({ setup: 'uncertain' }); throw new StartFailure('', true); }
    throw new StartFailure(reply.error.message);
  }

  private async sendOlder(scope: string, attempt: Attempt, place: StartPlace | null, repeated: boolean): Promise<void> {
    if (!place || place.kind === 'text') throw new StartFailure('Choose a folder to start in.');
    const known = place.kind === 'project' ? place : { kind: 'project' as const, name: place.name, id: await this.makeProject(scope, attempt, place) };
    if (!this.current(attempt.requestId)) return;
    this.patch({ older: true, place: known });
    await this.keep();
    const receipt = await this.olderStart.prepare(scope, attempt.requestId, attempt.text, known, repeated || attempt.older);
    const prepared = this.current(attempt.requestId);
    if (prepared) this.arrived(scope, prepared, receipt);
  }

  private arrived(scope: string, attempt: Attempt, receipt: StartReceipt): void {
    const { requestId, text, files, older } = attempt, agent = this.agentOf(attempt);
    const begun: Begun = { requestId, text, files, agent, receipt, older, handing: !!files.length || older, left: files.length, percent: 0,
      missing: (attempt.request?.files ?? []).flatMap(({ id, name }) => files.some(file => file.id === id) ? [] : [name]) };
    this.begun.set(begun);
    this.patch({ state: 'started', receipt });
    void this.keep();
    // The choice was for this message. What it was used in is now the last used, also if it had to be made or cloned.
    this.chosen.set(null);
    void this.read(scope, true);
    if (files.length || older) void this.hand(scope, begun);
    if (this.watched()) void this.show(requestId); else this.attempted.set(null);
  }
  /** Files follow the receipt, because they belong to a conversation. An older engine gets the message last. */
  private async hand(scope: string, { requestId, receipt, files, older, text }: Begun): Promise<void> {
    const update = (change: Partial<Begun>) => this.begun.update(row => row?.requestId === requestId ? { ...row, ...change } : row);
    const mine = () => !this.disposed && this.begun()?.requestId === requestId;
    update({ error: undefined, handing: true });
    const paths = new Map<string, string>();
    try {
      for (const [index, file] of files.entries()) {
        const from = this.uploaded.get(file.id);
        if (from?.path) { paths.set(file.id, from.path); continue; }
        update({ left: files.length - index, percent: 0 });
        await uploadChatFile({
          target: { taskId: receipt.task, sessionId: receipt.session }, file, reader: this.reader, current: mine, from: from?.offset,
          send: part => this.client.upload(scope, part),
          progress: (percent, path, offset) => { this.uploaded.set(file.id, { offset, path }); if (path) paths.set(file.id, path); update({ percent }); },
        });
      }
      update({ left: 0 });
      if (!mine()) return;
      if (older) await this.olderStart.deliver(scope, receipt, [text, ...files.map(file => `[${file.name.replace(/[[\]\r\n]/gu, '_')}](<${paths.get(file.id) ?? ''}>)`)].filter(Boolean).join('\n\n'), this.leads?.limitRules().defaults ?? UNLIMITED);
      update({ handing: false });
    } catch (error) {
      if (mine()) update({ error: this.begun()?.left ? 'The files could not be uploaded.' : error instanceof Error && error.message ? error.message : 'The message could not be handed over.' });
    }
  }
  private readonly uploaded = new Map<string, { readonly offset: number; readonly path: string | null }>();

  /** Opens the conversation. The view stays until that shows the same message. */
  private async show(requestId: string): Promise<void> {
    const receipt = this.current(requestId)?.receipt, scope = this.live();
    if (!receipt || !scope) return;
    const opened = await this.workspace.openSession(scope, { taskId: receipt.task, sessionId: receipt.session, projectId: receipt.project });
    if (!opened && this.current(requestId)) {
      if (this.watched()) this.patch({ state: 'failed', error: 'It started, but could not be opened here.', action: 'open' });
      else this.attempted.set(null);
    }
  }

  private activity({ state, place, receipt, setup }: Attempt): string {
    if (state === 'started') return receipt ? this.messageOf(this.workspace.taskRecord(receipt.task))?.activity || 'Starting' : 'Starting';
    if (!this.live()) return state === 'waiting' ? `Goes out when ${this.machine()} is ready${this.trouble() && ' · ' + this.trouble()}` : `Waiting for ${this.machine()} to answer`;
    if (place?.kind === 'setup' && !this.attempted()?.request) return setup === 'uncertain' ? `Looking for ${place.name}` : place.clone ? `Cloning ${place.name}` : `Setting up ${place.name}`;
    return state === 'checking' ? 'Checking whether it arrived' : 'Starting';
  }
}

/** One quiet line for a workspace that gets ready. */
function setupActivity(task: WorkspaceTask): string {
  if (task.state !== 'preparing') return 'Starting';
  return task.setupStep === 'fetching' ? 'Getting the latest commits' : task.setupStep === 'waiting' ? 'Waiting for another workspace' : task.setupStep === 'sessions' ? 'Starting' : 'Preparing the workspace';
}
