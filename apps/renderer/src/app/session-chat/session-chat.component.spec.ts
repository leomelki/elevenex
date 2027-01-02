import type { BackendApi } from '@elevenex/shared';
import { TestBed, type ComponentFixture } from "@angular/core/testing";
import { Component, signal } from "@angular/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  BackendResult,
  SessionChatItem,
  SessionChatPage,
  SessionChatRead,
  SessionChatState,
  SessionChatSlashReply,
  SessionChatCommandReply,
  SessionChatContent,
  SessionChatContentRead,
} from "@elevenex/shared";
import {
  BackendClientService,
  BACKEND_API, ELEVENEX_BRIDGE,
} from "../backend/backend-client.service";
import { SessionChatDrafts, SessionDraft } from "./session-chat-drafts";
import { chatBodyRevision } from './session-chat-body-cache';
import { chatPage, chatState } from '../testing/samples';
import { SessionChatComponent } from "./session-chat.component";
import { MarkdownComponent, NowLineComponent, PresetCreatorComponent } from "../conversation";

const state = chatState();
const item = (
  id: string,
  kind: SessionChatItem["kind"],
  text: string,
): SessionChatItem => ({
  id,
  kind,
  text,
  timestamp: "2026-10-28T12:00:00Z",
  toolId: null,
  toolName: null,
  toolKind: null,
  input: "",
  error: false,
  truncated: false,
});

