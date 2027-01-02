import type {
  DelegatedSessionWork, SessionAgentReference, SessionAgentTurnEntry, SessionChatBackgroundWork,
  SessionChatState, SessionChatWorkEvent,
} from '@elevenex/shared';
import {
  agentWorkLive, sessionAgentTitle,
  type AgentWorkAction, type AgentWorkCard, type AgentWorkMessage, type AgentWorkReply, type AgentWorkTarget,
  type ChatExchange, type WorkStep,
} from '../conversation';
import { reconcileDelegationReplies } from './session-chat-agent-messages';
const CARD_LIMIT = 16;
const timestamp = (value?: string | null) => {
  const at = value ? Date.parse(value) : NaN;
  return Number.isFinite(at) ? at : undefined;
};
type Runtime = {
  readonly sessions: ReadonlyMap<number, DelegatedSessionWork>;
  readonly native: ReadonlyMap<string, SessionChatBackgroundWork>;
  readonly recent: ReadonlyMap<string, SessionChatWorkEvent>;
  readonly references: ReadonlyMap<number, SessionAgentReference>;
  readonly nativeOutcomes: ReadonlyMap<string, NativeOutcome>;
  readonly previousLaunches: ReadonlyMap<string, NativeOutcome | undefined>;
  readonly nativeTitles: ReadonlyMap<string, string>;
};
type NativeOutcome = { readonly status?: AgentWorkCard['status']; readonly detail?: string; readonly at: string };
type AgentState = Pick<SessionChatState, 'work' | 'provider' | 'delegation' | 'nativeAgentInspection'>;
type Launch = { readonly key: string; readonly entry: SessionAgentTurnEntry };

interface TurnEntries {
  readonly id: string;
  readonly entries: readonly SessionAgentTurnEntry[];
}

function indexRuntime(work: AgentState['work'] | undefined, turns: readonly TurnEntries[]): Runtime {
  const native = new Map<string, SessionChatBackgroundWork>(), recent = new Map<string, SessionChatWorkEvent>();
  for (const item of work?.running ?? []) {
    if (item.agentId) native.set(item.agentId, item);
    if (item.parentToolUseId) native.set(item.parentToolUseId, item);
  }
  for (const item of work?.recent ?? []) {
    if (item.agentId) recent.set(item.agentId, item);
  }
  const references = new Map<number, SessionAgentReference>();
  const nativeOutcomes = new Map<string, NativeOutcome>();
  const previousLaunches = new Map<string, NativeOutcome | undefined>();
  const latestLaunch = new Map<string, { turnId: string; ids: Set<string> }>();
  const observe = (id: string, outcome: NativeOutcome) => {
    const previous = nativeOutcomes.get(id);
    if (!previous || Date.parse(outcome.at) >= Date.parse(previous.at)) nativeOutcomes.set(id, outcome);
  };
  const nativeTitles = new Map<string, string>();
  for (const { id: turnId, entries } of turns) {
    const add = (entry: SessionAgentTurnEntry | undefined) => {
      const reference = entry?.result?.session;
      if (reference?.title) references.set(reference.sessionId, reference);
      if (entry?.endedAt && !entry.failed) {
        const id = nativeControlTarget(entry);
        if (id && (entry.result?.status || entry.operation.type === 'stop'))
          observe(id, { status: entry.result?.status ?? 'stopped', detail: entry.result?.detail, at: entry.endedAt });
        else if (id && entry.result?.delivery === 'accepted' && nativeOutcomes.get(id)?.status === 'stopped')
          observe(id, { at: entry.endedAt });
        for (const agent of entry.result?.agents ?? []) observe(agent.agentId, { ...agent, at: entry.endedAt });
      }
      if (entry?.operation.type === 'native' && entry.result?.agentId) {
        const id = entry.result.agentId;
        const prior = latestLaunch.get(id);
        if (prior?.turnId === turnId) prior.ids.add(entry.id);
        else {
          // A resumed OpenCode task may reuse the same child in a new turn.
          // Older launches keep their handoff and never control the new run.
          if (prior) {
            for (const launch of prior.ids) previousLaunches.set(launch, nativeOutcomes.get(id));
            nativeOutcomes.delete(id);
          }
          latestLaunch.set(id, { turnId, ids: new Set([entry.id]) });
        }
        if (entry.operation.title) nativeTitles.set(id, entry.operation.title);
      }
    };
    for (const entry of entries) add(entry);
  }
  return { native, recent, references, nativeOutcomes, previousLaunches, nativeTitles, sessions: new Map(work?.sessions?.map(item => [item.session.sessionId, item])) };
}

