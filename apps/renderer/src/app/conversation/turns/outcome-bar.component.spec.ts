import { TestBed } from "@angular/core/testing";
import { describe, expect, it, vi } from "vitest";
import { changedFileLabel } from "./changed-file-label";
import { OutcomeBarComponent } from "./outcome-bar.component";

const text = (element: Element | null | undefined) => element?.textContent?.replace(/\s+/g, " ").trim();

describe("changed file labels", () => {
  it("keeps relative folders and elides absolute or deep ones to their leaf folders", () => {
    expect(changedFileLabel("README.md")).toEqual({ name: "README.md", folder: "" });
    expect(changedFileLabel("src/payments/retry.ts")).toEqual({ name: "retry.ts", folder: "src/payments" });
    expect(changedFileLabel("apps/renderer/src/app/main.ts")).toEqual({ name: "main.ts", folder: "…/renderer/src/app" });
    expect(changedFileLabel("C:\\Users\\dev\\repo\\apps\\backend\\src\\service.ts"))
      .toEqual({ name: "service.ts", folder: "…/apps/backend/src" });
    expect(changedFileLabel("/home/dev/service.ts")).toEqual({ name: "service.ts", folder: "…/home/dev" });
    expect(changedFileLabel("C:\\service.ts")).toEqual({ name: "service.ts", folder: "" });
  });
});

describe("outcome bar", () => {
  const files = [
    { path: "C:\\repo\\apps\\backend\\src\\codex-runtime\\runtime.ts", add: 17, del: 8 },
    { path: "src/work.ts", add: 4, del: 3, status: "M" as const },
    { path: "src/work.spec.ts", add: 37, status: "A" as const },
    { path: "docs/notes.md", add: 1 },
  ];

  it("summarizes the full list, shows the first rows and routes files, overflow and Review", () => {
    const fixture = TestBed.createComponent(OutcomeBarComponent);
    fixture.componentRef.setInput("files", files);
    fixture.detectChanges();
    const host: HTMLElement = fixture.nativeElement;
    const opened = vi.fn(), reviewed = vi.fn();
    fixture.componentInstance.openFile.subscribe(opened);
    fixture.componentInstance.review.subscribe(reviewed);

    expect(text(host.querySelector(".title"))).toBe("4 files changed");
    expect(text(host.querySelector(".totals"))).toBe("+59−11");
    const rows = host.querySelectorAll<HTMLButtonElement>("ex-file-chip button");
    expect(rows).toHaveLength(3);
    expect(text(rows[0]!.querySelector(".name"))).toBe("runtime.ts");
    expect(text(rows[0]!.querySelector(".folder"))).toBe("…/backend/src/codex-runtime");
    expect(rows[0]!.title).toBe(files[0]!.path);
    expect(rows[2]!.getAttribute("aria-label")).toBe("Added src/work.spec.ts, 37 added");

    rows[1]!.click();
    expect(opened).toHaveBeenCalledWith("src/work.ts");
    const more = host.querySelector<HTMLButtonElement>("button.more")!;
    expect(text(more)).toBe("1 more file");
    more.click();
    host.querySelector<HTMLButtonElement>("button.action")!.click();
    expect(reviewed).toHaveBeenCalledTimes(2);
  });

  it("only shows line totals the owner supplied for a partial window", () => {
    const fixture = TestBed.createComponent(OutcomeBarComponent);
    fixture.componentRef.setInput("files", files.slice(0, 2));
    fixture.componentRef.setInput("filesTotal", 40);
    fixture.componentRef.setInput("action", "");
    fixture.detectChanges();
    const host: HTMLElement = fixture.nativeElement;
    expect(text(host.querySelector(".title"))).toBe("40 files changed");
    expect(host.querySelector(".totals")).toBeNull();
    expect(host.querySelector("button.action")).toBeNull();
    expect(text(host.querySelector("button.more"))).toBe("38 more files");

    fixture.componentRef.setInput("diff", { add: 900, del: 120 });
    fixture.detectChanges();
    expect(text(host.querySelector(".totals"))).toBe("+900−120");
  });

  it("renders nothing for a turn that changed nothing", () => {
    const fixture = TestBed.createComponent(OutcomeBarComponent);
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).children).toHaveLength(0);
  });
});