beforeEach(() => {
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  vi.stubGlobal("matchMedia", () => ({
    matches: true,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
  }));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  TestBed.resetTestingModule();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
async function settle<T>(fixture: ComponentFixture<T>): Promise<void> {
  for (let pass = 0; pass < 15; pass++) {
    await Promise.resolve();
    fixture.detectChanges();
  }
  await fixture.whenStable();
}

function setup(items: readonly SessionChatItem[] = [], opened = state, initialRead?: Promise<BackendResult<SessionChatPage>>) {
  let page = chatPage({ cursor: "cursor", items, state: opened });
  interface Live { open: boolean; delivery: number; send(page: SessionChatPage): void }
  let live: Live | undefined;
  let resolve!: (value: BackendResult<SessionChatCommandReply>) => void;
  const visibilityListeners = new Set<(hidden: boolean) => void>();
  const bridge = {
    onWindowHiddenChanged: (listener: (hidden: boolean) => void) => {
      visibilityListeners.add(listener);
      return () => { visibilityListeners.delete(listener); };
    },
    writeClipboardText: vi.fn<(text: string) => Promise<void>>(async () => undefined),
    sessionChatCatalog: vi.fn(async (_scope: string, input: { provider: string }) => ({
      ok: true as const,
      value: {
        provider: input.provider, label: input.provider,
        models: [{ id: "sonnet", label: "Sonnet", reasoningEfforts: ["low", "high"], supportsFastMode: false }],
        model: "sonnet", reasoning: "high", fast: false,
        reasoningAvailable: true, fastAvailable: false, error: null,
      },
    })),
    sessionChatSlash: vi.fn<BackendApi['sessionChatSlash']>(async (_scope, { taskId, sessionId, provider }) =>
      ({ ok: true, value: { taskId, sessionId, provider, items: [] } })),
    sessionChatMedia: vi.fn(async (_scope: string, input: { itemId: string; mediaId: string }) => ({ ok: true as const, value: { ...input, source: 'data:image/png;base64,iVBORw0KGgo=' } })),
    sessionChatRead: vi.fn<(scope: string, input: SessionChatRead) => Promise<BackendResult<SessionChatPage>>>(async () => {
      if (initialRead) { const pending = initialRead; initialRead = undefined; return pending; }
      return { ok: true as const, value: page };
    }),
    sessionChatContent: vi.fn<(scope: string, input: SessionChatContentRead) => Promise<BackendResult<SessionChatContent>>>(async (_scope, input) => ({ ok: true,
      value: { itemId: input.itemId, part: input.part, offset: input.offset, text: `Complete ${input.part} for ${input.itemId}`, total: 100, nextOffset: null } })),
    sessionChatCommand: vi.fn(
      () =>
        new Promise<BackendResult<SessionChatCommandReply>>((yes) => {
          resolve = yes;
        }),
    ),
    sessionChatDelivery: vi.fn(async () => ({ ok: false as const, error: { code: 'http', status: 404, message: 'Unknown message' } })),
    sessionChatCancel: vi.fn(async () => undefined),
    // A new stream begins with what a read brings. One that goes on waits for `publish`.
    sessionChatStream: vi.fn<BackendApi['sessionChatStream']>((scopeId, { taskId, sessionId, watchId, after, known }, receive) => {
      const target = { scopeId, taskId, sessionId, watchId };
      const stream: Live = live = { open: true, delivery: 0, send(page: SessionChatPage) { void receive({ ...target, type: 'page', delivery: ++this.delivery, page }); } };
      if (!after) void bridge.sessionChatRead(scopeId, { taskId, sessionId, requestId: watchId, known }).then(reply => {
        if (!stream.open) return;
        if (reply.ok) stream.send(reply.value);
        else void receive({ ...target, type: 'closed', error: reply.error });
      });
      return { started: Promise.resolve({ ok: true, value: { accepted: true } }), close: () => { stream.open = false; } };
    }),
  };
  const scope = { id: "scope", environment: { kind: "local" } };
  const connection = signal<{ revision: number; scope: typeof scope | null }>({ revision: 1, scope });
  TestBed.configureTestingModule({
    providers: [
      SessionChatDrafts,
      { provide: BACKEND_API, useExisting: ELEVENEX_BRIDGE }, { provide: ELEVENEX_BRIDGE, useValue: bridge },
      {
        provide: BackendClientService,
        useValue: { state: connection },
      },
    ],
  });
  const fixture = TestBed.createComponent(SessionChatComponent);
  fixture.componentRef.setInput("selection", {
    scopeId: "scope",
    taskId: 1,
    sessionId: 2,
  });
  fixture.detectChanges();
  return {
    fixture,
    root: fixture.nativeElement as HTMLElement,
    bridge,
    setWindowHidden: (hidden: boolean) => { for (const listener of visibilityListeners) listener(hidden); },
    disconnect: () => connection.set({ revision: 2, scope: null }),
    /** The conversation as it is from now on. */
    publish: (next: Partial<SessionChatPage>) => {
      page = chatPage({ cursor: "cursor", ...next });
      if (live?.open) live.send(page);
    },
    complete: (
      result: BackendResult<SessionChatCommandReply> = {
        ok: true,
        value: { accepted: true },
      },
    ) => resolve(result),
  };
}

describe('a first message that the task still holds', () => {
  const waiting = { key: 'start:1', text: 'Add dark mode', activity: 'Preparing the workspace' };

  it('is the first turn, and the real one goes on with the same bubble', async () => {
    const { fixture, root, publish } = setup();
    fixture.componentRef.setInput('firstMessage', waiting); fixture.componentRef.setInput('workspaceUnavailable', true);
    await settle(fixture);
    const bubble = root.querySelector('ex-message'), turn = root.querySelector('ex-turn');
    expect(bubble?.textContent).toContain('Add dark mode');
    expect(turn?.querySelector('.work-label')?.textContent?.trim()).toBe('Preparing the workspace');
    expect(root.querySelector('ex-session-welcome')).toBeNull();
    // Writing goes on, sending waits.
    const field = root.querySelector('textarea')!;
    expect(field.disabled).toBe(false);
    field.value = 'And a switch'; field.dispatchEvent(new Event('input')); await settle(fixture);
    expect(root.querySelector<HTMLButtonElement>('ex-composer .send')?.disabled).toBe(true);
    // The task lets go of it a moment before the transcript has it.
    fixture.componentRef.setInput('firstMessage', null); fixture.componentRef.setInput('workspaceUnavailable', false); await settle(fixture);
    expect(root.querySelector('ex-message')).toBe(bubble);
    publish({ items: [item('p', 'user', 'Add dark mode')], state: { ...state, providerLocked: true, phase: 'running' } }); await settle(fixture);
    expect(root.querySelectorAll('ex-message')).toHaveLength(1);
    expect(root.querySelector('ex-message')).toBe(bubble); expect(root.querySelector('ex-turn')).toBe(turn);
    expect(turn?.querySelector('.work-label')?.textContent).toContain('Working');
  });

  it('says once why an agent refused it, and sends it again', async () => {
    const reason = 'Claude Code is not signed in.', failed = { ...state, error: reason, undelivered: [{ id: 'd', text: 'Add dark mode', state: 'failed' as const, reason }] };
    const { fixture, root, bridge, publish } = setup([], failed);
    fixture.componentRef.setInput('firstMessage', waiting); fixture.componentRef.setInput('destination', 'the lead'); await settle(fixture);
    const said = () => [...root.querySelectorAll('ex-turn .error, .undelivered, .feedback.error')].map(element => element.textContent?.trim().replace(/\s+/gu, ' '));
    expect(said()).toEqual([`${reason} Send again`]);
    // After a reload only the conversation knows of it.
    fixture.componentRef.setInput('selection', { scopeId: 'scope', taskId: 1, sessionId: 3 }); fixture.componentRef.setInput('firstMessage', null); await settle(fixture);
    expect(root.querySelector('ex-message')?.textContent).toContain('Add dark mode'); expect(said()).toEqual([`${reason} Send again`]);
    root.querySelector<HTMLButtonElement>('ex-turn .error button')!.click(); await settle(fixture);
    expect(bridge.sessionChatCommand).toHaveBeenCalledWith('scope', expect.objectContaining({ action: { type: 'send-again', id: 'd' } }));
    publish({ items: [item('p', 'user', 'Add dark mode')], state: { ...state, phase: 'running' } }); await settle(fixture);
    expect(said()).toEqual([]);
  });

  it('never closes the field for what passes by itself', async () => {
    const { fixture, root, publish } = setup(), field = () => root.querySelector('textarea')!, send = () => root.querySelector<HTMLButtonElement>('ex-composer .send')!;
    document.body.append(root);
    const inputs = (values: Record<string, unknown>) => { for (const [name, value] of Object.entries(values)) fixture.componentRef.setInput(name, value); };
    inputs({ firstMessage: waiting, workspaceUnavailable: true, destination: 'the lead' }); await settle(fixture);
    field().focus(); field().value = 'round every n'; field().dispatchEvent(new Event('input'));
    const closed: unknown[] = [], watch = new MutationObserver(rows => closed.push(...rows)); watch.observe(field(), { attributes: true, attributeFilter: ['disabled'] });
    // What the engine says of a start arrives one by one, in any order.
    for (const step of [() => inputs({ settling: true }), () => inputs({ firstMessage: null }), () => publish({ items: [item('p', 'user', 'Add dark mode')], state: { ...state, phase: 'running' } }),
      () => inputs({ workspaceUnavailable: false }), () => inputs({ settling: false })]) {
      step(); await settle(fixture);
      expect(document.activeElement).toBe(field());
    }
    watch.disconnect(); expect(closed).toEqual([]);
    expect(field().value).toBe('round every n'); expect(send().disabled).toBe(false);
    // Until somebody knows whose it is, nothing goes out.
    inputs({ settling: true }); await settle(fixture);
    expect([field().disabled, send().disabled]).toEqual([false, true]);
    inputs({ settling: false, reserved: 'Yours. Hand it back to continue here' }); await settle(fixture);
    expect(field().disabled).toBe(true);
    root.remove();
  });

  it('shows a message that the engine held back once, with one action that sends it', async () => {
    const held = { ...state, queueHeld: 'waiting' as const, queue: [{ id: 'q', text: 'Add dark mode' }, { id: 'next', text: 'And a switch' }] };
    const { fixture, root, bridge, publish } = setup([], held);
    fixture.componentRef.setInput('firstMessage', { ...waiting, held: false }); fixture.componentRef.setInput('destination', 'the lead'); await settle(fixture);
    const said = (text: string) => [...root.querySelectorAll('ex-message, ex-composer-queue .item, .undelivered-item')].filter(element => element.textContent?.includes(text)).length;
    const actions = () => [...root.querySelectorAll('button')].map(button => button.textContent?.trim()).filter(text => /send|resume|again/iu.test(text ?? ''));
    expect(said('Add dark mode')).toBe(1); expect(said('And a switch')).toBeGreaterThan(0);
    expect(root.querySelector('ex-turn .error')?.textContent).toContain('stopped before it answered');
    expect(actions()).toEqual(['Send again']);
    // The app was opened again, so only the conversation knows of it.
    fixture.componentRef.setInput('selection', { scopeId: 'scope', taskId: 1, sessionId: 3 }); fixture.componentRef.setInput('firstMessage', null); await settle(fixture);
    expect(said('Add dark mode')).toBe(1); expect(actions()).toEqual(['Send again']);
    root.querySelector<HTMLButtonElement>('ex-turn .error button')!.click(); await settle(fixture);
    expect(bridge.sessionChatCommand).toHaveBeenCalledExactlyOnceWith('scope', expect.objectContaining({ action: { type: 'resume-queue' } }));
    publish({ items: [item('p', 'user', 'Add dark mode')], state: { ...state, phase: 'running' } }); await settle(fixture);
    expect(said('Add dark mode')).toBe(1); expect(actions()).toEqual([]);
  });

  it('names the agents that come back to a lead after their tasks', async () => {
    const back = { ...item('back', 'user', 'Begin. finished.'), sender: { session: { sessionId: 9, title: 'Begin.' }, purpose: 'message' as const, startsTurn: true as const,
      updates: [{ session: { sessionId: 9, title: 'Begin.' }, outcome: 'completed' as const, reply: 'Done.' }] } };
    const { fixture, root } = setup([item('p', 'user', 'Add dark mode'), item('a', 'assistant', 'On its way.'), back, item('b', 'assistant', 'It is in.')]);
    await settle(fixture);
    const line = () => root.querySelector('ex-agent-returns button')?.getAttribute('aria-label');
    expect(line()).toBe('Begin.: returned');
    fixture.componentRef.setInput('destination', 'the lead');
    fixture.componentRef.setInput('leadRows', [{ worker: { task: 4, session: 9, name: 'Dark colors' }, harness: 'codex', repo: 'app', ends: { reports: [], latest: undefined } }]);
    await settle(fixture);
    expect(line()).toBe('Dark colors, app, Codex: returned');
    expect(root.querySelectorAll('ex-message')).toHaveLength(1);
  });

  it('gives back a message that its conversation lost', async () => {
    vi.useFakeTimers();
    const { fixture, root } = setup(), act = vi.fn();
    fixture.componentInstance.firstMessageAction.subscribe(act);
    fixture.componentRef.setInput('firstMessage', { ...waiting, held: true }); await settle(fixture);
    await vi.advanceTimersByTimeAsync(9000); await settle(fixture);
    expect(root.querySelector('ex-turn .error')).toBeNull();
    fixture.componentRef.setInput('firstMessage', { ...waiting, held: false }); await settle(fixture);
    await vi.advanceTimersByTimeAsync(6000); await settle(fixture);
    expect(root.querySelector('ex-turn .error')?.textContent).toContain('stopped before it answered');
    root.querySelector<HTMLButtonElement>('ex-turn .error button')!.click();
    expect(act).toHaveBeenCalledOnce();
    fixture.componentRef.setInput('firstMessage', null); await settle(fixture);
    expect(root.querySelector('ex-message')).toBeNull();
  });

  it('says what stopped it with one action, and lets go of it when that was taken', async () => {
    const { fixture, root } = setup(), act = vi.fn();
    fixture.componentInstance.firstMessageAction.subscribe(act);
    fixture.componentRef.setInput('firstMessage', { ...waiting, error: 'Claude Code is signed out.', action: 'Edit and send' }); await settle(fixture);
    const actions = [...root.querySelectorAll<HTMLButtonElement>('ex-turn .error button')];
    expect(actions.map(button => button.textContent?.trim())).toEqual(['Edit and send']);
    actions[0]!.click(); expect(act).toHaveBeenCalledOnce();
    fixture.componentRef.setInput('firstMessage', null); await settle(fixture);
    expect(root.querySelector('ex-message')).toBeNull(); expect(root.querySelector('ex-session-welcome')).not.toBeNull();
  });
});

@Component({
  imports: [SessionChatComponent],
  template: `<ex-session-chat [selection]="selection()">@if (asked()) { <p aboveComposer><button>Answer</button></p> }</ex-session-chat>`,
})
class OwnerComponent {
  readonly selection = signal({ scopeId: 'scope', taskId: 1, sessionId: 2 });
  readonly asked = signal(true);
}
describe('what its owner puts over the composer', () => {
  it('stands first there, and moves on with the conversation', async () => {
    const { bridge } = setup();
    bridge.sessionChatRead.mockImplementation(async (_scope, { sessionId }) => ({ ok: true, value: chatPage({ sessionId, cursor: 'c' + sessionId, state }) }));
    const fixture = TestBed.createComponent(OwnerComponent), root: HTMLElement = fixture.nativeElement; await settle(fixture);
    const area = () => root.querySelector('.session-composer'), button = root.querySelector('p button')!;
    document.body.append(root);
    expect(area()?.firstElementChild?.localName).toBe('p');
    fixture.componentInstance.selection.set({ scopeId: 'scope', taskId: 1, sessionId: 3 }); await settle(fixture);
    await vi.waitFor(async () => { await settle(fixture); expect(area()?.firstElementChild?.contains(button)).toBe(true); });
    fixture.componentInstance.asked.set(false); await settle(fixture);
    expect(area()?.querySelector('p[aboveComposer]')).toBeNull(); root.remove();
  });
});

describe('delegated result inspection', () => {
  it('shows a provider failure once at the live tail and retains an accessible announcement', async () => {
    const error = 'This account cannot use the selected model.';
    const {fixture, root} = setup([item('p', 'user', 'Check the queue'), item('e', 'error', error)], { ...state, error, phase: 'error' });
    await settle(fixture);
    expect(root.querySelector('ex-turn .error')?.textContent).toContain(error);
    expect(root.querySelector('.feedback.error')).toBeNull();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain(error);
  });
  it('pins the finished child reply when the parent activity snapshot still reports a pending launch', async () => {
    const child = { sessionId: 7, taskId: 1, title: 'Review retries' };
    const start = '2026-10-28T12:00:00Z', end = '2026-10-28T12:01:00Z';
    const parentState = { ...state, work: { running: [], recent: [], totalRunning: 0, sessions: [{
      session: child, status: 'pending' as const, detail: '', startedAt: null, endedAt: null,
    }] } };
    const { fixture, root, bridge } = setup([
      item('prompt', 'user', 'Check the queue'),
      { ...item('launch', 'tool_use', ''), toolId: 'launch', agent: { id: 'launch', at: start, endedAt: start,
        operation: { type: 'launch', title: child.title }, result: { status: 'running', session: child } } },
      { ...item('wait', 'tool_use', ''), toolId: 'wait', agent: { id: 'wait', at: start, endedAt: end,
        operation: { type: 'wait', sessions: [7] }, result: { status: 'completed', session: child, event: 'completed' } } },
      item('final', 'assistant', 'Received the result'),
    ], parentState);
    await settle(fixture);
    bridge.sessionChatRead.mockResolvedValue({ ok: true, value: chatPage({ sessionId: 7, cursor: 'child', items: [item('child-final', 'assistant', 'Verified the queue')] }) });
    root.querySelector<HTMLButtonElement>('.agent-outcomes button')!.click();
    await settle(fixture);
    expect(document.querySelector('.agent-dialog .pinned-result')?.textContent).toContain('Verified the queue');
    expect(document.querySelector('.agent-dialog .facts')?.textContent).toContain('Finished');
  });
});

describe('one-shot elicitation confirmations', () => {
  const question: NonNullable<SessionChatState['question']> = {
    id: 'app-access', message: 'Allow Computer Use to use "Google Chrome"?',
    url: null, questions: [],
    decision: { kind: 'confirm', title: 'Allow Computer Use?', source: 'Computer Use', description: '' },
  };

  it.each(['allow', 'decline'])('submits a scoped %s once and keeps both decisions disabled until state catches up', async (decision) => {
    const chatState: SessionChatState = { ...state, provider: 'claude', phase: 'waiting', question };
    const items = decision === 'allow' ? [] : [item('prompt', 'user', 'Check Chrome')];
    const { fixture, root, bridge, complete } = setup(items, chatState);
    await settle(fixture);
    const card = root.querySelector<HTMLElement>('ex-approval-card')!;
    const [allow, decline] = Array.from(card.querySelectorAll('button'));
    if (!allow || !decline) throw new Error('Missing confirmation controls');
    expect(card.textContent).toContain(question.message);
    expect(card.getAttribute('aria-label')).toBe(question.message);
    expect(allow.textContent?.trim()).toBe('Allow');
    expect(decline.textContent).toContain('Decline');
    expect(document.activeElement).not.toBe(allow);
    card.focus();
    expect(document.activeElement).toBe(card);
    for (const altKey of [true, false])
      card.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', altKey, bubbles: true, cancelable: true }));
    expect(bridge.sessionChatCommand).not.toHaveBeenCalled();
    (decision === 'allow' ? allow : decline).click();
    await settle(fixture);
    expect(card.querySelector('footer')?.getAttribute('aria-busy')).toBe('true');
    expect(card.textContent).toContain('Sending your answer');
    expect(allow.disabled && decline.disabled).toBe(true);
    decline.click();
    expect(bridge.sessionChatCommand).toHaveBeenCalledExactlyOnceWith('scope', {
      taskId: 1, sessionId: 2, action: {
        type: 'answer', id: question.id, answers: {}, ...(decision === 'decline' ? { decline: true } : {}),
      },
    });
    complete();
    await settle(fixture);
    expect(allow.disabled && decline.disabled).toBe(true);
    expect(card.textContent).toContain('Answer sent');
    fixture.componentInstance.store.state.set({ ...chatState, phase: 'idle', question: null });
    await settle(fixture);
    expect(root.querySelector('ex-approval-card')).toBeNull();
    expect(document.activeElement).toBe(root.querySelector(items.length ? 'ex-chat-scroll .viewport' : 'ex-composer textarea'));
  });

  it('leaves legacy message-only requests decline-only even when the wording requests permission', async () => {
    const { fixture, root, bridge } = setup([], { ...state, phase: 'waiting', question: { ...question, decision: undefined } });
    await settle(fixture);
    expect(root.querySelector('ex-approval-card')).toBeNull();
    expect(root.querySelector('.question')?.textContent).toContain('can only be declined');
    expect(bridge.sessionChatCommand).not.toHaveBeenCalled();
  });

  it('disables both choices when the scoped connection drops', async () => {
    const { fixture, root, bridge, disconnect } = setup([], { ...state, provider: 'claude', phase: 'waiting', question });
    await settle(fixture);
    disconnect();
    await settle(fixture);
    const card = root.querySelector('ex-approval-card')!;
    const buttons = Array.from(card.querySelectorAll('button'));
    expect(buttons).toHaveLength(2);
    expect(card.textContent).toContain('Reconnect to respond');
    expect(buttons.every(button => button.disabled)).toBe(true);
    buttons.forEach(button => button.click());
    expect(bridge.sessionChatCommand).not.toHaveBeenCalled();
  });
});

describe('workspace recovery in a saved conversation', () => {
  it('keeps history and the draft while blocking commands until the workspace returns', async () => {
    const { fixture, root, bridge } = setup([item('reply', 'assistant', 'Saved conversation')]);
    await settle(fixture);
    fixture.componentInstance.store.setDraft('Keep this draft');
    fixture.componentRef.setInput('workspaceUnavailable', true); await settle(fixture);
    expect(root.textContent).toContain('Saved conversation');
    expect(root.querySelector<HTMLTextAreaElement>('ex-composer textarea')?.disabled).toBe(true);
    expect(fixture.componentInstance.store.readOnly()).toBe(true);
    expect(fixture.componentInstance.store.draft()).toBe('Keep this draft');
    expect(bridge.sessionChatCommand).not.toHaveBeenCalled();
    fixture.componentRef.setInput('workspaceUnavailable', false); await settle(fixture);
    expect(fixture.componentInstance.store.readOnly()).toBe(false);
    expect(root.querySelector<HTMLTextAreaElement>('ex-composer textarea')?.disabled).toBe(false);
    expect(fixture.componentInstance.store.draft()).toBe('Keep this draft');
  });
});

describe("connected chat preset editing", () => {
  const editable = () => {
    const presets: NonNullable<SessionChatState["presets"]> = [0, 1].map(index => ({
      id: `preset-${index}`, name: `Preset ${index + 1}`, provider: "codex", providerLabel: "Codex",
      model: "test", modelLabel: "Test model", reasoning: null, fast: false,
    }));
    const chatState: SessionChatState = {
      ...state, providerLocked: false, presets,
      presetDefault: { provider: "codex", id: "preset-0", defaultIds: ["preset-0"], revision: "a".repeat(64) },
    };
    return setup([], chatState);
  };
  it("offers the default choice when editing, locking it on for the preset that already is the default", async () => {
    const { fixture, root } = editable();
    await settle(fixture);
    const choice = (label: string) => document.querySelector<HTMLButtonElement>(`.default-choice button[aria-label="${label}"]`)!;
    root.querySelector<HTMLButtonElement>("[data-flip='preset-0'] button.tile-action.edit")!.click();
    await settle(fixture);
    expect(choice("Use this preset").getAttribute("aria-checked")).toBe("true");
    expect(choice("Keep current").disabled).toBe(true);
    document.querySelector(".preset-creator")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await settle(fixture);
    root.querySelector<HTMLButtonElement>("[data-flip='preset-1'] button.tile-action.edit")!.click();
    await settle(fixture);
    expect(choice("Keep current").getAttribute("aria-checked")).toBe("true");
    expect(choice("Keep current").disabled).toBe(false);
  });
  it("saves an edit, then makes the preset the default against the new revision", async () => {
    const { fixture, root, bridge, complete, publish } = editable();
    await settle(fixture);
    root.querySelector<HTMLButtonElement>("[data-flip='preset-1'] button.tile-action.edit")!.click();
    await settle(fixture);
    document.querySelector<HTMLButtonElement>('.default-choice button[aria-label="Use this preset"]')!.click();
    await settle(fixture);
    document.querySelector(".preset-creator")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await settle(fixture);
    expect(bridge.sessionChatCommand).toHaveBeenLastCalledWith("scope", expect.objectContaining({ action: expect.objectContaining({ type: "preset-update", id: "preset-1" }) }));
    const next = { provider: "codex", id: "preset-0", defaultIds: ["preset-0"], revision: "c".repeat(64) };
    publish({ taskId: 1, sessionId: 2, cursor: "new", reset: true, before: null, items: [], events: [], state: { ...state, providerLocked: false, presets: fixture.componentInstance.store.state()!.presets, presetDefault: next } });
    complete(); await settle(fixture);
    expect(bridge.sessionChatCommand).toHaveBeenLastCalledWith("scope", expect.objectContaining({ action: { type: "preset-default", id: "preset-1", expectedProvider: "codex", expectedRevision: next.revision } }));
    complete(); await settle(fixture);
  });
  it("opens individual preset edits separately from grid editing and keeps the composer draft", async () => {
    const presets: NonNullable<SessionChatState["presets"]> = Array.from({ length: 8 }, (_, index) => ({
      id: `preset-${index}`, name: `Preset ${index + 1}`, provider: "codex", providerLabel: "Codex",
      model: "test", modelLabel: "Test model", reasoning: null, fast: false,
    }));
    const chatState: SessionChatState = {
      ...state, providerLocked: false, presets,
      presetDefault: { provider: "codex", id: "preset-0", defaultIds: ["preset-0"], revision: "a".repeat(64) },
    };
    const { fixture, root, bridge, publish } = setup([], chatState);
    await settle(fixture);
    fixture.componentInstance.store.setDraft("Keep the draft");
    fixture.detectChanges();
    const headingActions = () => Array.from(root.querySelectorAll(".preset-heading button[data-preset-edit], .preset-heading button[data-preset-new]"))
      .map(button => button.textContent?.trim());
    expect(headingActions()).toEqual(["Edit", "New preset"]);
    expect(root.querySelector(".grip")).toBeNull();

    root.querySelector<HTMLButtonElement>("[data-flip='preset-0'] button.tile-action.edit")!.click();
    await settle(fixture);
    const name = document.querySelector<HTMLInputElement>(".preset-creator .identity input");
    expect(name?.value).toBe("Preset 1");
    expect(headingActions()).toEqual(["Edit", "New preset"]);
    expect(root.querySelector(".grip")).toBeNull();
    name!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await settle(fixture);
    expect(document.querySelector(".preset-creator")).toBeNull();
    expect(headingActions()).toEqual(["Edit", "New preset"]);
    expect(root.querySelector("ex-composer")?.hasAttribute("inert")).toBe(false);

    root.querySelector<HTMLButtonElement>("[data-preset-edit]")!.click();
    await settle(fixture);
    expect(headingActions()).toEqual(["New preset", "Done"]);
    expect(root.querySelector("[data-preset-edit]")?.getAttribute("data-variant")).toBe("primary");
    expect(root.querySelectorAll(".full .grip")).toHaveLength(6);
    expect(root.querySelectorAll(".slim-grid .grip")).toHaveLength(2);
    expect(root.querySelectorAll(".preset-tile button[draggable='true']")).toHaveLength(8);
    expect(root.querySelector("[data-flip='preset-0'] .default")?.textContent).toBe("Default");
    expect(root.querySelector("ex-composer")?.hasAttribute("inert")).toBe(true);
    expect(document.activeElement).toBe(root.querySelector("[data-preset-edit]"));

    const slimCard = root.querySelector<HTMLButtonElement>(".slim-grid ex-preset-card button")!;
    slimCard.focus();
    slimCard.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await settle(fixture);
    expect(headingActions()).toEqual(["Edit", "New preset"]);
    expect(root.querySelector(".grip")).toBeNull();
    expect(root.querySelector("ex-composer")?.hasAttribute("inert")).toBe(false);
    expect(root.querySelector<HTMLTextAreaElement>("ex-composer textarea")?.value).toBe("Keep the draft");
    expect(document.activeElement).toBe(root.querySelector("[data-preset-edit]"));

    root.querySelector<HTMLButtonElement>("[data-preset-edit]")!.click();
    publish({
      taskId: 1, sessionId: 2, cursor: "empty", reset: true, before: null, items: [], events: [],
      state: { ...chatState, presets: [], presetDefault: { provider: "codex", id: null, defaultIds: [], revision: "b".repeat(64) } },
    });
    await fixture.componentInstance.store.refresh();
    await settle(fixture);
    expect(headingActions()).toEqual(["New preset", "Done"]);
    expect(root.querySelector(".start")?.textContent).not.toContain("Choose your agent below");

    root.querySelector<HTMLButtonElement>("[data-preset-edit]")!.click();
    await settle(fixture);
    expect(headingActions()).toEqual(["New preset"]);
    expect(document.activeElement).toBe(root.querySelector("[data-preset-new]"));
    expect(root.querySelector<HTMLTextAreaElement>("ex-composer textarea")?.value).toBe("Keep the draft");
    expect(bridge.sessionChatCommand).not.toHaveBeenCalled();
  });
});

describe("connected chat reply rendering", () => {
  it('loads the leading prompt attachment outside the raw transcript page', async () => {
    const { fixture, bridge } = setup([], state, Promise.resolve({ ok: true, value: chatPage({
      cursor: 'opening', before: 'a1',
      leadingPrompt: { ...item('u1', 'user', 'Inspect this screenshot'), media: [
        { id: 'capture', path: '/capture.png', caption: 'Screenshot', inline: true },
      ] },
      items: [item('a1', 'assistant', 'I inspected it.')],
    }) }));
    await settle(fixture);
    expect(fixture.componentInstance.store.exchanges()[0]?.attachments?.[0]?.id).toBe('capture');
    expect(bridge.sessionChatMedia).toHaveBeenCalledWith('scope', expect.objectContaining({ itemId: 'u1', mediaId: 'capture' }));
  });

  it('retains loaded media when history paging compacts the reply out of its raw window', async () => {
    const clip = { ...item('video', 'tool_result', ''), media: [
      { kind: 'video' as const, id: 'clip', path: '/clip.webm', caption: 'Recording', inline: true },
    ] };
    const prompt = item('u1', 'user', 'Record this flow');
    // More than a window keeps when somebody reads on.
    const items = Array.from({ length: 2100 }, (_, i) => item(`work-${i}`, 'system', 'Work'));
    items.splice(-2, 2, clip, item('answer', 'assistant', 'Completed'));
    const opening = chatPage({ cursor: 'opening', before: 'work-0' });
    const { fixture, root, bridge } = setup([], state,
      Promise.resolve({ ok: true, value: { ...opening, leadingPrompt: prompt, items } }));
    bridge.sessionChatRead.mockResolvedValueOnce({ ok: true, value: { ...opening, items: [prompt], before: prompt.id } });
    bridge.sessionChatRead.mockResolvedValue({ ok: true, value: { ...opening, items: [item('u0', 'user', 'Earlier'), item('a0', 'assistant', 'Done')], before: null } });
    bridge.sessionChatMedia.mockImplementation(async (_scope, input) => ({
      ok: true, value: { ...input, source: 'data:video/webm;base64,AAAA' },
    }));
    await settle(fixture);
    const video = root.querySelector('video');
    expect(video).not.toBeNull();
    await fixture.componentInstance.store.older();
    await settle(fixture);
    expect(fixture.componentInstance.store.items().some(row => row.id === clip.id)).toBe(false);
    expect(root.querySelector('video')).toBe(video);
    expect(bridge.sessionChatMedia).toHaveBeenCalledTimes(1);
  });

  it('retains composer configuration and completed turn inputs through unrelated runtime activity', async () => {
    const { fixture, root, publish } = setup([
      item('u1', 'user', 'Earlier'), item('a1', 'assistant', 'Finished'),
      item('u2', 'user', 'Latest'), item('a2', 'assistant', 'Working'),
    ], { ...state, phase: 'running' });
    await settle(fixture);
    const owner = fixture.componentInstance;
    const before = { models: owner.models(), harnesses: owner.harnesses(), agent: owner.agent(), permissions: owner.permissions(), exchange: owner.store.exchanges()[0], turn: root.querySelector('ex-turn') };
    publish({ taskId: 1, sessionId: 2, cursor: 'updated', reset: false, before: null, items: [], events: [],
      state: { ...state, phase: 'running', settledDeliveryId: 'another' } });
    await owner.store.refresh(); await settle(fixture);
    expect(owner.models()).toBe(before.models);
    expect(owner.harnesses()).toBe(before.harnesses);
    expect(owner.agent()).toBe(before.agent);
    expect(owner.permissions()).toBe(before.permissions);
    expect(owner.store.exchanges()[0]).toBe(before.exchange);
    expect(root.querySelector('ex-turn')).toBe(before.turn);
  });
  it('shows a delayed, decorative skeleton on a cold open and replaces it with a retry on failure', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let resolve!: (result: BackendResult<SessionChatPage>) => void;
    const { fixture, root, bridge, publish } = setup([], state, new Promise(yes => { resolve = yes; }));
    await settle(fixture);
    const status = root.querySelector('ex-chat-loading [role="status"]')!;
    vi.advanceTimersByTime(149);
    fixture.detectChanges();
    expect(status.textContent).toBe('');
    expect(root.querySelector('ex-chat-loading .skeleton')).toBeNull();
    vi.advanceTimersByTime(1);
    fixture.detectChanges();
    expect(status.textContent).toBe('Loading conversation…');
    const skeleton = root.querySelector('ex-chat-loading .skeleton');
    expect(skeleton?.getAttribute('aria-hidden')).toBe('true');
    expect(skeleton?.querySelector('button, input, textarea, [tabindex]')).toBeNull();
    expect(root.querySelector('ex-composer')).toBeNull();
    resolve({ ok: false, error: { code: 'transport', message: 'Connection interrupted' } });
    await settle(fixture);
    expect(status.textContent).toBe('');
    expect(root.querySelector('ex-chat-loading .skeleton')).toBeNull();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('Connection interrupted');
    expect(root.querySelector('ex-composer')).toBeNull();
    publish({ taskId: 1, sessionId: 2, cursor: 'loaded', reset: true, before: null, events: [],
      state: { ...state, providerLocked: true }, items: [item('reply', 'assistant', 'Loaded reply')] });
    (root.querySelector('.opening button') as HTMLButtonElement).click();
    await settle(fixture);
    expect(bridge.sessionChatRead).toHaveBeenCalledTimes(2);
    expect(root.querySelector('.opening')).toBeNull();
    expect(root.querySelector('ex-composer')).not.toBeNull();
    expect(root.querySelector('ex-turn')?.textContent).toContain('Loaded reply');
  });

  it('restarts the loading delay for a different session and shows its fast reply immediately', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { fixture, root, bridge } = setup([], state, new Promise(() => undefined));
    await settle(fixture);
    vi.advanceTimersByTime(100);
    let resolve!: (result: BackendResult<SessionChatPage>) => void;
    bridge.sessionChatRead.mockImplementationOnce(() => new Promise(yes => { resolve = yes; }));
    fixture.componentRef.setInput('selection', { scopeId: 'scope', taskId: 1, sessionId: 3 });
    await settle(fixture);
    vi.advanceTimersByTime(100);
    fixture.detectChanges();
    expect(root.querySelector('ex-chat-loading .skeleton')).toBeNull();
    resolve({ ok: true, value: chatPage({ sessionId: 3, items: [item('reply', 'assistant', 'Latest reply')] }) });
    await settle(fixture);
    expect(root.querySelector('ex-turn')?.textContent).toContain('Latest reply');
    expect(root.querySelector('ex-composer')).not.toBeNull();
    vi.advanceTimersByTime(50);
    fixture.detectChanges();
    expect(root.querySelector('ex-chat-loading .skeleton')).toBeNull();
  });

  it('renders a cached session immediately with fresh scroll ownership while its refresh waits', async () => {
    const { fixture, root, bridge } = setup([item('reply', 'assistant', 'Cached reply')]);
    await settle(fixture);
    const previous = fixture.componentInstance.chat()!.scroll();
    fixture.componentInstance.store.setDraft('Retain my writing');
    bridge.sessionChatRead.mockImplementationOnce(() => new Promise(() => undefined));
    fixture.componentRef.setInput('selection', { scopeId: 'scope', taskId: 1, sessionId: 3 });
    await settle(fixture);
    expect(root.querySelector('ex-composer')).toBeNull();
    let resolve!: (result: BackendResult<SessionChatPage>) => void;
    bridge.sessionChatRead.mockImplementationOnce(() => new Promise(yes => { resolve = yes; }));
    fixture.componentRef.setInput('selection', { scopeId: 'scope', taskId: 1, sessionId: 2 });
    await settle(fixture);
    expect(fixture.componentInstance.store.loading()).toBe(false);
    expect(root.querySelector('.opening')).toBeNull();
    expect(root.querySelector('ex-chat-loading .skeleton')).toBeNull();
    expect(root.querySelector('ex-turn')?.textContent).toContain('Cached reply');
    expect(bridge.sessionChatStream.mock.calls.at(-1)?.[1].after).toBeUndefined();
    expect(fixture.componentInstance.chat()!.scroll()).not.toBe(previous);
    expect(fixture.componentInstance.composer()!.draft()).toBe('Retain my writing');

    resolve({ ok: true, value: chatPage({ items: [item('reply', 'assistant', 'Latest saved reply')] }) });
    await settle(fixture);
    expect(root.querySelector('ex-turn')?.textContent).toContain('Latest saved reply');
  });

  it('restores a running transcript immediately and replaces its cached tool with confirmed activity', async () => {
    const running = { ...state, phase: 'running' as const, canInterrupt: true };
    const prompt = item('prompt', 'user', 'Run verification');
    const tool = (id: string, command: string) => ({
      ...item(id, 'tool_use', ''), toolId: id, toolKind: 'bash', toolName: 'Bash',
      input: JSON.stringify({ command }),
    });
    const { fixture, root, bridge } = setup([prompt, tool('old-call', 'pnpm lint')], running);
    await settle(fixture);
    expect(root.querySelector('ex-tool-step')?.textContent).toContain('pnpm lint');
    fixture.componentInstance.store.setDraft('Retain my writing');
    bridge.sessionChatRead.mockImplementationOnce(() => new Promise(() => undefined));
    fixture.componentRef.setInput('selection', { scopeId: 'scope', taskId: 1, sessionId: 3 });
    await settle(fixture);

    let resolve!: (result: BackendResult<SessionChatPage>) => void;
    bridge.sessionChatRead.mockImplementationOnce(() => new Promise(yes => { resolve = yes; }));
    fixture.componentRef.setInput('selection', { scopeId: 'scope', taskId: 1, sessionId: 2 });
    await settle(fixture);
    expect(root.querySelector('[data-user-message="prompt"]')?.textContent).toContain('Run verification');
    expect(fixture.componentInstance.store.confirmingLiveState()).toBe(true);
    expect(bridge.sessionChatStream.mock.calls.at(-1)?.[1].after).toBeUndefined();

    resolve({ ok: true, value: chatPage({ cursor: 'fresh', state: running, items: [prompt, tool('new-call', 'pnpm build')] }) });
    await settle(fixture);
    expect(fixture.componentInstance.store.confirmingLiveState()).toBe(false);
    expect(root.querySelector('ex-chat')?.textContent).not.toContain('pnpm lint');
    expect(root.querySelector('ex-tool-step')?.textContent).toContain('pnpm build');
    expect(root.querySelector('[data-work-step].step-enter')).toBeNull();
    expect(fixture.componentInstance.composer()!.draft()).toBe('Retain my writing');
  });

  it('releases seen-view foreground listeners on teardown', async () => {
    const windowAdded = vi.spyOn(window, 'addEventListener');
    const documentAdded = vi.spyOn(document, 'addEventListener');
    const windowRemoved = vi.spyOn(window, 'removeEventListener');
    const documentRemoved = vi.spyOn(document, 'removeEventListener');
    const { fixture } = setup(); await settle(fixture);
    const foreground = windowAdded.mock.calls.find(([type, listener]) => type === 'focus' &&
      documentAdded.mock.calls.some(([event, handler]) => event === 'visibilitychange' && handler === listener))?.[1];
    expect(foreground).toBeDefined(); fixture.destroy();
    expect(windowRemoved).toHaveBeenCalledWith('focus', foreground);
    expect(windowRemoved).toHaveBeenCalledWith('blur', foreground);
    expect(documentRemoved).toHaveBeenCalledWith('visibilitychange', foreground);
  });
  it('acknowledges a loaded reply only in the foreground, at the latest content, and outside inert layers', async () => {
    let focused = false;
    vi.spyOn(document, 'hasFocus').mockImplementation(() => focused);
    const at = '2026-11-14T12:00:00.000Z';
    const { fixture, root, bridge, complete } = setup([item('answer', 'assistant', 'Finished working.')], { ...state, unseenCompletionAt: at });
    await settle(fixture);
    expect(bridge.sessionChatCommand).not.toHaveBeenCalled();
    root.setAttribute('inert', '');
    focused = true; window.dispatchEvent(new Event('focus')); await settle(fixture);
    expect(bridge.sessionChatCommand).not.toHaveBeenCalled();
    const scroll = fixture.componentInstance.chat()!.scroll()!;
    scroll.atEnd.set(false); root.removeAttribute('inert'); await settle(fixture);
    expect(bridge.sessionChatCommand).not.toHaveBeenCalled();
    scroll.atEnd.set(true); await settle(fixture);
    expect(bridge.sessionChatCommand).toHaveBeenCalledExactlyOnceWith('scope', { taskId: 1, sessionId: 2, action: { type: 'mark-seen', completionAt: at } });
    complete(); await settle(fixture);
    expect(fixture.componentInstance.store.state()?.unseenCompletionAt).toBeNull();
  });
  it('acknowledges the mounted reply when Electron restores visibility after focus', async () => {
    let focused = false;
    vi.spyOn(document, 'hasFocus').mockImplementation(() => focused);
    const at = '2026-11-14T12:00:00.000Z';
    const { fixture, bridge, setWindowHidden, complete } = setup(
      [item('reply', 'assistant', 'Finished working.')], { ...state, unseenCompletionAt: at });
    await settle(fixture);
    setWindowHidden(true);
    await settle(fixture);
    focused = true;
    window.dispatchEvent(new Event('focus'));
    await settle(fixture);
    expect(bridge.sessionChatCommand).not.toHaveBeenCalled();
    // The existing mounted reply can be seen even if the resumed read is slow.
    bridge.sessionChatRead.mockReturnValueOnce(new Promise(() => undefined));
    setWindowHidden(false);
    await settle(fixture);
    expect(bridge.sessionChatCommand).toHaveBeenCalledExactlyOnceWith('scope', {
      taskId: 1, sessionId: 2, action: { type: 'mark-seen', completionAt: at },
    });
    complete(); await settle(fixture);
    expect(fixture.componentInstance.store.state()?.unseenCompletionAt).toBeNull();
  });
  it('copies reply and code text through the native bridge and reports native failures', async () => {
    const text = '  café 👩🏽‍💻\n\t代码\r\n';
    const { fixture, root, bridge } = setup([item('answer', 'assistant', text)]);
    await settle(fixture);
    fixture.componentInstance.turnAction({ id: fixture.componentInstance.store.exchanges()[0]!.id, action: 'copy' });
    await settle(fixture);
    expect(bridge.writeClipboardText).toHaveBeenLastCalledWith(text);
    expect(fixture.componentInstance.store.notice()).toBe('Copied');
    await fixture.componentInstance.copy(text, true); await settle(fixture);
    expect(fixture.componentInstance.copiedCode()).toBe(text);
    bridge.writeClipboardText.mockRejectedValueOnce(new Error('Clipboard busy'));
    await fixture.componentInstance.copy('failed'); await settle(fixture);
    expect(root.textContent).toContain('Could not copy.');
    await fixture.componentInstance.copy('retry'); await settle(fixture);
    expect(fixture.componentInstance.store.error()).toBe('');
  });

  it.each(['navigation', 'destruction', 'newer-copy'] as const)('rejects late clipboard feedback after %s', async change => {
    const { fixture, bridge } = setup(); await settle(fixture);
    let finish!: () => void;
    bridge.writeClipboardText.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const pending = fixture.componentInstance.copy('old', true);
    if (change === 'navigation') {
      fixture.componentRef.setInput('selection', { scopeId: 'scope', taskId: 1, sessionId: 3 });
      await settle(fixture);
    } else if (change === 'destruction') fixture.destroy();
    else await fixture.componentInstance.copy('latest', true);
    finish(); await pending;
    expect(fixture.componentInstance.copiedCode()).toBe(change === 'newer-copy' ? 'latest' : null);
  });
  it('opens the matching shortened output in the bounded reader without an input tab', async () => {
    const { root, fixture, bridge } = setup([
      item('u', 'user', 'Check the output'),
      { ...item('call', 'tool_use', ''), toolId: 'tool', toolKind: 'bash', input: '{"command":"pnpm test"}', truncated: true },
      { ...item('earlier-result', 'tool_result', 'An earlier receipt'), toolId: 'tool' },
      { ...item('result', 'tool_result', 'A shortened result'), toolId: 'tool', truncated: true },
      item('answer', 'assistant', 'Done.'),
    ]);
    await settle(fixture);
    root.querySelector<HTMLButtonElement>('.work')!.click();
    await settle(fixture);
    expect(root.querySelector('ex-tool-content')).toBeNull();
    root.querySelector<HTMLButtonElement>('ex-tool-step .head')!.click();
    await settle(fixture);
    const buttons = root.querySelectorAll<HTMLButtonElement>('.full-content button');
    expect([...buttons].map(button => button.textContent?.trim())).toEqual(['View full output']);
    buttons[0]!.click(); await settle(fixture);
    expect(bridge.sessionChatContent).toHaveBeenLastCalledWith('scope', expect.objectContaining({ itemId: 'result', part: 'text' }));
    expect(document.querySelector('[role="radiogroup"][aria-label="Tool content"]')).toBeNull();
  });
  it.each(["idle", "running"] as const)(
    "keeps shortened tool inputs and results inside work during %s replies",
    async (phase) => {
      const tools = Array.from({ length: 12 }, (_, index) => [
        { ...item(`tool-${index}`, "tool_use", ""), toolId: `call-${index}`, toolKind: "bash", input: '{"command":"pnpm test"}', truncated: true },
        { ...item(`result-${index}`, "tool_result", "Tests passed\n… [display shortened]"), toolId: `call-${index}`, truncated: true },
      ]).flat();
      const { fixture, root } = setup([
        item("prompt", "user", "Check the changes"),
        ...tools,
        { ...item("orphan", "tool_result", "Earlier tool output"), truncated: true },
        item("answer", "assistant", "The changes are verified."),
      ], { ...state, phase });
      await settle(fixture);
      expect(root.textContent).not.toContain("Read full tool");
      expect(root.querySelector("ex-turn .answer")?.textContent).toContain("The changes are verified.");
      const work = root.querySelector<HTMLButtonElement>("ex-turn .work")!;
      if (work.getAttribute("aria-expanded") !== "true") {
        work.click(); await settle(fixture);
      }
      const heads = root.querySelectorAll<HTMLButtonElement>("ex-work-timeline ex-tool-step .head");
      heads[heads.length - 2]!.click();
      heads[heads.length - 1]!.click();
      await settle(fixture);
      expect(root.querySelector("ex-work-timeline")?.textContent).toContain("Tests passed");
      expect(root.querySelector("ex-work-timeline")?.textContent).toContain("Earlier tool output");
    },
  );

  it("renders and copies oversized saved messages inline, including reloaded Markdown", async () => {
    const prompt = "Explain the changes. ".repeat(3300) + "End of saved prompt.";
    const answer = "Verification output ".repeat(920) + "\n\n| Check | Result |\n| --- | --- |\n| Final check | Verified inline |\n";
    const savedPrompt = { ...item("prompt", "user", prompt.slice(0, 64000)), truncated: true,
      textSource: { total: prompt.length, revision: await chatBodyRevision(prompt) } };
    const savedReply = { ...item("answer", "assistant", answer.slice(0, 16000)), truncated: true,
      textSource: { total: answer.length, revision: await chatBodyRevision(answer) } };
    const assignment = { ...item("assignment", "user", "Investigate the parallel receipts.\n".repeat(10) + "End of assignment."),
      sender: { session: { sessionId: 7 }, purpose: "assignment" as const } };
    const { fixture, root, bridge, publish } = setup([savedPrompt, savedReply, assignment]);
    let currentAnswer = answer;
    bridge.sessionChatContent.mockImplementation(async (_scope, input) => {
      const body = input.itemId === "prompt" ? prompt : currentAnswer;
      const end = Math.min(input.offset + 500, body.length);
      return { ok: true, value: {
        itemId: input.itemId, part: input.part, offset: input.offset, text: body.slice(input.offset, end),
        total: body.length, nextOffset: end < body.length ? end : null, revision: input.textSource?.revision,
      } };
    });
    await settle(fixture);
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(root.querySelector("[data-user-message] ex-element-prose")?.textContent?.includes("End of saved prompt.")).toBe(true);
    });
    const turn = root.querySelector("ex-turn");
    expect(turn?.querySelector(".answer table")?.textContent).toContain("Verified inline");
    expect(root.querySelector("ex-agent-assignment .brief")?.textContent).toContain("End of assignment.");
    expect(root.textContent).not.toMatch(/Read full message|display shortened|Show the whole brief/i);
    root.querySelector<HTMLButtonElement>('button[aria-label="Copy reply (C)"]')?.click();
    expect(bridge.writeClipboardText).toHaveBeenLastCalledWith(answer);
    currentAnswer = answer.replace("Verified inline", "Reconciled after reload");
    const updated = { ...savedReply, textSource: { total: currentAnswer.length, revision: await chatBodyRevision(currentAnswer) } };
    publish({ taskId: 1, sessionId: 2, state, cursor: "reset", reset: true, before: null, items: [savedPrompt, updated, assignment], events: [] });
    await fixture.componentInstance.store.refresh();
    await settle(fixture);
    expect(root.querySelector("ex-turn")).toBe(turn);
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(turn?.querySelector(".answer table")?.textContent).toContain("Reconciled after reload");
    });
    expect(turn?.textContent).not.toContain("Verified inline");
  });

  it.each(["claude", "codex", "opencode", "pi", "custom-agent"])(
    "uses the %s harness identity for the reply mark",
    async (provider) => {
      const labels: Readonly<Record<string, string>> = {
        claude: "Claude Code", codex: "Codex", opencode: "OpenCode", pi: "Pi",
      };
      const { fixture, root } = setup([
        item("prompt", "user", "Hello"),
        item("answer", "assistant", "Ready to help."),
      ], {
        ...state,
        provider,
        providers: Object.entries(labels).map(([id, label]) => ({ id, label })),
      });
      await settle(fixture);
      const mark = root.querySelector("ex-turn .mark");
      // Catalog labels name the agent; unlisted harnesses fall back to their ID.
      const name = labels[provider] ?? provider;
      expect(mark?.getAttribute("role")).toBe("img");
      expect(mark?.getAttribute("aria-label")).toBe(name);
      expect(mark?.getAttribute("title")?.startsWith(name)).toBe(true);
      expect(mark?.querySelector("ex-agent-mark")?.getAttribute("aria-hidden")).toBe("true");
      if (provider === "custom-agent") {
        expect(mark?.querySelector("svg")).toBeNull();
        expect(mark?.textContent?.trim()).toBe("CU");
      } else {
        expect(mark?.querySelector("svg path")).not.toBeNull();
        expect(mark?.textContent?.trim()).toBe("");
      }
    },
  );

  it('clears native input when typing and submitting before the next render', async () => {
    const { fixture, root, bridge, complete } = setup();
    await settle(fixture);
    const textarea = root.querySelector<HTMLTextAreaElement>('ex-composer textarea')!;
    textarea.value = 'Submit immediately';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));

    expect(textarea.value).toBe('');
    expect(fixture.componentInstance.store.draft()).toBe('');
    expect(bridge.sessionChatCommand).toHaveBeenCalledOnce();
    complete();
    await settle(fixture);
  });

  it('restores the native input when a rejected message comes back before the next render', async () => {
    const { fixture, root, complete } = setup();
    await settle(fixture);
    const textarea = root.querySelector<HTMLTextAreaElement>('ex-composer textarea')!;
    textarea.value = 'Keep this draft';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    await settle(fixture);

    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(textarea.value).toBe('');
    complete({ ok: false, error: { code: 'http', status: 400, message: 'The message was rejected.' } });
    await settle(fixture);
    expect(textarea.value).toBe('Keep this draft');
    expect(root.querySelector('.feedback.error')?.textContent).toContain('The message was rejected.');
  });

  it('recovers an interrupted stop without a delivery prompt or a draft decision', async () => {
    const { fixture, root, complete, bridge } = setup();
    await settle(fixture);
    const store = fixture.componentInstance.store;
    store.setDraft('Next request');
    const pending = store.perform({ type: 'stop' });
    complete({ ok: false, error: { code: 'outcome-unknown', message: 'Check delivery' } });
    await pending; await settle(fixture);
    expect(root.textContent).not.toMatch(/Keep draft|Check delivery|Refresh conversation|Draft retained/);
    expect(root.querySelector<HTMLTextAreaElement>('ex-composer textarea')?.value).toBe('Next request');
    expect(root.querySelector<HTMLButtonElement>('ex-composer button.send')?.disabled).toBe(false);
    expect(bridge.sessionChatCommand).toHaveBeenCalledTimes(1);
  });

  it('keeps an earlier ambiguous message outside the editable draft and shows passive copy', async () => {
    const { fixture, root, complete } = setup();
    await settle(fixture);
    const textarea = root.querySelector<HTMLTextAreaElement>('ex-composer textarea')!;
    textarea.value = 'Earlier writing';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    complete({ ok: false, error: { code: 'outcome-unknown', message: 'Lost reply' } });
    await settle(fixture);
    expect(textarea.value).toBe('');
    expect(root.querySelector('.retained-sends summary')?.textContent).toContain('Saved messages');
    expect(root.querySelector('.retained-text')?.textContent).toContain('Earlier writing');
    expect(root.textContent).not.toMatch(/Keep draft|Check delivery|Confirming message|may not have reached|Lost reply/);
    textarea.value = 'New writing';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    await settle(fixture);
    expect(root.querySelector<HTMLButtonElement>('ex-composer button.send')?.disabled).toBe(false);
  });

  it("keeps the live turn mounted when its durable prompt receipt arrives with completion", async () => {
    const { fixture, root, publish, complete } = setup();
    await settle(fixture);
    const sending = fixture.componentInstance.store.submit({ text: "Hi", intent: "send", context: [] });
    fixture.detectChanges();
    publish({
      taskId: 1, sessionId: 2, cursor: "streaming", reset: false, before: null, items: [],
      events: [{ type: "item", item: item("answer", "assistant", "Hello") }],
      state: { ...state, phase: "running" },
    });
    await fixture.componentInstance.store.refresh(); await settle(fixture);
    const turn = root.querySelector("ex-turn");
    const answer = root.querySelector("ex-turn .answer");
    expect(turn?.textContent).toContain("Working");
    publish({
      taskId: 1, sessionId: 2, cursor: "completed", reset: false, before: null, items: [],
      events: [{ type: "item", item: item("durable-prompt", "user", "Hi") }],
      state,
    });
    await fixture.componentInstance.store.refresh(); await settle(fixture);
    expect(root.querySelector("ex-turn")).toBe(turn);
    expect(root.querySelector("ex-turn .answer")).toBe(answer);
    expect(root.querySelector("ex-turn .work-region[inert]")?.textContent).toContain("Working");
    expect(fixture.componentInstance.store.exchanges().at(-1)?.id).toBe("durable-prompt");
    expect(root.querySelector("[data-user-message]")?.getAttribute("data-user-message")).toBe("durable-prompt");
    complete(); await sending;
    await fixture.componentInstance.store.refresh(); await settle(fixture);
    expect(root.querySelector("ex-turn")).toBe(turn);
  });
  it("opens hydrated sessions at the end and preserves reading position on refresh", async () => {
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(2000);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400);
    const { fixture, root } = setup([
      item("prompt", "user", "An existing conversation"),
      item("reply", "assistant", "The latest reply"),
    ]);
    await settle(fixture);
    const viewport = root.querySelector<HTMLDivElement>("ex-chat-scroll .viewport")!;
    expect(viewport.scrollTop).toBe(2000);

    viewport.scrollTop = 100;
    viewport.dispatchEvent(new Event("scroll"));
    await fixture.componentInstance.store.refresh();
    await settle(fixture);
    expect(viewport.scrollTop).toBe(100);
  });

  it("jumps to the end after a switched session's delayed history renders, including reopening", async () => {
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(3000);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400);
    const { fixture, root, bridge } = setup([item("first", "user", "First session")]);
    await settle(fixture);
    let viewport = root.querySelector<HTMLDivElement>("ex-chat-scroll .viewport")!;
    viewport.scrollTop = 100;
    viewport.dispatchEvent(new Event("scroll"));
    let resolveRead!: (reply: { ok: true; value: SessionChatPage }) => void;
    bridge.sessionChatRead.mockImplementationOnce(() => new Promise(resolve => { resolveRead = resolve; }));
    fixture.componentRef.setInput("selection", { scopeId: "scope", taskId: 1, sessionId: 3 });
    await settle(fixture);
    expect(fixture.componentInstance.store.loading()).toBe(true);
    resolveRead({ ok: true, value: chatPage({ sessionId: 3, items: [item("second", "user", "Second session")] }) });
    await settle(fixture);
    viewport = root.querySelector<HTMLDivElement>("ex-chat-scroll .viewport")!;
    expect(viewport.scrollTop).toBe(3000);

    viewport.scrollTop = 200;
    viewport.dispatchEvent(new Event("scroll"));
    fixture.componentRef.setInput("selection", { scopeId: "scope", taskId: 1, sessionId: 2 });
    await settle(fixture);
    viewport = root.querySelector<HTMLDivElement>("ex-chat-scroll .viewport")!;
    expect(viewport.scrollTop).toBe(3000);
  });

  it('renders orphan structured receipts as tool evidence and leaves missing completion unknown', async () => {
    const { fixture, root } = setup([
      { ...item('orphan', 'tool_result', '{"title":"Retry safety","owner":"Payments"}'), toolKind: 'mcp', toolName: 'Issue lookup', toolId: 'outside-window' },
      { ...item('attempt', 'tool_use', ''), toolKind: 'edit', toolName: 'Edit', toolId: 'unfinished', input: '{"file_path":"retry.ts","old_string":"old()","new_string":"new()"}' },
    ]);
    await settle(fixture);
    const work = root.querySelector<HTMLButtonElement>('ex-turn .work')!;
    work.click(); await settle(fixture);
    const tools = root.querySelectorAll('ex-tool-step');
    expect(tools).toHaveLength(2);
    expect(tools[0]?.querySelector('.verb')?.textContent).toBe('Result');
    expect(tools[0]?.querySelector('.head')?.textContent).toContain('Issue lookup');
    tools[0]!.querySelector<HTMLButtonElement>('.head')!.click();
    await settle(fixture);
    expect(tools[0]?.querySelector('.tool-preview')?.textContent).toContain('Retry safety');
    expect(tools[0]?.querySelector('.tool-preview')?.textContent).not.toContain('{');
    expect(tools[1]?.querySelector('.verb')?.textContent).toBe('Edit file');
    expect(tools[1]?.querySelector('[aria-label="Completion unknown"]')).not.toBeNull();
    expect(tools[1]?.querySelector('ex-status-glyph')).toBeNull();
    expect(root.querySelector('ex-turn .summary-facts')?.textContent).not.toContain('edit');
  });

  it("routes Markdown files and folders to Code with the selected conversation", async () => {
    const { fixture, root } = setup([
      item("u", "user", "Where are the files?"),
      item("a", "assistant", "[Source](./src/main.ts:12:3) [Folder](/tmp/notes/) [Report](file:///tmp/report.md#L2)"),
    ]);
    const open = vi.fn(), review = vi.fn();
    fixture.componentInstance.fileLinkRequested.subscribe(open);
    fixture.componentInstance.reviewRequested.subscribe(review);
    await settle(fixture);
    const paths = ["./src/main.ts:12:3", "/tmp/notes/", "file:///tmp/report.md#L2"];
    const links = root.querySelectorAll<HTMLButtonElement>("ex-markdown-inline button.file");
    expect(links).toHaveLength(paths.length);
    links.forEach((link, index) => {
      link.click();
      expect(open).toHaveBeenLastCalledWith({ scopeId: "scope", taskId: 1, sessionId: 2, path: paths[index] });
    });
    expect(review).not.toHaveBeenCalled();
  });

  it("renders the designed outcome after the answer and routes Review and a file chip to their reply", async () => {
    const { fixture, root } = setup([
      item("u", "user", "Create a test file"),
      item("a", "assistant", "Created skill-test.txt with a short test message."),
      { ...item("capture", "system", ""), changes: { total: 1, files: [{ path: "skill-test.txt", status: "A", add: 1, del: 0 }] } },
    ]);
    const review = vi.fn(); fixture.componentInstance.reviewRequested.subscribe(review);
    await settle(fixture);
    const chip = root.querySelector<HTMLButtonElement>("ex-file-chip button")!;
    expect(chip.textContent).toContain("skill-test.txt"); expect(chip.textContent).toContain("+1");
    expect(root.querySelector("ex-turn .answer")!.compareDocumentPosition(chip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    chip.click();
    expect(review).toHaveBeenLastCalledWith({ scopeId: "scope", taskId: 1, sessionId: 2, turnId: "u", path: "skill-test.txt" });
    root.querySelectorAll<HTMLButtonElement>("ex-turn footer button").forEach(button => { if (button.textContent?.trim() === "Review") button.click(); });
    expect(review).toHaveBeenLastCalledWith({ scopeId: "scope", taskId: 1, sessionId: 2, turnId: "u" });
  });

  it("retains separate tool names, output and failures when live work becomes saved history", async () => {
    const items = [
      item("u", "user", "Check the code"),
      { ...item("read:tool_use", "tool_use", ""), toolId: "read", toolKind: "read", toolName: "Read", input: '{"file_path":"package.json"}' },
      { ...item("read:tool_result", "tool_result", '{"name":"example"}'), toolId: "read" },
      { ...item("test:tool_use", "tool_use", ""), toolId: "test", toolKind: "bash", toolName: "Bash", input: '{"command":"pnpm test"}' },
      { ...item("test:tool_result", "tool_result", "FAIL retry.spec.ts"), toolId: "test", error: true },
    ];
    const { fixture, root, publish } = setup(items, { ...state, phase: "running" });
    await settle(fixture);
    publish({ taskId: 1, sessionId: 2, cursor: "saved", reset: true, before: null,
      items: [...items, item("answer", "assistant", "The test failed; the output is retained.")], events: [], state });
    await fixture.componentInstance.store.refresh();
    await settle(fixture);
    const work = root.querySelector<HTMLButtonElement>("ex-turn .work")!;
    if (work.getAttribute("aria-expanded") === "false") work.click();
    await settle(fixture);
    const tools = root.querySelectorAll("ex-tool-step");
    expect(tools).toHaveLength(2);
    tools[0]!.querySelector<HTMLButtonElement>('.head')!.click();
    await settle(fixture);
    expect(tools[0]?.querySelector(".verb")?.textContent).toBe("Read file");
    expect(tools[1]?.querySelector(".verb")?.textContent).toBe("Run command");
    expect(tools[0]?.querySelector("section.failed")).toBeNull();
    expect(tools[1]?.querySelector("section.failed")).not.toBeNull();
    tools[1]?.querySelector<HTMLButtonElement>(".head")?.click();
    await settle(fixture);
    expect(tools[1]?.querySelector(".tool-content")?.textContent).toContain("FAIL retry.spec.ts");
    expect(root.textContent).not.toContain("Script completed");
  });

  it("keeps a focused live disclosure mounted when its failure receipt arrives", async () => {
    const active = { ...state, phase: "running" as const };
    const items = [
      item("u", "user", "Check the code"),
      { ...item("check", "tool_use", ""), toolId: "check", toolKind: "bash", input: '{"command":"pnpm test"}' },
    ];
    const { fixture, root, publish } = setup(items, active);
    await settle(fixture);
    const head = root.querySelector<HTMLButtonElement>("ex-tool-step .head")!;
    expect(head.textContent).toContain("Running");
    head.focus();
    head.click();
    await settle(fixture);
    publish({
      taskId: 1, sessionId: 2, cursor: "failed-receipt", reset: true, before: null, events: [], state: active,
      items: [...items, { ...item("receipt", "tool_result", "Dependency unavailable"), toolId: "check", error: true }],
    });
    await fixture.componentInstance.store.refresh();
    await settle(fixture);
    expect(root.querySelector("ex-tool-step .head")).toBe(head);
    expect(document.activeElement).toBe(head);
    expect(head.getAttribute("aria-expanded")).toBe("true");
    expect(head.querySelector(".verb")?.textContent).toBe("Run command");
    expect(head.querySelector(".state-text")?.textContent).toBe("Failed");
    expect(root.querySelector("ex-tool-step .tool-preview")?.textContent).toContain("Dependency unavailable");
  });

  for (const phase of ["running", "idle"] as const) {
    it(`keeps tools after the message that introduced them while ${phase}, with collapsible output`, async () => {
      const { fixture, root } = setup([
        item("u", "user", "Check the code"),
        item("a", "assistant", "I’ll check the code first."),
        { ...item("t", "tool_use", ""), toolId: "call", toolKind: "bash", toolName: "Run command", input: '{"command":"pnpm test"}' },
        { ...item("r", "tool_result", "All tests passed"), toolId: "call" },
      ], { ...state, phase });
      await settle(fixture);
      const turn = root.querySelector<HTMLElement>("ex-turn")!;
      const toggle = turn.querySelector<HTMLButtonElement>(".work")!;
      if (toggle.getAttribute("aria-expanded") === "false") toggle.click();
      await settle(fixture);
      const answer = turn.querySelector(".answer")!;
      const tool = turn.querySelector("ex-tool-step")!;
      expect(answer.compareDocumentPosition(tool) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      if (phase === "idle") {
        expect(turn.querySelector(".facts")?.textContent).toContain("1 command");
      } else {
        expect(turn.querySelector(".facts")).toBeNull();
      }
      expect(turn.querySelectorAll(".caret")).toHaveLength(0);
      const head = tool.querySelector<HTMLButtonElement>(".head")!;
      expect(head.getAttribute("aria-expanded")).toBe("false");
      head.click();
      await settle(fixture);
      expect(head.getAttribute("aria-expanded")).toBe("true");
      expect(tool.querySelector(".tool-content")?.textContent).toContain("All tests passed");
      toggle.click();
      await settle(fixture);
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(tool.closest("ex-fold[inert]")).not.toBeNull();
      expect(turn.querySelector(".group")?.getAttribute("aria-label")).toContain("1 command");
      expect(answer.closest("[inert]")).toBeNull();
    });
  }
  it("shows final text directly when only a system record follows it", async () => {
    const { fixture, root } = setup([
      item("u", "user", "Hi"),
      item("a", "assistant", "Here is the final reply."),
      item("s", "system", "Completed"),
    ]);
    await settle(fixture);
    fixture.detectChanges();
    expect(root.querySelector("ex-turn .work")).toBeNull();
    expect(root.querySelector("ex-turn ex-tool-step")).toBeNull();
    expect(root.querySelector("ex-turn .answer")?.textContent).toContain(
      "Here is the final reply.",
    );
    expect(root.querySelector("ex-turn .answer .caret")).toBeNull();
  });
  it("hides the empty prompt immediately on submit and keeps early text in the new turn only", async () => {
    const { fixture, root, publish, complete } = setup();
    await settle(fixture);
    fixture.detectChanges();
    expect(root.querySelector(".start")).not.toBeNull();
    const sending = fixture.componentInstance.store.submit({
      text: "First question",
      intent: "send",
      context: [],
    });
    fixture.detectChanges();
    expect(root.querySelector(".start")).toBeNull();
    expect(root.querySelector("ex-skeleton")).toBeNull();
    publish({
      taskId: 1,
      sessionId: 2,
      cursor: "next",
      reset: false,
      before: null,
      items: [],
      events: [{ type: "item", item: item("a1", "assistant", "First answer") }],
      state: { ...state, phase: "running" },
    });
    await fixture.componentInstance.store.refresh();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(root.querySelector(".start")).toBeNull();
    expect(root.querySelectorAll("ex-turn .answer .caret")).toHaveLength(1);
    expect(root.querySelector("ex-turn .answer")?.textContent).toContain(
      "First answer",
    );
    complete();
    await sending;
  });
});

describe("streaming cursor ownership", () => {
  it("can retain the last thinking line without retaining its cursor", async () => {
    const fixture = TestBed.createComponent(NowLineComponent);
    fixture.componentRef.setInput("step", {
      id: "thinking",
      kind: "think",
      text: "Considering the change",
    });
    fixture.detectChanges();
    await fixture.whenStable();
    expect(
      (fixture.nativeElement as HTMLElement).querySelectorAll(".caret"),
    ).toHaveLength(1);
    fixture.componentRef.setInput("streaming", false);
    fixture.detectChanges();
    expect(
      (fixture.nativeElement as HTMLElement).querySelectorAll(".caret"),
    ).toHaveLength(0);
  });
  for (const source of [
    "Writing text",
    "```ts\nconst value = 1;",
    "> ```ts\n> const value = 1;",
  ]) {
    it(`uses one cursor for ${source.startsWith("Writing") ? "prose" : source.startsWith(">") ? "quoted code" : "code"}`, async () => {
      const fixture = TestBed.createComponent(MarkdownComponent);
      fixture.componentRef.setInput("source", source);
      fixture.componentRef.setInput("streaming", true);
      fixture.detectChanges();
      await fixture.whenStable();
      expect(
        (fixture.nativeElement as HTMLElement).querySelectorAll(".caret"),
      ).toHaveLength(1);
      fixture.componentRef.setInput("streaming", false);
      fixture.detectChanges();
      expect(
        (fixture.nativeElement as HTMLElement).querySelectorAll(".caret"),
      ).toHaveLength(0);
    });
  }
});

describe("connected composer controls", () => {
  it('requests browser picking only for a saved session', async () => {
    const { fixture } = setup();
    await settle(fixture);
    const picked = vi.fn();
    fixture.componentInstance.browserPickRequested.subscribe(picked);
    fixture.componentInstance.pickBrowserElement('tab-1');
    expect(picked).toHaveBeenCalledWith({ scopeId: 'scope', taskId: 1, sessionId: 2, tabId: 'tab-1' });
    picked.mockClear();
    fixture.componentRef.setInput('selection', null);
    fixture.componentInstance.pickBrowserElement('tab-1');
    expect(picked).not.toHaveBeenCalled();
  });
  const capabilities: SessionChatState = {
    ...state,
    providerLocked: false,
    providers: [
      { id: "codex", label: "Codex" },
      { id: "claude", label: "Claude Code" },
    ],
    controls: { plan: true, reasoning: true, fast: true },
    fast: false,
    model: "gpt",
    models: [
      {
        id: "gpt",
        label: "GPT",
        reasoningEfforts: ["low", "high"],
        supportsFastMode: true,
      },
    ],
    reasoning: "high",
    permissionMode: "auto",
    permissionModes: ["auto", "default"],
  };
  const savedPresets = [
    { id: 'deep', name: 'Deep work', provider: 'codex', providerLabel: 'Codex', model: 'gpt', modelLabel: 'GPT', reasoning: 'high', fast: false },
    { id: 'quick', name: 'Quick pass', provider: 'codex', providerLabel: 'Codex', model: 'gpt', modelLabel: 'GPT', reasoning: 'low', fast: true },
  ];
  const initialPage = (sessionId: number, chatState: SessionChatState): SessionChatPage => chatPage({ sessionId, cursor: `initial-${sessionId}`, state: chatState });
  async function startSession(fixture: ComponentFixture<SessionChatComponent>, sessionId: number) {
    const id = `creation-${sessionId}`;
    const draft = new SessionDraft();
    fixture.componentRef.setInput('creationKey', id);
    fixture.componentRef.setInput('creation', { id, scopeId: 'scope', taskId: 1, status: 'creating', draft });
    fixture.componentRef.setInput('selection', null);
    await settle(fixture);
    return () => {
      const target = { scopeId: 'scope', taskId: 1, sessionId };
      TestBed.inject(SessionChatDrafts).adopt(target, draft);
      fixture.componentRef.setInput('selection', target);
      fixture.componentRef.setInput('creation', null);
      fixture.detectChanges();
    };
  }
  it.each([true, false])('shows presets with draft input before hydration=%s', async (writeEarly) => {
    const chatState = { ...capabilities, presets: savedPresets,
      presetDefault: { id: 'deep', revision: '1', provider: 'codex', defaultIds: ['deep'] } };
    const { fixture, root, bridge, publish } = setup([], chatState);
    await settle(fixture);
    const confirm = await startSession(fixture, 3);
    const composer = root.querySelector('textarea')!;
    let finishRead!: (reply: BackendResult<SessionChatPage>) => void;
    bridge.sessionChatRead.mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }));
    confirm();
    expect(root.querySelector('.start p')?.textContent).toContain('Getting your agent ready');
    const write = () => {
      composer.value = 'A draft kept through the first chat read';
      composer.dispatchEvent(new Event('input', { bubbles: true }));
    };
    if (writeEarly) write();
    const page = initialPage(3, chatState);
    publish(page);
    finishRead({ ok: true, value: page });
    await settle(fixture);
    if (!writeEarly) write();
    await settle(fixture);
    expect(root.querySelector('textarea')).toBe(composer);
    expect(composer.value).toBe('A draft kept through the first chat read');
    expect(root.querySelector('ex-preset-picker button[aria-pressed="true"]')?.textContent).toContain('Deep work');
    expect(root.querySelector('button[data-preset-edit]')).not.toBeNull();
    expect(root.textContent).not.toContain('Your session is ready');
    expect(bridge.sessionChatCommand).not.toHaveBeenCalled();
  });
  it('isolates preset choices across new sessions and keeps the picker off a started session', async () => {
    const sameMix = { ...savedPresets[0]!, id: 'other', name: 'Same mix, different purpose' };
    const chatState = { ...capabilities, presets: [...savedPresets, sameMix] };
    const { fixture, root, bridge, publish, complete } = setup([], chatState);
    await settle(fixture);
    const selected = () => root.querySelector('ex-preset-picker button[aria-pressed="true"]')?.textContent;
    const switchTo = async (sessionId: number, chatState: SessionChatState) => {
      publish(initialPage(sessionId, chatState));
      fixture.componentRef.setInput('creationKey', null);
      fixture.componentRef.setInput('selection', { scopeId: 'scope', taskId: 1, sessionId });
      await settle(fixture);
    };
    const confirmFirst = await startSession(fixture, 3);
    publish(initialPage(3, chatState));
    confirmFirst();
    await settle(fixture);
    const choosing = fixture.componentInstance.presetFlow.selectPreset('other');
    expect(bridge.sessionChatCommand).toHaveBeenCalledWith('scope', expect.objectContaining({
      sessionId: 3, action: { type: 'preset', id: 'other', expectedProvider: 'codex' },
    }));
    complete();
    await choosing;
    await settle(fixture);
    expect(selected()).toContain('Same mix, different purpose');
    const confirmSecond = await startSession(fixture, 4);
    let finishRead!: (reply: BackendResult<SessionChatPage>) => void;
    bridge.sessionChatRead.mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }));
    confirmSecond();
    await switchTo(2, { ...chatState, providerLocked: true });
    finishRead({ ok: true, value: initialPage(4, chatState) });
    await settle(fixture);
    expect(root.querySelector('.start')).toBeNull();
    expect(root.querySelector('ex-preset-picker')).toBeNull();
    await switchTo(4, chatState);
    expect(selected()).toContain('Deep work');
    await switchTo(3, chatState);
    expect(selected()).toContain('Same mix, different purpose');
    expect(bridge.sessionChatCommand).toHaveBeenCalledTimes(1);
  });
  it.each([
    { reasoning: 'high', fast: false },
    { reasoning: 'low', fast: true },
  ])('opens Custom with the current mix ($reasoning thinking, fast=$fast) without changing the chat', async ({ reasoning, fast }) => {
    const chatState = { ...capabilities, presets: savedPresets, reasoning, fast };
    const { fixture, root, bridge } = setup([], chatState);
    await settle(fixture);
    fixture.componentInstance.store.setDraft('Keep my message');
    const custom = root.querySelector<HTMLButtonElement>('ex-preset-card button.custom')!;
    custom.focus(); custom.click(); await settle(fixture);
    expect(document.querySelector('.agent-settings')).toBeNull();
    expect(document.querySelector<HTMLInputElement>('.preset-creator input')?.value).toBe('');
    // The creator edits the mix with the composer's own agent menu.
    expect(document.querySelector('.preset-creator [role="option"][aria-selected="true"]')?.textContent).toContain('GPT');
    const slider = document.querySelector<HTMLInputElement>('.preset-creator input[type="range"]')!;
    expect(slider.getAttribute('aria-valuetext')).toBe(reasoning === 'high' ? 'High' : 'Low');
    expect(document.querySelector('.preset-creator button[aria-label="Fast mode"]')?.getAttribute('aria-pressed')).toBe(String(fast));
    slider.value = reasoning === 'high' ? '0' : '1';
    slider.dispatchEvent(new Event('input')); slider.dispatchEvent(new Event('change'));
    await settle(fixture);
    expect(slider.getAttribute('aria-valuetext')).toBe(reasoning === 'high' ? 'Low' : 'High');
    expect(fixture.componentInstance.store.state()).toMatchObject(chatState);
    document.querySelector('.preset-creator')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await settle(fixture);
    expect(document.querySelector('.preset-creator')).toBeNull();
    expect(document.activeElement).toBe(custom);
    expect(fixture.componentInstance.store.draft()).toBe('Keep my message');
    expect(bridge.sessionChatCommand).not.toHaveBeenCalled();
  });
  it('keeps current selection distinct from the default and sends a guarded change with Undo', async () => {
    const before = { id: 'deep', provider: 'codex', defaultIds: ['deep'], revision: 'a'.repeat(64) };
    const after = { id: 'quick', provider: 'codex', defaultIds: ['quick'], revision: 'b'.repeat(64) };
    const { fixture, root, bridge, complete, publish } = setup([], { ...capabilities, presets: savedPresets, presetDefault: before });
    await settle(fixture);
    fixture.componentInstance.store.setDraft('Keep my message');
    const changing = fixture.componentInstance.presetFlow.setDefault('quick');
    expect(bridge.sessionChatCommand).toHaveBeenCalledWith('scope', expect.objectContaining({ action: {
      type: 'preset-default', id: 'quick', expectedProvider: 'codex', expectedRevision: before.revision,
    } }));
    publish({ taskId: 1, sessionId: 2, cursor: 'new', reset: true, before: null, items: [], events: [], state: { ...capabilities, presets: savedPresets, presetDefault: after, reasoning: 'low', fast: true } });
    complete({ ok: true, value: { accepted: true, defaultChange: { before, after } } });
    await changing; await settle(fixture);
    expect(root.querySelector('.default-preset')?.textContent).toContain('Quick pass');
    expect(root.querySelector('ex-preset-card .default')?.closest('button')?.textContent).toContain('Quick pass');
    expect(fixture.componentInstance.store.draft()).toBe('Keep my message');
    const undo = fixture.componentInstance.presetFlow.undoDefault();
    expect(bridge.sessionChatCommand).toHaveBeenLastCalledWith('scope', expect.objectContaining({ action: {
      type: 'preset-default-restore', provider: 'codex', defaultIds: ['deep'], expectedRevision: after.revision,
    } }));
    complete(); await undo; await settle(fixture);
    expect(fixture.componentInstance.presetFlow.defaultNoticeOpen()).toBe(false);
  });
  it('applies a whole preset in one command, retaining typing and the welcome during reconciliation', async () => {
    const { fixture, root, bridge, publish, complete } = setup([], { ...capabilities, presets: savedPresets });
    await settle(fixture);
    fixture.componentInstance.store.setDraft('Keep my question');
    const choosing = fixture.componentInstance.presetFlow.selectPreset('quick');
    fixture.detectChanges();
    expect(root.querySelectorAll('ex-preset-picker button:not(:disabled)')).toHaveLength(0);
    expect(root.querySelector('.start')).not.toBeNull();
    expect(bridge.sessionChatCommand).toHaveBeenCalledWith('scope', expect.objectContaining({ action: { type: 'preset', id: 'quick', expectedProvider: 'codex' } }));
    publish({ taskId: 1, sessionId: 2, cursor: 'quick', reset: true, before: null, items: [], events: [], state: { ...capabilities, presets: savedPresets, reasoning: 'low', fast: true } });
    complete(); await choosing; await settle(fixture);
    expect(root.querySelector('ex-preset-picker button[aria-pressed="true"]')?.textContent).toContain('Quick pass');
    expect(fixture.componentInstance.store.draft()).toBe('Keep my question');
    expect(document.activeElement).toBe(root.querySelector('textarea'));
  });
  it('retains the chosen identity when two named presets share the same mix', async () => {
    const identical = { ...savedPresets[0]!, id: 'other', name: 'Same mix, different purpose' };
    const { fixture, root, complete } = setup([], { ...capabilities, presets: [...savedPresets, identical] });
    await settle(fixture);
    const choosing = fixture.componentInstance.presetFlow.selectPreset('other');
    complete(); await choosing; await settle(fixture);
    expect(root.querySelector('ex-preset-picker button[aria-pressed="true"]')?.textContent).toContain('Same mix, different purpose');
  });
  it.each([true, false])('starts with Use this preset when no default exists and respects opt-in=%s on Create', async (useDefault) => {
    const before = { id: null, provider: 'codex', defaultIds: [], revision: 'a'.repeat(64) };
    const { fixture, root, bridge, complete } = setup([], { ...capabilities, presets: [], presetDefault: before });
    await settle(fixture);
    root.querySelector<HTMLButtonElement>('.preset-heading > button')!.click(); await settle(fixture);
    expect(document.querySelector('.default-choice button[aria-label="Use this preset"]')?.getAttribute('aria-checked')).toBe('true');
    expect(bridge.sessionChatCommand).not.toHaveBeenCalled();
    if (!useDefault) {
      document.querySelector<HTMLButtonElement>('.default-choice button[aria-label="Keep current"]')!.click();
      await settle(fixture);
    }
    const name = document.querySelector<HTMLInputElement>('.preset-creator input')!;
    name.value = 'First preset'; name.dispatchEvent(new Event('input')); await settle(fixture);
    document.querySelector('.preset-creator')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await settle(fixture);
    const defaultWrite = expect.objectContaining({ makeDefault: true, expectedDefaultRevision: before.revision });
    expect(bridge.sessionChatCommand).toHaveBeenCalledWith('scope', expect.objectContaining({ action: expect.objectContaining({ type: 'save-preset', name: 'First preset' }) }));
    if (useDefault)
      expect(bridge.sessionChatCommand).toHaveBeenCalledWith('scope', expect.objectContaining({ action: defaultWrite }));
    else
      expect(bridge.sessionChatCommand).not.toHaveBeenCalledWith('scope', expect.objectContaining({ action: defaultWrite }));
    complete(); await settle(fixture);
  });
  it('offers a keyboard-operated default choice without submitting or saving until Create', async () => {
    const fixture = TestBed.createComponent(PresetCreatorComponent);
    fixture.componentRef.setInput('initial', { mark: 'Cx', harness: 'codex', model: 'gpt' });
    fixture.componentRef.setInput('defaultAvailable', true);
    fixture.componentRef.setInput('harnesses', [{ id: 'codex', label: 'Codex', mark: 'Cx', models: [{ id: 'gpt', label: 'GPT', thinking: [] }] }]);
    const submissions = vi.fn(); fixture.componentInstance.submitted.subscribe(submissions);
    await settle(fixture);
    const keep = document.querySelector<HTMLButtonElement>('.default-choice button[aria-label="Keep current"]')!;
    const use = document.querySelector<HTMLButtonElement>('.default-choice button[aria-label="Use this preset"]')!;
    expect(keep.getAttribute('aria-checked')).toBe('true');
    expect(document.querySelector('.preset-creator input[type="checkbox"]')).toBeNull();
    keep.focus(); keep.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    await settle(fixture);
    expect(use.getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(use);
    expect(submissions).not.toHaveBeenCalled();
    fixture.componentRef.setInput('busy', true); await settle(fixture);
    expect(keep.disabled).toBe(true); expect(use.disabled).toBe(true);
    keep.click(); expect(fixture.componentInstance.useAsDefault()).toBe(true);
    fixture.componentRef.setInput('busy', false); await settle(fixture);
    fixture.componentInstance.name.set('Review');
    document.querySelector<HTMLFormElement>('.preset-creator')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    expect(submissions).toHaveBeenCalledWith(expect.objectContaining({ preset: 'Review', default: true }));
  });
  it('starts a fresh creator draft when reopened before the previous exit completes', async () => {
    const { fixture } = setup([], { ...capabilities, presets: savedPresets });
    await settle(fixture);
    fixture.componentInstance.presetFlow.openPresetCreator(); await settle(fixture);
    const oldName = document.querySelector<HTMLInputElement>('.preset-creator input')!;
    oldName.value = 'Discard this draft'; oldName.dispatchEvent(new Event('input'));
    fixture.componentInstance.presetFlow.creatorOpen.set(false);
    fixture.componentInstance.presetFlow.openPresetCreator(); await settle(fixture);
    const freshName = document.querySelector<HTMLInputElement>('.preset-creator input')!;
    expect(freshName).not.toBe(oldName); expect(freshName.value).toBe('');
  });
  it('creates a named draft with duplicate validation and never writes when cancelled', async () => {
    const { fixture, bridge } = setup([], { ...capabilities, presets: savedPresets });
    await settle(fixture);
    fixture.componentInstance.presetFlow.openPresetCreator(); await settle(fixture);
    const name = document.querySelector<HTMLInputElement>('ex-preset-creator input, .preset-creator input')!;
    name.value = ' DEEP WORK '; name.dispatchEvent(new Event('input')); await settle(fixture);
    expect(name.getAttribute('aria-invalid')).toBe('true');
    expect(document.querySelector<HTMLButtonElement>('.preset-creator button[type="submit"]')?.disabled).toBe(true);
    name.value = 'Review'; name.dispatchEvent(new Event('input')); await settle(fixture);
    expect(name.getAttribute('aria-invalid')).toBe('false');
    fixture.componentInstance.presetFlow.creatorOpen.set(false); await settle(fixture);
    expect(bridge.sessionChatCommand).not.toHaveBeenCalled();
  });
  it('handles Option digit keys from the composer and ignores them after the session starts', async () => {
    const { fixture, root, bridge, complete } = setup([], { ...capabilities, presets: savedPresets });
    await settle(fixture);
    const event = new KeyboardEvent('keydown', { key: '™', code: 'Digit2', altKey: true, bubbles: true, cancelable: true });
    root.querySelector('textarea')!.dispatchEvent(event); fixture.detectChanges();
    expect(event.defaultPrevented).toBe(true);
    expect(bridge.sessionChatCommand).toHaveBeenCalledTimes(1);
    complete(); await settle(fixture);
    fixture.componentInstance.store.state.update(state => state && ({ ...state, providerLocked: true })); fixture.detectChanges();
    root.querySelector('textarea')!.dispatchEvent(new KeyboardEvent('keydown', { key: '2', code: 'Digit2', altKey: true, bubbles: true }));
    expect(bridge.sessionChatCommand).toHaveBeenCalledTimes(1);
    expect(root.querySelector('ex-preset-picker')).toBeNull();
  });
  it("composes a single agent picker with advertised settings and harness-native permission IDs", async () => {
    const { fixture, root } = setup([], capabilities);
    await settle(fixture);
    expect(root.querySelector("ex-agent-picker")?.textContent).toContain("GPT");
    expect(root.querySelector("ex-permission-picker")?.textContent).toContain(
      "Auto",
    );
    expect(root.querySelectorAll(".bar ex-dropdown")).toHaveLength(0);
    expect(
      fixture.componentInstance.harnesses()[0]?.models[0]?.thinking,
    ).toEqual(["low", "high"]);
    root.querySelector<HTMLButtonElement>("ex-agent-picker > button")!.click();
    await settle(fixture);
    const options = document.querySelectorAll('.agent-settings [role="option"]');
    expect([...options].map((option) => option.textContent?.trim())).toEqual(["GPT"]);
    expect(options[0]?.getAttribute("aria-selected")).toBe("true");
    expect(document.querySelector('.agent-settings [aria-label="Thinking level"]')).not.toBeNull();
  });
  it("offers only named models with their thinking levels in a fetched preset catalog", async () => {
    const { fixture, bridge } = setup([], { ...capabilities, presets: [] });
    await settle(fixture);
    const flow = fixture.componentInstance.presetFlow;
    flow.openPresetCreator();
    const catalog = await flow.presetDraft()!.catalogProvider!("claude", new AbortController().signal);
    expect(bridge.sessionChatCatalog).toHaveBeenCalledWith("scope", expect.objectContaining({ provider: "claude" }));
    expect(catalog.harness.models).toEqual([
      { id: "sonnet", label: "Sonnet", thinking: ["low", "high"], supportsFastMode: false },
    ]);
    expect(catalog.initial.model).toBe("sonnet");
    expect(catalog.initial.thinking).toBe("high");
    expect(bridge.sessionChatCommand).not.toHaveBeenCalled();
  });
  it('reads slash commands once per opening and cancels pending discovery on Escape', async () => {
    const { fixture, root, bridge } = setup();
    let respond!: (result: BackendResult<SessionChatSlashReply>) => void;
    bridge.sessionChatSlash.mockReturnValueOnce(new Promise(resolve => { respond = resolve; }));
    await settle(fixture);
    const editor = root.querySelector<HTMLTextAreaElement>('ex-composer textarea')!;
    editor.focus();
    const type = (text: string) => {
      editor.value = text;
      editor.dispatchEvent(new Event('input', { bubbles: true }));
    };
    type('/');
    await settle(fixture);
    expect(bridge.sessionChatSlash).toHaveBeenCalledWith('scope', expect.objectContaining({ taskId: 1, sessionId: 2, provider: 'codex' }));
    type('/rev');
    await settle(fixture);
    expect(bridge.sessionChatSlash).toHaveBeenCalledTimes(1);
    const id = bridge.sessionChatSlash.mock.calls[0]?.[1].requestId;
    editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await settle(fixture);
    expect(bridge.sessionChatCancel).toHaveBeenCalledWith('scope', id);
    respond({ ok: true, value: { taskId: 1, sessionId: 2, provider: 'codex',
      items: [{ label: '/review', token: '$review', kind: 'skill', description: 'Review changes' }] } });
    await settle(fixture);
    expect(document.querySelector('ex-slash-menu')).toBeNull();
    expect(editor.value).toBe('/rev');
  });
  it("says so when a harness reports no models", async () => {
    const { fixture, root, bridge } = setup();
    bridge.sessionChatCatalog.mockImplementation(async (_scope, input) => ({ ok: true, value: {
      provider: input.provider, label: input.provider, models: [], model: '', reasoning: '', fast: false, reasoningAvailable: false, fastAvailable: false, error: null } }));
    await settle(fixture);
    const trigger = root.querySelector<HTMLButtonElement>("ex-agent-picker > button")!;
    expect(trigger.textContent).toContain("Choose model");
    trigger.click();
    await settle(fixture);
    expect(document.querySelectorAll('.agent-settings [role="option"]')).toHaveLength(0);
    expect(document.querySelector(".agent-settings")?.textContent).toContain("has not reported any models");
  });
  it('shows the models that the engine tells without asking for them', async () => {
    const model = { id: 'sonnet', label: 'Previous', reasoningEfforts: [], supportsFastMode: false };
    const { fixture, root, bridge, publish } = setup([], { ...state, provider: 'claude', providers: [{ id: 'claude', label: 'Claude Code' }], models: [model], model: 'sonnet' });
    await settle(fixture);
    publish({ reset: false, state: { ...state, provider: 'claude', providers: [{ id: 'claude', label: 'Claude Code' }], models: [{ ...model, label: 'Updated' }], model: 'sonnet' } });
    root.querySelector<HTMLButtonElement>('ex-agent-picker > button')!.click();
    await settle(fixture);
    expect(document.querySelector('.agent-settings [role="option"]')?.textContent).toContain('Updated');
    expect(fixture.componentInstance.agent()?.modelLabel).toBe('Updated');
    expect(bridge.sessionChatCatalog).not.toHaveBeenCalled();
  });
  for (const provider of ['codex', 'claude', 'pi', 'opencode', 'antigravity']) {
    it(`loads ${provider} models before its first conversation and refreshes without sending`, async () => {
      const { fixture, root, bridge } = setup([], { ...state, provider, providers: [{ id: provider, label: provider }] });
      await settle(fixture);
      expect(bridge.sessionChatCatalog).toHaveBeenCalledTimes(1);
      expect(bridge.sessionChatCatalog).toHaveBeenCalledWith('scope', expect.objectContaining({ provider, taskId: 1, sessionId: 2 }));
      root.querySelector<HTMLButtonElement>('ex-agent-picker > button')!.click();
      await settle(fixture);
      expect(document.querySelector('.agent-settings [role="option"]')?.textContent).toContain('Sonnet');
      expect(bridge.sessionChatCatalog).toHaveBeenCalledTimes(1);
      if (provider === 'antigravity') {
        expect(document.querySelector('.agent-settings [role="option"]')?.getAttribute('aria-selected')).toBe('true');
        expect(fixture.componentInstance.agent()).toMatchObject({ model: 'sonnet', thinking: 'high' });
      }
      expect(document.querySelector('.agent-settings')?.textContent).not.toContain('No models reported yet');
      const refresh = document.querySelector<HTMLButtonElement>('.agent-settings header button[aria-label="Refresh models"]')!;
      refresh.click();
      await settle(fixture);
      expect(bridge.sessionChatCatalog).toHaveBeenLastCalledWith('scope', expect.objectContaining({ provider, refresh: true }));
      expect(bridge.sessionChatCommand).not.toHaveBeenCalled();
    });
  }
  it("submits only the changed agent setting and retains a draft during reconciliation", async () => {
    const { fixture, bridge, complete } = setup([], capabilities);
    await settle(fixture);
    fixture.componentInstance.store.setDraft("Keep this draft");
    fixture.componentInstance.agentChanged({
      ...fixture.componentInstance.agent()!,
      thinking: "low",
    });
    expect(bridge.sessionChatCommand).toHaveBeenCalledWith(
      "scope",
      expect.objectContaining({ action: { type: "reasoning", effort: "low" } }),
    );
    fixture.componentInstance.agentChanged({
      ...fixture.componentInstance.agent()!,
      fast: true,
    });
    expect(bridge.sessionChatCommand).toHaveBeenCalledTimes(1);
    expect(fixture.componentInstance.store.draft()).toBe("Keep this draft");
    complete();
    await settle(fixture);
  });
  it("keeps the committed effort across an old read and a delayed acknowledgement, then rolls back a rejected step", async () => {
    const { fixture, root, bridge, complete, publish } = setup([], capabilities);
    await settle(fixture);
    root.querySelector<HTMLButtonElement>("ex-agent-picker > button")!.click();
    await settle(fixture);
    const slider = document.querySelector<HTMLInputElement>('.agent-settings input[type="range"]')!;
    slider.focus();
    const select = async (index: number) => {
      slider.value = String(index);
      slider.dispatchEvent(new Event("input", { bubbles: true }));
      slider.dispatchEvent(new Event("change", { bubbles: true }));
      await settle(fixture);
    };
    const expectEffort = (label: string, index: number) => {
      expect(slider.getAttribute("aria-valuetext")).toBe(label);
      expect(slider.value).toBe(String(index));
      expect(document.querySelector(".agent-settings .level")?.textContent?.trim()).toBe(label);
      expect(document.activeElement).toBe(slider);
    };
    expectEffort("High", 1);
    await select(0);
    expectEffort("Low", 0);
    expect(slider.getAttribute("aria-disabled")).toBe("true");
    await select(1);
    expect(bridge.sessionChatCommand).toHaveBeenCalledTimes(1);
    expectEffort("Low", 0);

    // The old runtime snapshot can arrive even while the command is pending.
    await fixture.componentInstance.store.refresh();
    await settle(fixture);
    expectEffort("Low", 0);
    complete();
    await settle(fixture);
    expectEffort("Low", 0);
    expect(slider.hasAttribute("aria-disabled")).toBe(false);
    publish({ cursor: "after-effort", reset: false, state: { ...capabilities, reasoning: "low" } });
    await settle(fixture);
    expectEffort("Low", 0);

    await select(1);
    expectEffort("High", 1);
    complete({ ok: false, error: { code: "http", status: 400, message: "Thinking level unavailable" } });
    await settle(fixture);
    expectEffort("Low", 0);
    expect(fixture.componentInstance.store.error()).toBe("Thinking level unavailable");
    expect(bridge.sessionChatCommand).toHaveBeenCalledTimes(2);
  });
  for (const accepted of [true, false]) {
    it(`keeps the connected agent menu open after a ${accepted ? "successful" : "rejected"} harness change`, async () => {
      const { fixture, root, bridge, publish, complete } = setup(
        [],
        capabilities,
      );
      await settle(fixture);
      fixture.componentInstance.store.setDraft("Keep this draft");
      const trigger = root.querySelector<HTMLButtonElement>(
        "ex-agent-picker > button",
      )!;
      trigger.focus();
      trigger.click();
      await settle(fixture);
      const surface = document.querySelector<HTMLElement>(".agent-settings")!;
      const claude = surface.querySelector<HTMLButtonElement>(
        '[aria-label="Harness"] button[aria-label="Claude Code"]',
      )!;
      claude.focus();
      claude.click();
      await settle(fixture);
      expect(surface.getAttribute("aria-busy")).toBe("true");
      expect(surface.contains(document.activeElement)).toBe(true);
      expect(bridge.sessionChatCommand).toHaveBeenCalledWith(
        "scope",
        expect.objectContaining({
          action: {
            type: "provider",
            provider: "claude",
            expectedProvider: "codex",
          },
        }),
      );
      if (accepted)
        publish({
          taskId: 1,
          sessionId: 2,
          cursor: "claude",
          reset: true,
          before: null,
          items: [],
          events: [],
          state: {
            ...capabilities,
            provider: "claude",
            model: "sonnet",
            models: [{ id: "sonnet", label: "Sonnet", reasoningEfforts: [], supportsFastMode: false }],
          },
        });
      complete(
        accepted
          ? { ok: true, value: { accepted: true } }
          : {
              ok: false,
              error: {
                code: "http",
                status: 409,
                message: "Harness unavailable",
              },
            },
      );
      await settle(fixture);
      expect(document.querySelector(".agent-settings")).toBe(surface);
      expect(surface.getAttribute("aria-busy")).toBe("false");
      expect(surface.contains(document.activeElement)).toBe(true);
      expect(
        surface.querySelector('[role="option"][aria-selected="true"]')
          ?.textContent,
      ).toContain(accepted ? "Sonnet" : "GPT");
      expect(fixture.componentInstance.store.draft()).toBe("Keep this draft");
      surface.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          keyCode: 27,
          bubbles: true,
          cancelable: true,
        }),
      );
      await settle(fixture);
      expect(document.querySelector(".agent-settings")).toBeNull();
      expect(document.activeElement).toBe(trigger);
    });
  }
  it("makes archived agent settings read only", async () => {
    const { fixture, root, bridge } = setup([], capabilities);
    fixture.componentRef.setInput("archived", true);
    await settle(fixture);
    expect(
      root.querySelector<HTMLButtonElement>("ex-agent-picker > button")
        ?.disabled,
    ).toBe(true);
    fixture.componentInstance.agentChanged({
      ...fixture.componentInstance.agent()!,
      fast: true,
    });
    expect(bridge.sessionChatCommand).not.toHaveBeenCalled();
  });
});