function target(session?: SessionAgentReference): AgentWorkTarget | undefined {
  return session && { kind: 'session', session };
}
function sessionOf(entry: SessionAgentTurnEntry, runtime: Runtime): SessionAgentReference | undefined {
  const receipt = entry.result?.session;
  const id = receipt?.sessionId ?? (entry.operation.sessions?.length === 1 ? entry.operation.sessions[0] : undefined);
  if (!id) return undefined;
  const known = runtime.sessions.get(id)?.session ?? runtime.references.get(id);
  return known ? {
    sessionId: id, taskId: known.taskId ?? receipt?.taskId, title: known.title ?? receipt?.title,
    selection: known.selection ?? receipt?.selection,
  } : receipt ?? { sessionId: id };
}
/** Native controls address one harness agent by ID and carry no Elevenex session. */
function nativeControlTarget(entry: SessionAgentTurnEntry): string | undefined {
  const { operation } = entry;
  return (operation.type === 'message' || operation.type === 'stop') && !operation.sessions?.length && operation.agents?.length === 1
    ? operation.agents[0] : undefined;
}
function sessionLabel(entry: SessionAgentTurnEntry, runtime: Runtime): string {
  const agentId = nativeControlTarget(entry);
  if (agentId) return runtime.native.get(agentId)?.title || runtime.nativeTitles.get(agentId) || 'agent';
  const ref = sessionOf(entry, runtime);
  return ref?.title || entry.operation.title || (ref ? sessionAgentTitle(ref) : 'agent');
}
function waitingFor(entry: SessionAgentTurnEntry, runtime: Runtime): string {
  const ids = entry.operation.sessions ?? [];
  if (ids.length === 1) return sessionLabel(entry, runtime);
  const titles = ids.map(id => (runtime.sessions.get(id)?.session ?? runtime.references.get(id))?.title);
  if (ids.length > 1 && ids.length <= 2 && titles.every(Boolean)) return titles.join(' and ');
  return ids.length ? ids.length + ' agents' : 'agents';
}
function messageStatus(entry: SessionAgentTurnEntry, work?: DelegatedSessionWork): AgentWorkMessage['status'] {
  const receipt = entry.result;
  if (entry.failed) return 'Failed';
  if (receipt?.messageId && work?.delivered?.includes(receipt.messageId)) return 'Delivered';
  if (receipt?.delivery === 'queued') return 'Queued';
  if (receipt?.delivery === 'accepted') return 'Delivered';
  if (entry.endedAt || receipt) return 'Unconfirmed';
  return 'Sending…';
}

