import { Component, signal, viewChild } from "@angular/core";
import { TestBed, type ComponentFixture } from "@angular/core/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ComposerSubmission } from "../conversation.models";
import { ComposerComponent } from "./composer.component";

describe("Composer public interactions", () => {
  let fixture: ComponentFixture<ComposerComponent>;
  let sent: ComposerSubmission[];
  beforeEach(async () => {
    vi.stubGlobal("matchMedia", () => ({
      matches: true,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
    await TestBed.configureTestingModule({
      imports: [ComposerComponent],
    }).compileComponents();
    fixture = TestBed.createComponent(ComposerComponent);
    sent = [];
    fixture.componentInstance.submitted.subscribe((value) => sent.push(value));
    fixture.detectChanges();
  });
  function type(text: string): HTMLTextAreaElement {
    const textarea = fixture.nativeElement.querySelector("textarea");
    if (!(textarea instanceof HTMLTextAreaElement))
      throw new Error("Missing composer textarea");
    textarea.value = text;
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    fixture.detectChanges();
    return textarea;
  }
  it('filters a leading slash query and inserts the native token without sending or losing arguments', async () => {
    fixture.componentRef.setInput('slashScope', 'session:codex');
    fixture.componentRef.setInput('slashItems', [
      { label: '/review', token: '$review', kind: 'skill', description: 'Review changes' },
      { label: '/test', token: '$test', kind: 'skill', description: 'Run tests' },
    ]);
    fixture.detectChanges();
    const textarea = type('/rev existing arguments');
    textarea.focus();
    textarea.setSelectionRange(4, 4);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    fixture.detectChanges();
    await fixture.whenStable();
    expect(document.querySelector('[role=option]')?.textContent).toContain('/review');
    expect(document.querySelector('[role=option]')?.textContent).not.toContain('/test');
    press(textarea, { key: 'Tab' });
    expect(textarea.value).toBe('$review existing arguments');
    expect(textarea.selectionStart).toBe(8);
    expect(sent).toEqual([]);
    press(textarea);
    expect(sent[0]?.text).toBe('$review existing arguments');
  });

  it('dismisses the slash picker without changing the draft and keeps ordinary paths literal', () => {
    fixture.componentRef.setInput('slashScope', 'session:pi');
    fixture.detectChanges();
    const textarea = type('/skill:review');
    expect(fixture.componentInstance.slashOpen()).toBe(true);
    press(textarea, { key: 'Escape' });
    expect(fixture.componentInstance.slashOpen()).toBe(false);
    expect(textarea.value).toBe('/skill:review');
    type('/src/app.ts');
    expect(fixture.componentInstance.slashOpen()).toBe(false);
    type('Read /src');
    expect(fixture.componentInstance.slashOpen()).toBe(false);
  });
  function press(
    textarea: HTMLTextAreaElement,
    options: KeyboardEventInit = {},
  ): void {
    textarea.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
        ...options,
      }),
    );
    fixture.detectChanges();
  }
  it("names a labelled action on the icon-only Send when its label is hidden", () => {
    fixture.componentRef.setInput("submitLabel", "Start task");
    fixture.detectChanges();
    const send = fixture.nativeElement.querySelector(".send") as HTMLButtonElement;
    expect(send.classList.contains("labelled")).toBe(true);
    fixture.componentRef.setInput("submitLabelVisible", false);
    fixture.detectChanges();
    expect(send.classList.contains("labelled")).toBe(false);
    expect(send.textContent?.trim()).toBe("");
    expect(send.getAttribute("aria-label")).toBe("Start task (Enter)");
    expect(send.title).toBe("Start task · ↵");
  });
  it("ties an ephemeral origin only to a direct send and keeps the input focused", () => {
    const textarea = type("Fly from here");
    press(textarea);
    expect(sent[0]?.sendOrigin?.at).toBeGreaterThan(0);
    expect(document.activeElement).toBe(textarea);
    fixture.componentRef.setInput("running", true);
    fixture.detectChanges();
    press(type("Wait for later"));
    press(type("Steer now"), { altKey: true });
    expect(sent[1]?.sendOrigin).toBeUndefined();
    expect(sent[2]?.sendOrigin).toBeUndefined();
  });
  it("keeps the ordinary editor offline and explicitly queues through the keyboard", () => {
    fixture.componentRef.setInput("waitingFor", "dev-box");
    fixture.componentRef.setInput("placeholder", "Message the agent…");
    fixture.detectChanges();
    const root: HTMLElement = fixture.nativeElement;
    const send = root.querySelector<HTMLButtonElement>("button.send")!;
    const statuses = root.querySelectorAll(".offline-chip [role=status]");
    expect(statuses).toHaveLength(1);
    expect(statuses[0]?.textContent).toContain("dev-box is offline");
    expect(root.querySelector(".offline-chip button")?.textContent?.trim()).toBe("Reconnect");
    expect(send.disabled).toBe(true);
    const textarea = type("Send when connected");
    expect(textarea.placeholder).toBe("Message the agent…");
    expect(send.textContent?.trim()).toBe("Queue");
    expect(send.disabled).toBe(false);
    press(textarea, { altKey: true });
    expect(sent).toEqual([expect.objectContaining({ intent: "queue", text: "Send when connected" })]);
  });
  it("allows ready attachments without text and blocks unfinished uploads", () => {
    fixture.componentRef.setInput('attachmentsEnabled', true);
    fixture.componentRef.setInput('attachments', [{ id: 'file', path: '/file', name: 'clip.webm', kind: 'video', status: 'uploading' }]);
    fixture.detectChanges();
    press(type(''));
    expect(sent).toEqual([]);
    fixture.componentRef.setInput('attachments', [{ id: 'file', path: '/file', name: 'clip.webm', kind: 'video', status: 'ready' }]);
    fixture.detectChanges();
    press(type(''));
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toBe('');
  });
  it("sends, queues and steers with the correct intent and clears accepted drafts", () => {
    press(type("  Explain the retry policy  "));
    expect(sent[0]?.intent).toBe("send");
    expect(sent[0]?.text).toBe("Explain the retry policy");
    expect(fixture.componentInstance.draft()).toBe("");
    fixture.componentRef.setInput("running", true);
    fixture.detectChanges();
    press(type("Add tests"));
    press(type("Use a bounded delay"), { altKey: true });
    expect(sent.map((value) => value.intent)).toEqual([
      "send",
      "queue",
      "steer",
    ]);
  });
  it("queues Alt Enter follow-ups when the harness only accepts queued messages", () => {
    fixture.componentRef.setInput("running", true);
    fixture.componentRef.setInput("steeringEnabled", false);
    fixture.detectChanges();
    press(type("Follow up after this turn"), { altKey: true });
    expect(sent.map((value) => value.intent)).toEqual(["queue"]);
    expect(fixture.nativeElement.querySelector("button.send").title).toBe("Queue · ↵");
  });
  it("keeps newlines and IME composition local, and prevents empty or disabled sends", () => {
    press(type("line one"), { shiftKey: true });
    press(type("composing"), { isComposing: true });
    press(type("  "));
    fixture.componentRef.setInput("disabled", true);
    fixture.detectChanges();
    press(type("cannot send"));
    expect(sent).toEqual([]);
  });
  it("toggles mode without moving focus and requests stop only while running", () => {
    const modes: string[] = [];
    let stopped = 0;
    fixture.componentInstance.modeChanged.subscribe((mode) => modes.push(mode));
    fixture.componentInstance.stop.subscribe(() => stopped++);
    const textarea = type("");
    textarea.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Tab",
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    textarea.dispatchEvent(
      new KeyboardEvent("keydown", { key: ".", metaKey: true, bubbles: true }),
    );
    expect(modes).toEqual(["plan"]);
    expect(stopped).toBe(0);
    fixture.componentRef.setInput("running", true);
    fixture.detectChanges();
    textarea.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: ".",
        metaKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(stopped).toBe(1);
  });
  it("hands focus from tools to the composer before inserting a mention at the caret", async () => {
    fixture.componentRef.setInput("mentionItems", [
      { id: "retry", kind: "file", label: "retry.ts" },
    ]);
    const textarea = type("Review then test");
    textarea.setSelectionRange(7, 7);
    const tools = fixture.nativeElement.querySelector(
      'button[aria-label="Attachments and tools"]',
    );
    if (!(tools instanceof HTMLButtonElement)) throw new Error("Missing tools");
    tools.focus();
    tools.click();
    fixture.detectChanges();
    await fixture.whenStable();
    const menuButtons = Array.from(document.querySelectorAll("button"));
    const mention = menuButtons.find((button) =>
      button.textContent?.includes("Mention a session, task or file"),
    );
    if (!mention) throw new Error("Missing mention action");
    mention.focus();
    mention.click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(document.activeElement).toBe(textarea);
    expect(
      document.querySelector('section[aria-label="Attachments and tools"]'),
    ).toBeNull();
    expect(document.querySelector('[role="listbox"]')).not.toBeNull();
    press(textarea);
    expect(fixture.componentInstance.draft()).toBe(
      "Review @retry.ts then test",
    );
    expect(textarea.selectionStart).toBe("Review @retry.ts ".length);
    expect(sent).toEqual([]);
  });
  it("resets the active mention when filtering and exposes it to assistive technology", () => {
    fixture.componentRef.setInput("mentionItems", [
      { id: "retry", kind: "file", label: "retry.ts" },
      { id: "tests", kind: "file", label: "retry.spec.ts" },
    ]);
    const textarea = type("@");
    press(textarea, { key: "ArrowDown" });
    expect(
      document.querySelector('[role="option"][aria-selected="true"]')
        ?.textContent,
    ).toContain("retry.spec.ts");
    type("@retry.ts");
    const selected = document.querySelector(
      '[role="option"][aria-selected="true"]',
    );
    expect(selected?.textContent).toContain("retry.ts");
    expect(textarea.getAttribute("aria-activedescendant")).toBe(selected?.id);
    press(textarea);
    expect(fixture.componentInstance.draft()).toBe("@retry.ts ");
  });
});

@Component({
  imports: [ComposerComponent],
  template: `<ex-composer [draft]="draft()" (draftChange)="draft.set($event)" [clearOnSubmit]="false" (submitted)="reject($event)" />`,
})
class ControlledComposer {
  readonly draft = signal('Retain this message');
  readonly composer = viewChild(ComposerComponent);
  reject(submission: ComposerSubmission): void {
    this.draft.set('');
    this.draft.set(submission.text);
  }
}
describe('controlled composer delivery', () => {
  it('lets the owner restore a rejected message without a child reset overtaking it', async () => {
    const fixture = TestBed.createComponent(ControlledComposer);
    fixture.detectChanges(); await fixture.whenStable();
    fixture.componentInstance.composer()?.send();
    fixture.detectChanges(); await fixture.whenStable();
    expect(fixture.componentInstance.draft()).toBe('Retain this message');
    expect((fixture.nativeElement as HTMLElement).querySelector('textarea')?.value).toBe('Retain this message');
    fixture.destroy();
  });
});
