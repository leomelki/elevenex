import { TestBed } from "@angular/core/testing";
import { WorkspaceComponent } from "./workspace.component";

describe("Connect workspace", () => {
  // CDK's breakpoint observer still calls the legacy MediaQueryList API.
  beforeEach(() => {
    vi.stubGlobal("matchMedia", () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    }));
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    vi.unstubAllGlobals();
  });

  it("wakes a scheduled read on reconnect and stops listening on exit", async () => {
    const fixture = TestBed.createComponent(WorkspaceComponent);
    const view = fixture.componentInstance;
    const stop = vi.fn();
    let notify!: (connected: boolean) => void;
    const request = vi
      .fn()
      .mockRejectedValueOnce(Error("offline"))
      .mockResolvedValue({
        items: [{ id: 7, name: "Project" }],
        nextCursor: null,
      });
    fixture.componentRef.setInput("name", "Test");
    fixture.componentRef.setInput("link", {
      request,
      close: vi.fn(),
      onState: (listener: typeof notify) => {
        notify = listener;
        return stop;
      },
    });
    fixture.detectChanges();
    await Promise.resolve();
    notify(false);
    expect(view.reconnecting()).toBe(true);
    notify(true);
    await fixture.whenStable();
    expect(view.rows()[0]?.name).toBe("Project");
    expect(request).toHaveBeenCalledTimes(2);
    fixture.destroy();
    expect(stop).toHaveBeenCalledOnce();
  });

  it("uses project, task and session IDs and closes the link when leaving", async () => {
    const fixture = TestBed.createComponent(WorkspaceComponent);
    const request = vi.fn(async () => ({ items: [], nextCursor: null }));
    const close = vi.fn();
    fixture.componentRef.setInput("name", "Studio");
    fixture.componentRef.setInput("link", { request, close });
    fixture.detectChanges();
    await fixture.whenStable();
    const workspace = fixture.componentInstance;
    expect(request).toHaveBeenLastCalledWith({ op: "projects" });
    workspace.enter({ id: 42, name: "Project" });
    await Promise.resolve();
    expect(request).toHaveBeenLastCalledWith({ op: "tasks", project: 42 });
    workspace.enter({ id: 17, name: "Task" });
    await Promise.resolve();
    expect(request).toHaveBeenLastCalledWith({ op: "sessions", task: 17 });
    workspace.enter({ id: 5, name: "Session" });
    expect(request).toHaveBeenLastCalledWith({
      op: "chat",
      task: 17,
      session: 5,
    });
    fixture.destroy();
    expect(close).toHaveBeenCalledOnce();
  });

  it("keeps prompts responsive during a held read and never resends an uncertain delivery", async () => {
    const fixture = TestBed.createComponent(WorkspaceComponent);
    const view = fixture.componentInstance;
    const chat = {
      taskId: 2,
      sessionId: 3,
      items: [],
      events: [],
      reset: true,
      cursor: "a",
      before: null,
    };
    const request = vi.fn(async ({ op }: { op: string }) => {
      if (op === "send") throw Error("offline");
      if (op === "chat") return chat;
      return { items: [{ id: 1, name: "Project" }], nextCursor: null };
    });
    let finish!: (value: unknown) => void;
    const observer = {
      request: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
      close: vi.fn(),
    };
    const close = vi.fn();
    fixture.componentRef.setInput("name", "Test");
    fixture.componentRef.setInput("link", {
      request,
      observer: () => observer,
      close,
    });
    fixture.detectChanges();
    await fixture.whenStable();
    view.navigate([
      { id: 1, name: "Project" },
      { id: 2, name: "Task" },
      { id: 3, name: "Chat" },
    ]);
    await Promise.resolve();
    const held = view.read(undefined, true);
    view.draft.set("Hello");
    await view.send();
    expect(observer.close).toHaveBeenCalledOnce();
    finish({ ...chat, items: [{ id: "old", kind: "user", text: "stale" }] });
    await held;
    expect(view.messages()).toEqual([]);
    expect(view.draft()).toBe("Hello");
    expect(view.warning()).toContain("uncertain");
    expect(
      request.mock.calls.filter(([input]) => input.op === "send"),
    ).toHaveLength(1);
    fixture.destroy();
    expect(close).toHaveBeenCalledOnce();
  });
  it("uses the receipt after a lost acknowledgement and never sends again on its own", async () => {
    const fixture = TestBed.createComponent(WorkspaceComponent);
    const view = fixture.componentInstance;
    const chat = {
      taskId: 2,
      sessionId: 3,
      items: [],
      events: [],
      reset: true,
      cursor: "a",
      before: null,
    };
    const request = vi.fn(
      async (op: import("@elevenex/shared").ConnectOperation) => {
        if (op.op === "send") throw Error("ack lost");
        if (op.op === "delivery")
          return {
            taskId: 2,
            sessionId: 3,
            deliveryId: op.deliveryId,
            status: "accepted",
          };
        return op.op === "chat" ? chat : { items: [], nextCursor: null };
      },
    );
    fixture.componentRef.setInput("name", "Test");
    fixture.componentRef.setInput("link", {
      request,
      receipts: true,
      close: vi.fn(),
    });
    fixture.detectChanges();
    await fixture.whenStable();
    view.navigate([
      { id: 1, name: "P" },
      { id: 2, name: "T" },
      { id: 3, name: "S" },
    ]);
    await Promise.resolve();
    view.draft.set("Run this once");
    await view.send();
    const sent = request.mock.calls.filter(([op]) => op.op === "send");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.[0]).toMatchObject({ deliveryId: expect.any(String) });
    expect(request).toHaveBeenLastCalledWith({
      op: "delivery",
      task: 2,
      session: 3,
      deliveryId: expect.any(String),
    });
    expect(view.draft()).toBe("");
    expect(view.warning()).toBe("");
    fixture.destroy();
  });

  it("keeps a failed draft per session and reuses its delivery ID only on explicit retry", async () => {
    const fixture = TestBed.createComponent(WorkspaceComponent);
    const view = fixture.componentInstance;
    const path = [
      { id: 1, name: "P" },
      { id: 2, name: "T" },
      { id: 3, name: "S" },
    ];
    const sent: string[] = [];
    const request = vi.fn(
      async (op: import("@elevenex/shared").ConnectOperation) => {
        if (op.op === "send") {
          sent.push(op.deliveryId ?? "");
          throw Error("offline");
        }
        if (op.op === "delivery")
          return {
            taskId: 2,
            sessionId: 4,
            deliveryId: op.deliveryId,
            status: "accepted",
          };
        return op.op === "chat"
          ? {
              taskId: 2,
              sessionId: op.session,
              items: [],
              events: [],
              reset: true,
              cursor: "a",
              before: null,
            }
          : { items: [], nextCursor: null };
      },
    );
    fixture.componentRef.setInput("name", "Test");
    fixture.componentRef.setInput("link", {
      request,
      receipts: true,
      close: vi.fn(),
    });
    fixture.detectChanges();
    await fixture.whenStable();
    view.navigate(path);
    await Promise.resolve();
    view.draft.set("Keep me");
    await view.send();
    view.navigate([...path.slice(0, 2), { id: 4, name: "Other" }]);
    await Promise.resolve();
    expect(view.draft()).toBe("");
    view.navigate(path);
    await fixture.whenStable();
    expect(view.draft()).toBe("Keep me");
    expect(sent).toHaveLength(1);
    await view.send();
    expect(sent).toHaveLength(2);
    expect(sent[0]).toBeTruthy();
    expect(sent[0]).toBe(sent[1]);
    fixture.destroy();
  });
});