function describe(entry: SessionAgentTurnEntry, runtime: Runtime, live: boolean): AgentWorkAction {
  const { operation, result, failed } = entry;
  const active = live && !entry.endedAt && !failed;
  const name = sessionLabel(entry, runtime);
  const session = sessionOf(entry, runtime);
  const detail = result?.detail;
  switch (operation.type) {
    case 'message':
      return {
        label: (failed ? 'Couldn’t message ' : active ? 'Messaging ' : 'Messaged ') + name,
        detail: detail ?? operation.message,
        status: active || entry.endedAt || failed ? messageStatus(entry, session && runtime.sessions.get(session.sessionId)) : 'Unconfirmed',
        target: target(session),
      };
    case 'wait': {
      const before = waitingFor(entry, runtime);
      const label = failed ? 'Couldn’t wait for ' + before
        : active ? 'Waiting for ' + before
        : result?.event === 'timeout' ? 'Stopped waiting for ' + before
        : result?.status === 'waiting' ? name + ' needs you'
        : result?.status === 'error' ? name + ' failed'
        : result?.status === 'paused' ? name + ' paused'
        : result?.status === 'completed' ? name + ' finished'
        : 'Wait ended for ' + before;
      return { label, detail: failed ? detail : undefined, target: target(session) };
    }
    case 'stop':
      return { label: (failed ? 'Couldn’t stop ' : active ? 'Stopping ' : 'Stopped ') + name, detail, target: target(session) };
    case 'read':
    case 'search':
      return {
        label: (operation.type === 'read' ? (failed ? 'Couldn’t read ' : active ? 'Reading ' : 'Read ')
          : (failed ? 'Couldn’t search ' : active ? 'Searching ' : 'Searched ')) + name,
        detail, target: target(session),
      };
    case 'catalog':
      return { label: failed ? 'Couldn’t check available agents' : active ? 'Checking available agents' : 'Checked available agents', detail };
    case 'native-wait': {
      const count = operation.agents?.length ?? 0;
      const names = operation.agents?.map(id => runtime.native.get(id)?.title || runtime.nativeTitles.get(id)).filter(Boolean);
      const group = names?.length === count && names.length ? names.join(' and ') :
        count ? count + (count === 1 ? ' agent' : ' agents') : 'agents';
      return { label: (active ? 'Waiting for ' : failed ? 'Couldn’t wait for ' : 'Wait ended for ') + group };
    }
    case 'launch':
    case 'native':
      return { label: (failed ? 'Couldn’t start ' : active ? 'Starting ' : 'Started ') + name, detail, target: target(session) };
  }
}

