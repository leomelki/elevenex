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
});
