import { TestBed } from "@angular/core/testing";
import { WorkspaceComponent } from "./workspace.component";

describe("Connect workspace selection", () => {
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
});