function cardFor(launch: Launch, operations: readonly SessionAgentTurnEntry[], quoted: ReadonlySet<string>, runtime: Runtime,
  state: AgentState | null, live: boolean, taskId?: number): AgentWorkCard {
  const { key, entry } = launch;
  const { result, operation } = entry;
  const startedAt = timestamp(entry.at);
  const endedAt = timestamp(entry.endedAt);
  const failed = entry.failed || result?.status === 'error';
  if (operation.type === 'native') {
    const lookup = result?.agentId ?? entry.toolId ?? entry.id;
    const previous = runtime.previousLaunches.has(entry.id);
    const work = previous ? undefined : runtime.native.get(lookup), recent = previous ? undefined : runtime.recent.get(lookup);
    const agentId = work?.agentId ?? recent?.agentId ?? result?.agentId;
    const later = previous ? runtime.previousLaunches.get(entry.id) : agentId ? runtime.nativeOutcomes.get(agentId) : undefined;
    const received = later && Date.parse(later.at) >= (startedAt ?? 0) ? later : undefined;
    const receipt = result?.status;
    const reported = receipt === 'running' && !live ? 'unavailable' : receipt;
    // On reconnect a harness can confirm the same status with a new observation
    // time and no output. Keep the actual handback and its completion time.
    const sameHandback = received?.status === recent?.agentStatus && !!received?.detail && !recent?.detail;
    const recentFirst = !!recent?.agentStatus && !sameHandback && (!received || (timestamp(recent.at) ?? 0) > Date.parse(received.at));
    const status = work?.status ?? (recentFirst ? recent?.agentStatus : received?.status) ?? recent?.agentStatus ??
      (failed ? 'error' : reported ?? (live ? 'pending' : 'unavailable'));
    return {
      id: key, title: work?.title || operation.title || 'Agent',
      source: 'native',
      status, selection: operation.identity || state?.provider ? {
        provider: operation.identity?.provider ?? state?.provider ?? 'agent',
        model: work?.model ?? recent?.model ?? operation.identity?.model,
        effort: work?.effort ?? recent?.effort ?? operation.identity?.effort,
      } : undefined,
      detail: work?.detail || (recentFirst ? recent?.detail : received?.detail) || recent?.detail || result?.detail || '',
      startedAt: timestamp(work?.startedAt) ?? startedAt,
      endedAt: agentWorkLive(status) ? undefined : timestamp(recentFirst ? recent?.at : received?.at ?? recent?.at) ?? endedAt,
      stoppable: work?.stoppable === true,
      target: agentId && (state?.nativeAgentInspection || work?.inspectable || recent)
        ? { kind: 'native', agentId } : undefined,
    };
  }
  const ref = sessionOf(entry, runtime);
  const progress = ref && runtime.sessions.get(ref.sessionId);
  const related = ref ? operations.filter(op => op !== entry && (
    op.result?.session?.sessionId === ref.sessionId ||
    (!op.result?.session && op.operation.sessions?.length === 1 && op.operation.sessions[0] === ref.sessionId)
  )) : [];
  const terminal = related.filter(op => !op.failed && (
    (op.operation.type === 'wait' && (op.result?.status === 'completed' || op.result?.status === 'error')) ||
    (op.operation.type === 'stop' && op.result?.status === 'stopped')
  )).at(-1) ?? (entry.endedAt && result?.session && (result.event === 'completed' || result.event === 'failed') ? entry : undefined);
  const lastTouch = timestamp(terminal?.endedAt);
  const latestMessage = related.filter(op => op.operation.type === 'message' && !op.failed).at(-1);
  const superseded = latestMessage && (timestamp(latestMessage.at) ?? 0) > (lastTouch ?? Infinity);
  const recorded = !superseded ? terminal : undefined;
  // A later turn in the same session must not rewrite a recorded handoff.
  const status = recorded?.result?.status ?? progress?.status ??
    (failed ? 'error' : result?.status === 'running' && !live ? 'unavailable' : result?.status) ??
    (live ? 'pending' : 'unavailable');
  return {
    id: key, title: ref?.title || operation.title || (ref ? sessionAgentTitle(ref) : 'Agent session'),
    source: 'session',
    ...(taskId !== undefined && ref?.taskId !== undefined && ref.taskId !== taskId ? { elsewhere: true as const } : {}),
    status, selection: ref?.selection ?? operation.identity,
    detail: recorded && quoted.has(recorded.id) ? '' :
      recorded?.result?.detail || (failed && !progress ? result?.detail : undefined) || progress?.detail || result?.detail || '',
    startedAt: recorded ? startedAt : timestamp(progress?.startedAt) ?? startedAt,
    endedAt: agentWorkLive(status) ? undefined : timestamp(recorded?.endedAt ?? progress?.endedAt) ?? endedAt,
    target: target(ref),
    stoppable: !recorded && ref?.taskId === taskId && (progress?.status === 'running' || progress?.status === 'waiting'),
  };
}

function launchIdentity(entry: SessionAgentTurnEntry): string {
  const { operation, result } = entry;
  return operation.requestId ? 'request:' + operation.requestId :
    result?.session ? 'session:' + result.session.sessionId :
    result?.agentId ? 'native:' + result.agentId : entry.id;
}
function launches(operations: readonly SessionAgentTurnEntry[]): readonly Launch[] {
  const found = new Map<string, Launch>();
  for (const entry of operations) {
    const { operation, result } = entry;
    if (operation.type !== 'launch' && operation.type !== 'native') continue;
    const identity = launchIdentity(entry);
    const previous = found.get(identity);
    if (!previous && found.size >= CARD_LIMIT) break;
    // Keep the first mounted row through a retry. An unconfirmed replay cannot
    // replace an earlier receipt with fewer facts.
    if (previous?.entry.result?.session && !result?.session) continue;
    found.set(identity, { key: previous?.key ?? entry.id, entry });
  }
  return [...found.values()];
}

