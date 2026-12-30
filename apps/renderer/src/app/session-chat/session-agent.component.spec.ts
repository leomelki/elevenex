import { TestBed } from "@angular/core/testing";
import type {
  SessionChatItem,
  BackendResult,
  SessionChatAgentPage,
  SessionChatAgentRead,
} from "@elevenex/shared";
import { SessionChatClient } from "../backend/session-chat-client.service";
import { SessionAgentComponent } from "./session-agent.component";

const page = (agentId: string): SessionChatAgentPage => ({
  agentId,
  title: agentId,
  status: "waiting",
  prompt: "",
  model: null,
  context: null,
  items: [],
  before: null,
  availability: "starting",
  message: "Waiting for the first message",
});
beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({
    matches: true,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
  }));
});
afterEach(() => {
  TestBed.resetTestingModule();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('opens a native conversation in place and uses its reported status when the parent has no outcome', async () => {
  const agent = vi.fn(async () => ({ ok: true, value: {
    ...page('worker'), status: 'completed', availability: 'available',
    reportedMessage: { text: 'Checks passed.', truncated: false },
  } } satisfies BackendResult<SessionChatAgentPage>));
  TestBed.configureTestingModule({ providers: [{ provide: SessionChatClient, useValue: { agent, cancel: vi.fn() } }] });
  const fixture = TestBed.createComponent(SessionAgentComponent);
  fixture.componentRef.setInput('inline', true);
  fixture.componentRef.setInput('parentTitle', 'Review the queue');
  fixture.componentRef.setInput('agentId', 'worker');
  fixture.componentRef.setInput('statusHint', 'unavailable');
  fixture.componentRef.setInput('selection', { scopeId: 'scope', taskId: 1, sessionId: 2 });
  const back = vi.fn();
  fixture.componentInstance.backRequested.subscribe(back);
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  const host: HTMLElement = fixture.nativeElement;
  expect(host.querySelector('[role="dialog"]')).toBeNull();
  expect(host.querySelector('.agent-conversation .facts')?.textContent).toContain('Finished');
  expect(host.querySelector('.pinned-result')?.textContent).toContain('Checks passed.');
  host.querySelector<HTMLButtonElement>('[aria-label="Back to Review the queue"]')!.click();
  expect(back).toHaveBeenCalledOnce();
});

it('follows a visible live child without overlapping reads or polling after close', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const visible = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  const running = { ...page('child'), status: 'running' as const };
  let finish!: (value: BackendResult<SessionChatAgentPage>) => void;
  const agent = vi.fn<() => Promise<BackendResult<SessionChatAgentPage>>>()
    .mockResolvedValueOnce({ ok: true, value: running })
    .mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  TestBed.configureTestingModule({ providers: [{ provide: SessionChatClient, useValue: { agent, cancel: vi.fn() } }] });
  const fixture = TestBed.createComponent(SessionAgentComponent);
  fixture.componentRef.setInput('agentId', 'child');
  fixture.componentRef.setInput('selection', { scopeId: 'scope', taskId: 1, sessionId: 2 });
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  visible.mockReturnValue(true);
  vi.advanceTimersByTime(10_000);
  expect(agent).toHaveBeenCalledTimes(1);
  visible.mockReturnValue(false);
  vi.advanceTimersByTime(15_000);
  expect(agent).toHaveBeenCalledTimes(2);
  finish({ ok: true, value: { ...running, status: 'completed', reportedMessage: { text: 'Checked the queue.', truncated: true } } });
  await fixture.whenStable();
  fixture.detectChanges();
  expect(document.querySelector('.agent-dialog .pinned-result')?.textContent).toContain('Last reported message · excerpt');
  fixture.componentInstance.close();
  fixture.detectChanges();
  vi.advanceTimersByTime(10_000);
  expect(agent).toHaveBeenCalledTimes(2);
  visible.mockRestore();
});

it("cancels obsolete child reads and rejects replies after navigation and closing", async () => {
  const pending = new Map<
    string,
    (result: BackendResult<SessionChatAgentPage>) => void
  >();
  const client = {
    agent: vi.fn(
      (_scope: string, input: SessionChatAgentRead) =>
        new Promise<BackendResult<SessionChatAgentPage>>((resolve) =>
          pending.set(input.agentId, resolve),
        ),
    ),
    cancel: vi.fn(),
  };
  TestBed.configureTestingModule({
    providers: [{ provide: SessionChatClient, useValue: client }],
  });
  const fixture = TestBed.createComponent(SessionAgentComponent);
  fixture.componentRef.setInput("selection", {
    scopeId: "scope",
    taskId: 1,
    sessionId: 2,
  });
  fixture.componentRef.setInput("agentId", "old");
  fixture.detectChanges();
  fixture.componentRef.setInput("agentId", "new");
  fixture.detectChanges();
  pending.get("old")!({ ok: true, value: page("old") });
  await Promise.resolve();
  expect(fixture.componentInstance.page()).toBeNull();
  expect(client.cancel).toHaveBeenCalledOnce();
  fixture.componentInstance.close();
  pending.get("new")!({ ok: true, value: page("new") });
  await Promise.resolve();
  expect(fixture.componentInstance.page()).toBeNull();
  expect(client.cancel).toHaveBeenCalledTimes(2);
});

it("keeps the task title primary and the nickname secondary when inspecting completed work", async () => {
  const client = {
    agent: vi.fn(async () => ({ ok: true as const, value: {
      ...page('child'), title: 'Review retry handling', agentName: 'James', role: 'reviewer', status: 'completed' as const,
    } })),
    cancel: vi.fn(),
  };
  TestBed.configureTestingModule({ providers: [{ provide: SessionChatClient, useValue: client }] });
  const fixture = TestBed.createComponent(SessionAgentComponent);
  fixture.componentRef.setInput('selection', { scopeId: 'scope', taskId: 1, sessionId: 2 });
  fixture.componentRef.setInput('agentId', 'child');
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  const heading = document.querySelector('.agent-dialog h2');
  expect(heading?.textContent).toContain('Review retry handling');
  expect(heading?.querySelector('.role')?.textContent?.trim()).toBe('James');
  expect(heading?.textContent).not.toContain('reviewer');
  expect(document.querySelector('.agent-dialog .facts')?.textContent).toContain('reviewer');
});

it("stitches transcript pages, preserves loaded content offline and has explicit refresh", async () => {
  const client = {
    agent: vi.fn(async (_scope: string, input: SessionChatAgentRead) => ({
      ok: true as const,
      value: {
        ...page("child"),
        before: input.before ? null : "earlier",
        message: input.before ? "Earlier messages" : "Latest messages",
      },
    })),
    cancel: vi.fn(),
  };
  TestBed.configureTestingModule({
    providers: [{ provide: SessionChatClient, useValue: client }],
  });
  const fixture = TestBed.createComponent(SessionAgentComponent);
  fixture.componentRef.setInput("selection", {
    scopeId: "scope",
    taskId: 1,
    sessionId: 2,
  });
  fixture.componentRef.setInput("agentId", "child");
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  fixture.componentInstance.earlier();
  fixture.detectChanges();
  await fixture.whenStable();
  expect(fixture.componentInstance.page()?.message).toBe("Earlier messages");
  expect(fixture.componentInstance.hasNewer()).toBe(false);
  fixture.componentRef.setInput("unreachable", true);
  fixture.detectChanges();
  expect(fixture.componentInstance.page()?.message).toBe("Earlier messages");
  expect(client.agent).toHaveBeenCalledTimes(2);
  fixture.componentRef.setInput("unreachable", false);
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.componentInstance.latest();
  fixture.detectChanges();
  await fixture.whenStable();
  expect(fixture.componentInstance.page()?.message).toBe("Latest messages");
  expect(fixture.componentInstance.hasNewer()).toBe(false);
});

it("shows the assignment once, pairs tool results with their calls and says where to answer", async () => {
  const item = (
    id: string,
    kind: SessionChatItem["kind"],
    text: string,
    extra: Partial<SessionChatItem> = {},
  ): SessionChatItem => ({
    id,
    kind,
    text,
    timestamp: "2026-11-11T10:00:00.000Z",
    toolId: null,
    toolName: null,
    toolKind: null,
    input: "",
    error: false,
    truncated: false,
    ...extra,
  });
  const client = {
    agent: vi.fn(async () => ({
      ok: true as const,
      value: {
        ...page("child"),
        status: "waiting" as const,
        availability: "available" as const,
        prompt: "Check the retry boundary.",
        items: [
          item("u", "user", "Check the retry boundary."),
          item("t", "tool_use", "", { toolId: "t", toolName: "Read", toolKind: "read", input: '{"file_path":"a.ts"}' }),
          item("r", "tool_result", "contents", { toolId: "t" }),
          item("a", "assistant", "The boundary is safe."),
          item("follow-up", "user", "Check the retry boundary."),
          item("split", "tool_use", "", { toolId: "split", toolKind: "bash", receipt: { id: "elsewhere", error: true, toolDetails: { revision: "a".repeat(64) } } }),
        ],
      },
    })),
    cancel: vi.fn(),
  };
  TestBed.configureTestingModule({
    providers: [{ provide: SessionChatClient, useValue: client }],
  });
  const fixture = TestBed.createComponent(SessionAgentComponent);
  fixture.componentRef.setInput("selection", { scopeId: "scope", taskId: 1, sessionId: 2 });
  fixture.componentRef.setInput("agentId", "child");
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  const dialog = document.querySelector<HTMLElement>(".agent-dialog")!;
  const entries = [...dialog.querySelectorAll<HTMLElement>(".entries > li")];
  expect(entries.map((entry) => entry.dataset["kind"])).toEqual(["tool_use", "assistant", "user", "tool_use"]);
  expect(entries[2]!.textContent).toContain("Check the retry boundary.");
  expect(entries[3]!.querySelector("ex-tool-step section.failed")).not.toBeNull();
  expect(entries[0]!.querySelector("ex-tool-step")?.textContent).toContain("a.ts");
  expect(dialog.querySelector(".assignment")?.textContent).toContain("Check the retry boundary.");
  expect(dialog.textContent).toContain("waiting on a decision in the parent conversation.");
  expect(dialog.querySelector("footer button")).toBeNull();
});

it.each([false, true])('keeps agent scrolling contiguous when the evicted tail grows = %s', async grows => {
  const row = (i: number): SessionChatItem => ({
    id: String(i), kind: 'assistant', text: `Message ${i}`, timestamp: '',
    toolId: null, toolName: null, toolKind: null, input: '', error: false, truncated: false,
  });
  const history = Array.from({ length: 4000 }, (_, i) => row(i));
  const client = {
    agent: vi.fn(async (_scope: string, input: SessionChatAgentRead) => {
      const end = Number(input.before ?? history.length), start = Math.max(0, end - 80);
      return { ok: true as const, value: { ...page('child'), items: history.slice(start, end), before: start ? String(start) : null } };
    }),
    cancel: vi.fn(),
  };
  TestBed.configureTestingModule({ providers: [{ provide: SessionChatClient, useValue: client }] });
  const fixture = TestBed.createComponent(SessionAgentComponent);
  fixture.componentRef.setInput('selection', { scopeId: 'scope', taskId: 1, sessionId: 2 });
  fixture.componentRef.setInput('agentId', 'child'); fixture.detectChanges(); await fixture.whenStable();
  const owner = fixture.componentInstance;
  for (let i = 0; i < 12; i++) {
    owner.earlier(); fixture.detectChanges(); await fixture.whenStable();
    const items = owner.page()!.items;
    expect(items.length).toBeLessThanOrEqual(320);
    expect(items.every((item, i) => !i || Number(item.id) === Number(items[i - 1]!.id) + 1)).toBe(true);
  }
  expect(owner.hasNewer()).toBe(true);
  if (grows) history.push(...Array.from({ length: 90 }, (_, i) => row(4000 + i)));
  while (owner.hasNewer()) { owner.later(); fixture.detectChanges(); await fixture.whenStable(); }
  const items = owner.page()!.items;
  expect(items.at(-1)?.id).toBe(String(history.length - 1));
  expect(items.every((item, i) => !i || Number(item.id) === Number(items[i - 1]!.id) + 1)).toBe(true);
  expect(owner.page()!.items.length).toBeLessThanOrEqual(320);
  // Renders up to 320 rows on each of ~24 page steps: ~6 s locally, over 15 s on a busy CI runner.
}, 30_000);


it("forwards shell copies and reports native command failures in delegated work", async () => {
  const call: SessionChatItem = { id: "shell", kind: "tool_use", text: "", timestamp: "", toolId: "shell", toolName: "Bash", toolKind: "bash", input: '{"command":"pnpm test"}', error: false, truncated: false };
  const client = {
    agent: vi.fn(async () => ({ ok: true as const, value: { ...page("child"), status: "completed" as const, availability: "available" as const, items: [call, { ...call, id: "result", kind: "tool_result" as const, text: "failure details", execution: { exitCode: 1 } }] } })),
    cancel: vi.fn(),
  };
  TestBed.configureTestingModule({ providers: [{ provide: SessionChatClient, useValue: client }] });
  const fixture = TestBed.createComponent(SessionAgentComponent);
  fixture.componentRef.setInput("selection", { scopeId: "scope", taskId: 1, sessionId: 2 });
  fixture.componentRef.setInput("agentId", "child");
  fixture.detectChanges(); await fixture.whenStable(); fixture.detectChanges();
  const dialog = document.querySelector<HTMLElement>(".agent-dialog")!;
  expect(dialog.querySelector("ex-tool-step section.failed")).not.toBeNull();
  dialog.querySelector<HTMLButtonElement>("ex-tool-step .head")!.click(); fixture.detectChanges();
  const copies: string[] = []; fixture.componentInstance.copyRequested.subscribe(text => copies.push(text));
  dialog.querySelector<HTMLButtonElement>('[aria-label="Copy captured output"]')!.click();
  expect(copies).toEqual(["failure details"]);
  fixture.componentRef.setInput("copiedCode", "failure details"); fixture.detectChanges();
  expect(dialog.querySelector('[aria-label="Output copied"]')).not.toBeNull();
  fixture.destroy();
});

it("renders typed runtime notices as rows and leaves untyped system text alone", async () => {
  const row = (id: string, kind: SessionChatItem["kind"], text: string, extra: Partial<SessionChatItem> = {}): SessionChatItem => ({
    id, kind, text, timestamp: "", toolId: null, toolName: null, toolKind: null, input: "", error: false, truncated: false, ...extra,
  });
  const client = {
    agent: vi.fn(async () => ({ ok: true as const, value: { ...page("child"), status: "completed" as const, availability: "available" as const, items: [
      row("s", "system", "Loaded skill review\n\nFrom .claude/skills", { notice: { kind: "skill", title: "Loaded skill review", tone: "info" } }),
      row("h", "error", "Hook failed\n\nexit 2", { notice: { kind: "hook", title: "Hook failed", tone: "danger" } }),
      row("old", "system", "Turn completed"),
    ] } })),
    cancel: vi.fn(),
  };
  TestBed.configureTestingModule({ providers: [{ provide: SessionChatClient, useValue: client }] });
  const fixture = TestBed.createComponent(SessionAgentComponent);
  fixture.componentRef.setInput("selection", { scopeId: "scope", taskId: 1, sessionId: 2 });
  fixture.componentRef.setInput("agentId", "child");
  fixture.detectChanges(); await fixture.whenStable(); fixture.detectChanges();
  const entries = [...document.querySelectorAll<HTMLElement>(".agent-dialog .entries > li")];
  expect(entries[0]!.querySelector("ex-tool-step")?.textContent).toContain("Loaded skill review");
  expect(entries[1]!.querySelector("ex-tool-step section")?.className).not.toBe("");
  expect(entries[1]!.querySelector("ex-tool-step")?.textContent).toContain("Hook failed");
  expect(entries[2]!.querySelector("p.system")?.textContent).toContain("Turn completed");
  fixture.destroy();
});

it("separates agent failure from load errors, explains a result-only page and steps between siblings", async () => {
  const items: SessionChatItem[] = [{ id: "final", kind: "assistant", assistantPhase: "final", text: "Found the race.",
    timestamp: "2026-11-24T02:00:00.000Z", toolId: null, toolName: null, toolKind: null, input: "", error: false, truncated: false }];
  const client = {
    agent: vi.fn(async (_scope: string, read: SessionChatAgentRead) => ({ ok: true as const, value: read.agentId === "failed"
      ? { ...page("failed"), status: "error" as const, availability: "available" as const, message: "", history: "partial" as const }
      : { ...page(read.agentId), title: "Map checkout", status: "completed" as const, availability: "available" as const, message: "", items } })),
    cancel: vi.fn(),
  };
  TestBed.configureTestingModule({ providers: [{ provide: SessionChatClient, useValue: client }] });
  const fixture = TestBed.createComponent(SessionAgentComponent);
  const stepped: string[] = [];
  fixture.componentInstance.stepped.subscribe(agent => stepped.push(agent.agentId));
  fixture.componentRef.setInput("selection", { scopeId: "scope", taskId: 1, sessionId: 2 });
  fixture.componentRef.setInput("agentId", "done");
  fixture.componentRef.setInput("provider", "codex");
  fixture.componentRef.setInput("siblings", [{ agentId: "done", title: "Map" }, { agentId: "failed", title: "Scan logs" }]);
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  const dialog = document.querySelector<HTMLElement>(".agent-dialog")!;
  expect(dialog.querySelector(".lineage")?.textContent).toContain("Codex subagent");
  expect(dialog.querySelector("h2")?.textContent).toContain("Map checkout");
  expect(dialog.querySelector(".empty h3")?.textContent).toContain("No other activity");
  expect(dialog.querySelector(".siblings .position")?.textContent).toContain("1 of 2");
  dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", altKey: true, bubbles: true }));
  dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", altKey: true, bubbles: true }));
  expect(stepped).toEqual(["failed"]);

  fixture.componentRef.setInput("agentId", "failed");
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  expect(dialog.querySelector(".banner.danger")?.textContent).toContain("Agent failed.");
  expect(dialog.querySelector('[role="alert"]')).toBeNull();
  expect(dialog.textContent).toContain("Partial history.");
});

it("inspects a delegated session through bounded scoped reads, rejects another target and hands back explicit navigation", async () => {
  const at = "2026-11-24T02:00:00.000Z";
  const row = (id: string, kind: SessionChatItem["kind"], text: string, extra: Partial<SessionChatItem> = {}): SessionChatItem =>
    ({ id, kind, text, timestamp: at, toolId: null, toolName: null, toolKind: null, input: "", error: false, truncated: false, ...extra });
  const parent = { sessionId: 2, taskId: 1, title: "Coordinate" };
  const items = [
    row("brief", "user", "Review the retry boundary.", { sender: { session: parent, purpose: "assignment" } }),
    row("final", "assistant", "Both requests share the claim. [Details](src/payments/retry-claims.ts)", { assistantPhase: "final" }),
  ];
  let sessionId = 7;
  const read = vi.fn(async (_scope: string, input: { taskId: number; sessionId: number; before?: string }) => ({ ok: true as const, value: {
    taskId: input.taskId, sessionId, cursor: "c", reset: false, items, events: [], before: null,
    state: { phase: "waiting", model: "GPT-6" },
  } }));
  const client = { agent: vi.fn(), read, cancel: vi.fn() };
  TestBed.configureTestingModule({ providers: [{ provide: SessionChatClient, useValue: client }] });
  const fixture = TestBed.createComponent(SessionAgentComponent);
  const navigation: string[] = [];
  fixture.componentInstance.navigated.subscribe(event => navigation.push(event.action + ":" + event.session.sessionId));
  const fileRequested = vi.fn();
  fixture.componentInstance.fileLinkRequested.subscribe(fileRequested);
  const session = { sessionId: 7, taskId: 1, title: "Review the retry boundary", selection: { provider: "codex", model: "GPT-6" } };
  fixture.componentRef.setInput("selection", { scopeId: "scope", taskId: 1, sessionId: 2 });
  fixture.componentRef.setInput("session", session);
  fixture.componentRef.setInput("agentId", "session:1:7");
  fixture.componentRef.setInput("parentTaskId", 1);
  fixture.componentRef.setInput("statusHint", "completed");
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  await new Promise(resolve => setTimeout(resolve));
  fixture.detectChanges();
  expect(client.agent).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledWith("scope", expect.objectContaining({ taskId: 1, sessionId: 7 }));
  const request = read.mock.calls[0]![1] as unknown as Record<string, unknown>;
  expect(request["summarizeCompleted"]).toBeUndefined();
  const dialog = document.querySelector<HTMLElement>(".agent-dialog")!;
  expect(dialog.querySelector("h2")?.textContent).toContain("Review the retry boundary");
  expect(dialog.querySelector(".lineage")?.textContent).toContain("Codex session started by the parent agent");
  expect(dialog.querySelector(".pinned-result")?.textContent).toContain("Both requests share the claim.");
  expect(dialog.querySelector(".assignment")?.textContent).toContain("Review the retry boundary.");
  expect(dialog.querySelector(".empty h3")?.textContent).toContain("No other activity");
  dialog.querySelector<HTMLButtonElement>(".open-session")!.click();
  expect(navigation).toEqual(["open:7"]);
  dialog.querySelector<HTMLButtonElement>(".pinned-result button.file")!.click();
  expect(fileRequested).toHaveBeenCalledOnce();

  fixture.componentRef.setInput("statusHint", "waiting");
  fixture.detectChanges();
  [...dialog.querySelectorAll<HTMLButtonElement>(".banner.attention button")].find(button => button.textContent?.includes("Open to answer"))!.click();
  expect(navigation).toEqual(["open:7", "answer:7"]);

  sessionId = 8;
  fixture.componentInstance.refresh();
  await new Promise(resolve => setTimeout(resolve));
  fixture.detectChanges();
  expect(dialog.querySelector('[role="alert"]')?.textContent).toContain("This session changed");

  sessionId = 7;
  fixture.componentRef.setInput("session", { ...session, taskId: 5 });
  fixture.componentRef.setInput("agentId", "session:5:7");
  fixture.componentRef.setInput("statusHint", "completed");
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(document.querySelector(".agent-dialog .pinned-result button.file")).not.toBeNull();
  });
  expect(read).toHaveBeenLastCalledWith("scope", expect.objectContaining({ taskId: 5, sessionId: 7 }));
  document.querySelector<HTMLButtonElement>(".agent-dialog .pinned-result button.file")!.click();
  fixture.detectChanges();
  expect(fileRequested).toHaveBeenCalledOnce();
  expect(dialog.textContent).toContain("Open the session to follow file links from another task.");
});
