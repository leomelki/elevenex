import { TestBed } from "@angular/core/testing";
import { WorkspaceComponent } from "./workspace.component";

describe("Connect workspace", () => {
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