/** Delivered messages name only the sending session; fill in what this view knows. */
function deliveredSteps(steps: readonly WorkStep[], known: (id: number) => SessionAgentReference | undefined): readonly WorkStep[] {
  let changed = false;
  const next = steps.map(step => {
    const reply = step.agentReply;
    const session = reply?.delivery && reply.sender.kind === 'session' && !reply.sender.session.title ? reply.sender.session : undefined;
    const reference = session && known(session.sessionId);
    if (!reply || !session || !reference?.title) return step;
    changed = true;
    return { ...step, agentReply: { ...reply, sender: { kind: 'session' as const, session: {
      ...session, title: reference.title,
      taskId: session.taskId ?? reference.taskId, selection: session.selection ?? reference.selection,
    } } } };
  });
  return changed ? next : steps;
}

/** A harness agent's message names it as its launch card does, with the same identity and inspector. */
function nativeSender(reply: AgentWorkReply, runtime: Runtime, state: AgentState | null, card?: AgentWorkCard): AgentWorkReply {
  const sender = reply.sender;
  if (sender.kind !== 'native' || !sender.agentId) return reply;
  const id = sender.agentId;
  const work = runtime.native.get(id), recent = runtime.recent.get(id);
  const provider = card?.selection?.provider ?? state?.provider;
  const selection = card?.selection ?? (provider ? {
    provider, model: work?.model ?? recent?.model, effort: work?.effort ?? recent?.effort,
  } : undefined);
  const target = card?.target ?? (state?.nativeAgentInspection || work?.inspectable || recent ? { kind: 'native' as const, agentId: id } : undefined);
  return { ...reply, sender: {
    ...sender, title: card?.title || work?.title || runtime.nativeTitles.get(id) || sender.title,
    ...(selection ? { selection } : {}), ...(target ? { target } : {}),
  } };
}

