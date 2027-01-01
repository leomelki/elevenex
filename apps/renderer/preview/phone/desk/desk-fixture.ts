import type { LeadDetail, LeadGoal, LeadRequest, LeadTalk, SessionChatPage } from '@elevenex/shared';
import { PhoneFixture } from '../phone-fixture';
import { deskPage, deskTrial } from './desk-trial';

const json = (body: unknown, status = 200) => Response.json(body, { status });
const failure = (message: string) => json({ code: 'stale-plan', message }, 409);

/** Wire responses for the real portable client. No fallback to a network, command or permission provider. */
export class DeskFixture {
  readonly phone = new PhoneFixture();
  readonly requests: LeadRequest[] = [];
  readonly calls: string[] = [];
  readonly queues: string[] = [];
  readonly plans = new Map<number, LeadDetail>(deskTrial().map(detail => [detail.goal.task, detail]));
  legacy = false;
  pageUnavailable = false;
  queueChanged = false;
  shotVersion = 7;
  change?: (action: LeadRequest) => Promise<Response>;
  onRead?: (task: number, signal?: AbortSignal | null) => Promise<Response | undefined>;
  onChat?: (task: number, signal?: AbortSignal | null) => Promise<void>;
  onImage?: (signal?: AbortSignal | null) => Promise<void>;

  goal(task: number): LeadGoal { return this.plans.get(task)!.goal; }
  manyLeads(): void {
    const example = this.goal(19), reply = this.plans.get(14)!.talks![2]!;
    for (let task = 31; task <= 46; task++) {
      const waiting = task % 2 === 1;
      this.plans.set(task, {
        goal: { ...example, task, session: task + 90, title: 'Review ' + task,
          question: waiting ? { ...example.question!, id: crypto.randomUUID() } : null },
        talks: waiting ? [] : [{ ...reply, id: crypto.randomUUID(), unread: 1, tasks: [] }],
        live: [], problem: null,
      });
    }
  }
  manyMessages(): string {
    const detail = this.plans.get(14)!, oldest = detail.talks![2]!;
    const newer = Array.from({ length: 8 }, (_, index) => ({ ...detail.talks![0]!, id: crypto.randomUUID(), at: Date.now() - index }));
    this.plans.set(14, { ...detail, talks: [...newer, oldest] });
    return oldest.id;
  }
  revise(task: number, patch: Partial<LeadGoal>): void {
    const current = this.plans.get(task)!;
    this.plans.set(task, { ...current, goal: { ...current.goal, ...patch } });
  }
  detail(task: number): Response {
    const detail = this.plans.get(task);
    if (!detail) return failure('No matching lead.');
    const goal = detail.goal;
    return json({ ...detail, talks: detail.talks?.slice(0, 8), goal: { ...goal,
      proof: goal.proof && { ...goal.proof, result: goal.proof.result ?? null },
      undo: goal.canUndo ? { chosen: goal.chosen } : null,
    } });
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const path = String(input).replace(/^\/phone\/preview-\d+\/api\/desktop-workspace/, '');
    this.calls.push(path);
    if (path.startsWith('/leads/')) {
      const task = Number(path.slice(7));
      return await this.onRead?.(task, init?.signal) ?? this.detail(task);
    }
    if (path.split('?')[0] === '/leads') {
      if (init?.method !== 'POST') {
        if (this.pageUnavailable) return failure('Cannot read this machine’s leads.');
        const page = deskPage([...this.plans.values()], this.legacy);
        return json({ ...page, items: page.items.map(card => ({ ...card, closed: card.closing ? 1 : null })) });
      }
      const action: LeadRequest = JSON.parse(String(init.body));
      this.requests.push(action);
      return this.change ? this.change(action) : this.apply(action);
    }
    if (path === '/tasks/18/artefacts/retry-summary?revision=7') {
      await this.onImage?.(init?.signal);
      return json({ artefact: { taskId: 18, sessionId: 108, id: 'retry-summary', revision: this.shotVersion,
        title: 'Retry summary', format: 'image', bytes: 8 }, content: 'data:image/png;base64,iVBORw0KGgo=' });
    }
    const match = /^\/tasks\/(\d+)\/sessions\/(\d+)\/chat$/.exec(path);
    if (match) {
      const task = Number(match[1]);
      if (init?.method === 'POST') {
        if (JSON.parse(String(init.body)).type !== 'resume-queue') return failure('Only queue resumption is available.');
        this.queues.push(path);
        const plan = this.plans.get(task)!;
        this.plans.set(task, { ...plan, talks: plan.talks?.map(talk => ({ ...talk, held: false })) });
        return json({ accepted: true });
      }
      await this.onChat?.(task, init?.signal);
      const response = await this.phone.fetch(input, init);
      if (!response.ok) return response;
      const chat: SessionChatPage = await response.json();
      const held = this.plans.get(task)?.talks?.find(row => row.held);
      return json({ ...chat, state: { ...chat.state, presets: [
        { id: 'careful', name: 'Careful review', provider: 'codex', providerLabel: 'Codex', model: 'gpt-6',
          modelLabel: 'GPT-6', reasoning: 'high', fast: false },
      ], ...(held ? { queueHeld: 'stopped', queue: [{ id: held.id, text: this.queueChanged ? 'Something else' : held.text }] } : {}) } });
    }
    return this.phone.fetch(input, init);
  };

  apply({ task, revision, command }: LeadRequest): Response {
    const current = this.plans.get(task);
    if (!current || current.goal.revision !== revision) return failure('The lead changed.');
    const { goal } = current;
    let talks = current.talks ?? [], prompt: string | null = null;
    const updated = revision + (command.action === 'read' ? 0 : 1);
    let next: LeadDetail = { ...current, goal: { ...goal, revision: updated } };
    const patch = (change: Partial<LeadGoal>) => { next = { ...next, goal: { ...next.goal, ...change } }; };
    switch (command.action) {
      case 'defer':
        if (goal.question) patch({ question: { ...goal.question, deferred: !goal.question.deferred } });
        break;
      case 'decide':
        patch({ question: null, canUndo: command.answer.kind === 'option',
          chosen: command.answer.kind === 'option' ? goal.question?.choice.options[command.answer.index]?.title : undefined });
        break;
      case 'undo': patch({ canUndo: false, question: deskTrial().find(row => row.goal.task === task)?.goal.question ?? null }); break;
      case 'pause': patch({ paused: command.paused }); break;
      case 'take':
      case 'handback': patch({ workers: goal.workers.map(w => w.task === command.child ?
        { ...w, state: command.action === 'take' ? 'held' : 'assigned' } : w) }); break;
      case 'limits': patch({ limits: command.limits }); break;
      case 'tell': {
        prompt = crypto.randomUUID();
        const ask: LeadTalk = { id: prompt, text: command.text, at: Date.now(), reply: '', state: 'waiting', tasks: [], cut: false };
        talks = [ask, ...talks.filter(row => row.id !== command.replyTo)];
        break;
      }
      case 'read': talks = talks.filter(row => row.id !== command.prompt); break;
      case 'accept':
        if (goal.proof) patch({ proof: { ...goal.proof, accepted: true } });
        next = { ...next, remote: 'origin' };
        break;
      case 'close': patch({ closed: { remote: command.remote, at: Date.now() } }); break;
      case 'reopen': patch({ closed: undefined }); break;
      default: return failure('Unsupported trial command.');
    }
    this.plans.set(task, { ...next, talks });
    return json({ task, session: goal.session, revision: updated, child: null, prompt, delivery: prompt ? 'queued' : null,
      ...(command.action === 'close' ? { closedTasks: [...command.children, task] } : {}) });
  }
}