describe("connected subscription quota", () => {
  it("renders live usage and removes quota when an API-key snapshot replaces it", async () => {
    const usage = {
      provider: "codex" as const,
      planName: "Plus",
      status: "warning" as const,
      updatedAt: new Date().toISOString(),
      windows: [{ id: "primary", label: "5-hour limit", remainingPercentage: 12, resetsAt: Math.floor(Date.now() / 1000) + 3600 }],
    };
    const { fixture, root, publish } = setup([], { ...state, planUsage: usage });
    await settle(fixture);
    expect(root.querySelector("ex-agent-plan-meter")?.getAttribute("aria-label")).toContain("12%");
    expect(root.querySelector("ex-agent-usage-notice")?.textContent).toContain("12% of your 5-hour limit left");
    fixture.componentInstance.store.setDraft("Keep this draft");
    publish({ taskId: 1, sessionId: 2, cursor: "new", reset: false, items: [], events: [], before: null, state: { ...state, planUsage: null } });
    fixture.componentInstance.store.refresh();
    await settle(fixture);
    expect(root.querySelector("ex-agent-plan-meter")).toBeNull();
    expect(root.querySelector("ex-agent-usage-notice .notice")).toBeNull();
    expect(root.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("Keep this draft");
  });
  it("scopes per-model quota to the selected model and shows live context", async () => {
    const resetsAt = Math.floor(Date.now() / 1000) + 3600;
    const quotaState = {
      ...state,
      provider: "antigravity",
      providers: [{ id: "antigravity", label: "Antigravity" }],
      providerLocked: true,
      model: "opus",
      models: [["opus", "Claude Opus"], ["flash", "Gemini Flash"]].map(([id, label]) => ({ id: id!, label: label!, reasoningEfforts: [], supportsFastMode: false })),
      context: { tokens: 262144, limit: 1048576, percentage: 25 },
      modelQuota: {
        provider: "antigravity",
        tier: "Antigravity Starter Quota",
        updatedAt: new Date().toISOString(),
        models: [{ id: "opus", label: "Claude Opus", remainingPercentage: null, exhausted: true, resetsAt }],
      },
    };
    const { fixture, root, publish } = setup([], quotaState);
    await settle(fixture);
    expect(fixture.componentInstance.agent()).toMatchObject({
      context: 0.25,
      plan: { name: "Antigravity", tier: "Starter Quota", scope: "model", exhausted: true },
    });
    expect(fixture.componentInstance.models().find((model) => model.id === "opus")?.limit?.left).toBe(0);
    expect(fixture.componentInstance.models().find((model) => model.id === "flash")?.limit).toBeUndefined();
    expect(root.querySelector("ex-agent-plan-meter")?.getAttribute("aria-label")).toContain("Claude Opus quota used up");
    expect(root.querySelector("ex-agent-usage-notice")?.textContent).toContain("Choose another model");
    publish({ taskId: 1, sessionId: 2, cursor: "new", reset: false, items: [], events: [], before: null, state: { ...quotaState, model: "flash" } });
    fixture.componentInstance.store.refresh();
    await settle(fixture);
    expect(fixture.componentInstance.agent()?.plan).toBeUndefined();
    expect(root.querySelector("ex-agent-plan-meter")).toBeNull();
    expect(root.querySelector("ex-agent-usage-notice .notice")).toBeNull();
  });
  it("keeps a visible warning for an unrestricted Codex turn while showing the next permission choice", async () => {
    const active: SessionChatState = {
      ...state, provider: "codex", phase: "running", canInterrupt: true, providerLocked: true,
      permissionMode: "bypassPermissions", permissionModes: ["default", "auto", "bypassPermissions"],
    };
    const { fixture, root, bridge, publish, complete } = setup([], active);
    await settle(fixture);
    const warning = () => root.querySelector(".session-composer [role=alert]");
    const picker = root.querySelector<HTMLButtonElement>("ex-permission-picker > button")!;
    expect(warning()).toBeNull();
    picker.click();
    await settle(fixture);
    document.querySelector<HTMLButtonElement>('[aria-label="Agent permissions"] .choice')!.click();
    expect(bridge.sessionChatCommand).toHaveBeenCalledWith("scope", expect.objectContaining({
      action: { type: "permission-mode", mode: "default" },
    }));
    const next = { ...active, permissionMode: "default" };
    publish({ state: { ...next, fullAutoUntilTurnEnd: true }, reset: false, cursor: "restricted" });
    complete();
    await settle(fixture);
    expect(picker.textContent).toContain("Ask first");
    expect(warning()?.textContent).toContain("Full auto is still active for this turn");
    expect(warning()?.textContent).toContain("next turn");
    expect(root.querySelector('ex-composer button[aria-label^="Stop agent"]')).not.toBeNull();
    publish({ state: { ...next, phase: "idle", canInterrupt: false }, reset: false, cursor: "ended" });
    await settle(fixture);
    expect(warning()).toBeNull();
    expect(bridge.sessionChatCommand).toHaveBeenCalledTimes(1);
  });
  it("offers the reported Antigravity modes and disables changes during a turn", async () => {
    const antigravity = {
      ...state,
      provider: "antigravity",
      controls: { plan: true, reasoning: true, fast: false },
      permissionMode: "default",
      permissionModes: ["default", "accept-edits", "auto", "bypassPermissions"],
    };
    const { fixture, root, bridge, publish, complete } = setup([], antigravity);
    await settle(fixture);
    expect(root.querySelector('ex-mode-toggle')?.textContent).toContain('Plan');
    const trigger = root.querySelector<HTMLButtonElement>("ex-permission-picker > button")!;
    expect(trigger.textContent).toContain("Ask first");
    trigger.click();
    await settle(fixture);
    const choices = [...document.querySelectorAll<HTMLButtonElement>('[aria-label="Agent permissions"] .choice')];
    expect(choices.map(choice => choice.querySelector("strong")?.textContent)).toEqual([
      "Ask first", "Accept edits", "Auto", "Full access",
    ]);
    choices[2]!.click();
    expect(bridge.sessionChatCommand).toHaveBeenCalledWith("scope", expect.objectContaining({
      action: { type: "permission-mode", mode: "auto" },
    }));
    publish({
      taskId: 1, sessionId: 2, cursor: "running", reset: false, items: [], events: [], before: null,
      state: { ...antigravity, permissionMode: "auto", phase: "running", canInterrupt: true },
    });
    complete();
    await settle(fixture);
    expect(trigger.textContent).toContain("Auto");
    expect(trigger.disabled).toBe(true);
  });
  it("uses Plan/Code independently of Antigravity Full access when Auto is unavailable", async () => {
    const antigravity: SessionChatState = {
      ...state,
      provider: "antigravity",
      controls: { plan: true, reasoning: true, fast: false },
      permissionMode: "default",
      permissionModes: ["default", "accept-edits", "bypassPermissions"],
    };
    const { fixture, root, bridge, publish, complete } = setup([], antigravity);
    await settle(fixture);
    const trigger = root.querySelector<HTMLButtonElement>("ex-permission-picker > button")!;
    trigger.click();
    await settle(fixture);
    const choices = [...document.querySelectorAll<HTMLButtonElement>('[aria-label="Agent permissions"] .choice')];
    expect(choices.map(choice => choice.querySelector("strong")?.textContent)).toEqual([
      "Ask first", "Accept edits", "Full access",
    ]);
    choices[2]!.click();
    expect(bridge.sessionChatCommand).toHaveBeenLastCalledWith("scope", expect.objectContaining({
      action: { type: "permission-mode", mode: "bypassPermissions" },
    }));
    publish({
      taskId: 1, sessionId: 2, cursor: "full-access", reset: false, items: [], events: [], before: null,
      state: { ...antigravity, permissionMode: "bypassPermissions" },
    });
    complete();
    await settle(fixture);
    expect(trigger.textContent).toContain("Full access");
    const plan = [...root.querySelectorAll<HTMLButtonElement>("ex-mode-toggle button")]
      .find(button => button.textContent?.includes("Plan"));
    expect(plan).toBeDefined();
    plan!.click();
    expect(bridge.sessionChatCommand).toHaveBeenLastCalledWith("scope", expect.objectContaining({
      action: { type: "plan", enabled: true },
    }));
    complete();
    await settle(fixture);
  });
});


it('places images between their surrounding messages and hides them with their work disclosures', async () => {
  vi.stubGlobal('Image', class { src = ''; naturalWidth = 640; naturalHeight = 360; decode = async () => undefined; });
  const output: SessionChatItem = { ...item('generated', 'tool_result', 'Image attachment'), toolId: 'capture',
    media: [{ id: '0', path: 'chat-image-generated-0', caption: 'Waving robot', inline: true }] };
  const { fixture, root, bridge, publish } = setup([
    item('prompt', 'user', 'Draw a robot'),
    { ...item('capture', 'tool_use', ''), toolId: 'capture' },
    item('commentary', 'assistant', 'Rendering the robot.'),
    output,
    item('reply', 'assistant', 'Here is your robot.'),
  ]);
  await settle(fixture);
  expect(bridge.sessionChatMedia).toHaveBeenCalledTimes(1);
  const image = root.querySelector('ex-markdown-media img')!;
  const fold = image.closest('ex-fold')!;
  expect(image.getAttribute('src')).toContain('data:image/png;base64,');
  expect([...root.querySelectorAll('[data-work-step]')].map(row => row.getAttribute('data-work-step')))
    .toEqual(['capture', 'commentary', 'generated', 'reply']);
  expect(root.querySelector('.answer img')).toBeNull();
  expect(fold.hasAttribute('inert')).toBe(true);
  const work = root.querySelector<HTMLButtonElement>('button.work')!;
  work.click();
  await settle(fixture);
  expect(fold.hasAttribute('inert')).toBe(true);
  const group = root.querySelector<HTMLButtonElement>('[data-work-section="generated"] button.group')!;
  group.click();
  await settle(fixture);
  expect(fold.hasAttribute('inert')).toBe(false);
  group.click();
  await settle(fixture);
  expect(fold.hasAttribute('inert')).toBe(true);
  group.click();
  await settle(fixture);
  work.click();
  await settle(fixture);
  expect(fold.hasAttribute('inert')).toBe(true);
  expect(root.querySelector('.answer')?.textContent).toContain('Here is your robot.');
  expect(root.textContent).not.toContain('Read full tool output');
  expect(root.textContent).not.toContain("isn't in the workspace");
  publish({ taskId: 1, sessionId: 3, cursor: 'new', reset: true, before: null, items: [], events: [], state });
  fixture.componentRef.setInput('selection', { scopeId: 'scope', taskId: 1, sessionId: 3 });
  await settle(fixture);
  expect(bridge.sessionChatMedia).toHaveBeenCalledTimes(1);
  expect(root.querySelector('ex-markdown-media')).toBeNull();
});