function project(source: ChatExchange, runtime: Runtime, state: AgentState | null, taskId?: number) {
  const returns = state?.delegation?.returns;
  const returnedTo = returns?.filter(receipt => source.replyIds?.includes(receipt.itemId));
  const sender = source.sender;
  const parent = state?.delegation?.parent;
  const known = (id: number) => runtime.sessions.get(id)?.session ?? runtime.references.get(id) ??
    (parent?.sessionId === id ? parent : undefined);
  // An update names a session and leaves out which agent it is and where it works.
  const complete = (session: SessionAgentReference) => {
    const found = session.title && session.selection && session.taskId !== undefined ? undefined : known(session.sessionId);
    return found ? { sessionId: session.sessionId, taskId: session.taskId ?? found.taskId, title: session.title || found.title, selection: session.selection ?? found.selection } : session;
  };
  const session = sender && complete(sender.session), updates = sender?.updates?.map(update => {
    const from = complete(update.session);
    return from === update.session ? update : { ...update, session: from };
  });
  const upgradedSender = sender && session && (session !== sender.session || updates?.some((update, index) => update !== sender.updates![index]))
    ? { ...sender, session, ...(updates ? { updates } : {}) } : sender;
  const delivered = deliveredSteps(source.steps, known);
  const exchange = delivered === source.steps ? source : { ...source, steps: delivered };
  // A harness agent launched in an earlier turn still names its later messages.
  if (!exchange.agentIndex?.length && !exchange.steps.some(step => step.agentEntry || step.agentReply?.sender.kind === 'native')) {
    return returnedTo?.length || upgradedSender !== sender ? { ...exchange, sender: upgradedSender, returnedTo } : exchange;
  }
  const calls = new Map(exchange.agentIndex?.map(entry => [entry.id, entry]));
  const quoted = new Set<string>();
  for (const step of exchange.steps) {
    const entry = step.agentEntry;
    if (!entry) continue;
    const prior = calls.get(entry.id);
    // A full reply on the receipt cannot replace a compact call's preview.
    if (!prior?.result || (step.id === entry.id && entry.result) || (entry.result?.reply && !prior.result.detail))
      calls.set(entry.id, entry);
    if (!entry.failed && entry.result?.reply && entry.result.session && step.id !== entry.id) quoted.add(entry.id);
  }
  const operations = [...calls.values()];
  const live = exchange.status === 'live';
  const groups = launches(operations);
  const groupedLaunches = new Set(groups.map(launch => launchIdentity(launch.entry)));
  const cards = groups.map(launch => cardFor(launch, operations, quoted, runtime, state, live, taskId));
  const ownSessions = new Set(cards.flatMap(card => card.target?.kind === 'session' ? [card.target.session.sessionId] : []));
  const native = new Set(cards.flatMap(card => card.target?.kind === 'native' ? [card.target.agentId] : []));
  const nativeCards = new Map(groups.flatMap((launch, index) => {
    const card = cards[index]!;
    const agentId = card.target?.kind === 'native' ? card.target.agentId : launch.entry.result?.agentId;
    return card.source === 'native' && agentId ? [[agentId, card] as const] : [];
  }));
  const first = groups[0]?.key;
  // An unsolicited child handback updates its card; it does not mean the
  // parent issued a wait. Only a native tool call owns a settled wait line.
  const waiting = operations.filter(entry => !entry.failed && (entry.operation.type === 'wait' ||
    (entry.operation.type === 'native-wait' && (entry.toolId || !entry.endedAt)))).at(-1);
  const coversNative = (entry: SessionAgentTurnEntry) => !!entry.operation.agents?.length && entry.operation.agents.every(id => native.has(id));
  const attachedWait = waiting && ((!!waiting.operation.sessions?.length && waiting.operation.sessions.every(id => ownSessions.has(id))) || coversNative(waiting));
  const wait = attachedWait && live && !quoted.has(waiting.id) ? describe(waiting, runtime, live).label : undefined;
  const steps = reconcileDelegationReplies(exchange.steps.flatMap((step): WorkStep[] => {
    const source = step.agentEntry;
    // A harness agent's message reads as a reply; its card already shows a bare outcome.
    const inbound = step.agentReply;
    if (inbound?.sender.kind === 'native') {
      if (source && coversNative(source) && !inbound.text && !inbound.withheld) return [];
      const agentId = inbound.sender.agentId;
      return [{ ...step, agentReply: nativeSender(inbound, runtime, state, agentId ? nativeCards.get(agentId) : undefined) }];
    }
    if (!source) return [step];
    const reply = step.id !== source.id ? source.result?.reply : undefined;
    if (reply && source.result?.session) {
      const ref = sessionOf(source, runtime) ?? source.result.session;
      const changes = ref.taskId === taskId ? reply.changes : undefined;
      const assignmentId = source.operation.type === 'wait' && source.result.status === 'completed' ? source.result.assignmentId : undefined;
      return [{ ...step, kind: 'note', agentReply: {
        sender: { kind: 'session', session: ref }, replyId: reply.id, text: reply.text, truncated: reply.truncated,
        ...(assignmentId !== undefined ? { assignmentId } : {}),
        files: changes?.files, totalFiles: changes?.total, sharedChanges: changes?.shared,
      } }];
    }
    const entry = calls.get(source.id) ?? source;
    // A returned outcome or typed notice keeps its own heading unless a mounted card already shows it.
    // A notice carrying the agent's full output stays: the card holds only a bounded excerpt.
    if (source.operation.type === 'native-wait' && (step.kind === 'note' || step.marker === 'event' || (!source.toolId && step.verb)))
      return coversNative(source) && !step.output ? [] : [step];
    if (step.id === first && cards.length)
      return [{ ...step, agentBoard: { agents: cards, wait, waiting: !!wait && !waiting?.endedAt }, status: live ? 'running' : 'done' }];
    if ((entry.operation.type === 'launch' || entry.operation.type === 'native') && groupedLaunches.has(launchIdentity(entry))) return [];
    const mergedWait = entry.operation.type === 'wait' && !entry.failed &&
      !!entry.operation.sessions?.length && entry.operation.sessions.every(id => ownSessions.has(id)) &&
      (entry === waiting || entry.result?.status === 'completed');
    if (mergedWait || (entry.operation.type === 'native-wait' && !entry.failed && coversNative(entry))) return [];
    // Stopping an agent on this turn's board is its card's status; messages stay in the thread as actions.
    const controlled = nativeControlTarget(entry);
    if (controlled && entry.operation.type === 'stop' && native.has(controlled) && entry.endedAt && !entry.failed) return [];
    const status = entry.operation.type === 'message' && (entry.failed || entry.endedAt || entry.result)
      ? entry.failed ? 'failed' : 'done'
      : step.status;
    return [{ ...step, status, agentAction: describe(entry, runtime, live) }];
  }));
  const boundary = exchange.answerBeforeStepId
    ? exchange.steps.slice(exchange.steps.findIndex(step => step.id === exchange.answerBeforeStepId))
    : [];
  const retained = new Set(steps.map(step => step.id));
  return { ...exchange, steps, agentCards: cards, sender: upgradedSender, returnedTo,
    answerBeforeStepId: boundary.find(step => retained.has(step.id))?.id };
}

/** Keeps unaffected turns referentially stable through child-only feed updates. */
export class SessionAgentTurnProjection {
  private readonly cache = new WeakMap<ChatExchange, { signature?: string; exchange: ChatExchange; context: object }>();
  private readonly stepEntries = new WeakMap<readonly WorkStep[], readonly SessionAgentTurnEntry[]>();
  private indexed?: { work: AgentState['work'] | undefined; turns: readonly TurnEntries[]; runtime: Runtime };
  private context?: { runtime: Runtime; provider: AgentState['provider'] | undefined; delegation: AgentState['delegation'];
    inspection: boolean; taskId?: number };

  project(exchanges: readonly ChatExchange[], state: AgentState | null, taskId?: number): readonly ChatExchange[] {
    const turns: TurnEntries[] = [];
    for (const exchange of exchanges) {
      let fromSteps = this.stepEntries.get(exchange.steps);
      if (!fromSteps) {
        fromSteps = exchange.steps.flatMap(step => step.agentEntry ? [step.agentEntry] : []);
        this.stepEntries.set(exchange.steps, fromSteps);
      }
      const fromIndex = exchange.agentIndex;
      if (fromIndex?.length || fromSteps.length) {
        const entries = fromIndex?.length ? [...fromIndex, ...fromSteps] : fromSteps;
        turns.push({ id: exchange.id, entries });
      }
    }
    const work = state?.work, previous = this.indexed;
    const indexed = previous && previous.work === work && previous.turns.length === turns.length &&
      turns.every(({ id, entries }, index) => {
        const prior = previous.turns[index];
        return prior?.id === id && prior.entries.length === entries.length &&
          entries.every((entry, position) => entry === prior.entries[position]);
      }) ? previous : { work, turns, runtime: indexRuntime(work, turns) };
    this.indexed = indexed;
    const runtime = indexed.runtime, current = this.context;
    const provider = state?.provider, delegation = state?.delegation, inspection = state?.nativeAgentInspection ?? false;
    const context = current && current.runtime === runtime && current.provider === provider &&
      current.delegation === delegation && current.inspection === inspection && current.taskId === taskId
      ? current : { runtime, provider, delegation, inspection, taskId };
    this.context = context;
    return exchanges.map(exchange => {
      const old = this.cache.get(exchange);
      if (old?.context === context) return old.exchange;
      const next = project(exchange, runtime, state, taskId);
      const signature = next === exchange ? undefined : JSON.stringify([next.agentCards, next.sender, next.returnedTo,
        next.steps.flatMap(step => step.agentAction || step.agentBoard || step.agentReply
          ? [[step.id, step.agentAction, step.agentBoard?.wait, step.agentReply?.sender]] : [])]);
      const projected = old && old.signature === signature ? old.exchange : next;
      this.cache.set(exchange, { signature, exchange: projected, context });
      return projected;
    });
  }
}
