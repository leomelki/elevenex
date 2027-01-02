import { ChangeDetectionStrategy, Component, signal } from "@angular/core";
import type { SessionChatSlashItem } from '@elevenex/shared';
import {
  AgentPickerComponent,
  ApprovalCardComponent,
  ChatComponent,
  ComposerComponent,
  ComposerQueueComponent,
  FileChipComponent,
  MarkdownComponent,
  MentionComponent,
  MentionMenuComponent,
  ModeToggleComponent,
  NowLineComponent,
  OutcomeBarComponent,
  PermissionPickerComponent,
  PlanCardComponent,
  PresetCardComponent,
  PresetPickerComponent,
  QuestionCardComponent,
  SessionStartComponent,
  SideThreadComponent,
  ThinkingBlockComponent,
  ToolStepComponent,
  ToolsMenuComponent,
  TurnComponent,
  TurnNavComponent,
  WorkTimelineComponent,
  StreamTextComponent,
  MessageComponent,
  type AgentConfig,
  type AgentHarness,
  type ApprovalStatus,
  type ChatExchange,
  type ComposerSubmission,
  type ConversationMention,
  type ConversationMode,
  type McpServer,
  type QuestionAnswers,
  type WorkStep,
  type TurnNavigationItem,
  type MarkdownAsset,
} from "../src/app/conversation";
import { ButtonComponent, KeysPipe } from "../src/app/ui";
import { previewChatImage } from "./session-chat-media-fixture";
@Component({
  selector: "ex-conversation-demo",
  imports: [
    KeysPipe,
    ButtonComponent,
    AgentPickerComponent,
    ApprovalCardComponent,
    ChatComponent,
    ComposerComponent,
    ComposerQueueComponent,
    FileChipComponent,
    MarkdownComponent,
    MentionComponent,
    MentionMenuComponent,
    ModeToggleComponent,
    NowLineComponent,
    OutcomeBarComponent,
    PermissionPickerComponent,
    PlanCardComponent,
    PresetCardComponent,
    PresetPickerComponent,
    QuestionCardComponent,
    SessionStartComponent,
    SideThreadComponent,
    ThinkingBlockComponent,
    ToolStepComponent,
    ToolsMenuComponent,
    TurnComponent,
    TurnNavComponent,
    WorkTimelineComponent,
    StreamTextComponent,
    MessageComponent,
  ],
  templateUrl: "./conversation-demo.component.html",
  styleUrl: "./conversation-demo.component.css",
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ConversationDemoComponent {
  readonly slashItems: readonly SessionChatSlashItem[] = [
    { label: '/review-changes', token: '$review-changes', kind: 'skill', description: 'Review the current changes and identify regressions.' },
    { label: '/write-tests', token: '$write-tests', kind: 'skill', description: 'Add focused tests for the changed behavior.' },
    { label: '/compact', token: '/compact', kind: 'command', description: 'Summarize conversation context.' },
  ];
  readonly mediaPhase = signal<'loading' | 'partial' | 'ready' | 'error'>('loading');
  readonly resolveAsyncMedia = (path: string): MarkdownAsset => {
    const phase = this.mediaPhase();
    if (path.endsWith('.webm')) return { kind: 'video', src: '', w: 0, h: 0,
      loading: phase !== 'error', error: phase === 'error' ? 'Recording unavailable' : undefined };
    if (phase === 'error') return { kind: 'image', src: '', w: 0, h: 0, error: 'Image unavailable' };
    if (phase === 'loading' || phase === 'partial' && !path.includes('two'))
      return { kind: 'image', src: '', w: 0, h: 0, loading: true };
    return { kind: 'image', src: previewChatImage(800, 1400), w: 800, h: 1400 };
  };
  readonly imageShape = signal<"landscape" | "portrait" | "small" | "transparent">("landscape");
  private readonly previewImages = {
    landscape: { kind: "image" as const, src: previewChatImage(1600, 900), w: 1600, h: 900 },
    portrait: { kind: "image" as const, src: previewChatImage(800, 1400), w: 800, h: 1400 },
    small: { kind: "image" as const, src: previewChatImage(240, 135), w: 240, h: 135 },
    transparent: { kind: "image" as const, src: previewChatImage(320, 180, true), w: 320, h: 180 },
  };
  readonly resolvePreviewImage = () => this.previewImages[this.imageShape()];
  readonly navigationTurns = signal<readonly TurnNavigationItem[]>([]);
  readonly navigationActive = signal("navigation-500");
  navigationSize(count: number): void {
    this.navigationTurns.set(Array.from({ length: count }, (_, index) => ({
      id: `navigation-${index}`,
      label: `Investigate conversation message ${index + 1}`,
      state: index % 7 === 1 ? "changes" : index % 11 === 2 ? "attention" : index === count - 1 ? "live" : undefined,
    })));
    this.navigationActive.set(`navigation-${Math.floor(count / 2)}`);
  }
  constructor() { this.navigationSize(1000); }
  readonly mode = signal<ConversationMode>("code");
  readonly permission = signal<string>("edits");
  readonly agent = signal<AgentConfig>({
    preset: "Thorough",
    mark: "CX",
    harness: "codex",
    model: "GPT-5",
    thinking: "High",
    context: 0.42,
  });
  readonly presets: readonly AgentConfig[] = [
    this.agent(),
    {
      preset: "Quick pass",
      mark: "CX",
      harness: "codex",
      model: "GPT-5",
      thinking: "Low",
      fast: true,
    },
    {
      preset: "Explore",
      mark: "CL",
      harness: "claude",
      model: "Sonnet",
      thinking: "Medium",
    },
    {
      preset: "Gemini review",
      mark: "An",
      harness: "antigravity",
      harnessLabel: "Antigravity",
      model: "Gemini",
      thinking: "High",
    },
  ];
  readonly harnesses: readonly AgentHarness[] = [
    {
      id: "codex",
      label: "Codex",
      mark: "CX",
      models: [
        {
          id: "GPT-5",
          label: "GPT-5",
          thinking: ["Off", "Low", "Medium", "High"],
        },
      ],
    },
  ];
  readonly servers: readonly McpServer[] = [
    { id: "docs", name: "Documentation", tools: 8, on: true },
    { id: "github", name: "GitHub", tools: 12, on: true },
    {
      id: "browser",
      name: "Browser",
      error: "Reconnect to use browser tools",
      on: false,
    },
  ];
  readonly mentions: readonly ConversationMention[] = [
    {
      id: "session-1",
      kind: "session",
      label: "Retry policy",
      status: "done",
      meta: "Elevenex · 12 minutes ago",
    },
    {
      id: "task-42",
      kind: "task",
      label: "Rate-limit refunds",
      meta: "Elevenex · active",
    },
    {
      id: "file-1",
      kind: "file",
      label: "retry.ts",
      meta: "src/payments/retry.ts",
    },
  ];
  readonly files = [
    { path: "src/payments/retry.ts", add: 42, del: 8, status: "M" as const },
    {
      path: "src/payments/retry.spec.ts",
      add: 68,
      del: 2,
      status: "M" as const,
    },
    { path: "docs/refunds.md", add: 12, status: "A" as const },
  ];
  /** Provider tool fallbacks can report absolute Windows paths. */
  readonly absoluteFiles = [
    { path: "C:\\Users\\dev\\git\\.worktrees\\elevenex\\elevenex-1\\apps\\backend\\src\\codex-runtime\\codex-runtime.service.ts", add: 17, del: 8 },
    { path: "C:\\Users\\dev\\git\\.worktrees\\elevenex\\elevenex-1\\apps\\backend\\src\\desktop-workspace\\desktop-chat-work.ts", add: 4, del: 3 },
    { path: "C:\\Users\\dev\\git\\.worktrees\\elevenex\\elevenex-1\\apps\\backend\\src\\codex-runtime\\codex-runtime.service.spec.ts", add: 37, status: "A" as const },
  ];
  readonly steps: readonly WorkStep[] = [
    {
      id: "say",
      kind: "say",
      text: "I’ll trace the retry path, then check the existing tests before changing the behavior.",
    },
    {
      id: "read-1",
      kind: "read",
      detail: "src/payments/retry.ts",
      status: "done",
    },
    {
      id: "read-2",
      kind: "read",
      detail: "src/payments/refunds.ts",
      status: "done",
    },
    { id: "search", kind: "search", detail: "Retry-After", status: "done" },
    {
      id: "thought",
      kind: "think",
      title: "Respecting the server’s retry window",
      text: "A bounded delay keeps retries useful while ensuring the server has time to recover.",
      duration: 9,
      status: "done",
    },
    {
      id: "edit",
      kind: "edit",
      detail: "src/payments/retry.ts",
      status: "done",
      hunk: [
        "- const delay = 1000;",
        "+ const delay = boundedRetryAfter(response);",
      ],
    },
    {
      id: "test",
      kind: "test",
      detail: "pnpm test payments",
      result: "200/200 passed",
      status: "done",
      duration: 12,
      output: "200 tests passed in 12s",
    },
  ];
  readonly liveStep: WorkStep = {
    id: "live",
    kind: "test",
    detail: "pnpm test payments",
    status: "running",
    meta: "143 / 200",
    elapsed: 4,
    progress: 0.715,
  };
  readonly exchanges = signal<readonly ChatExchange[]>([
    {
      id: "demo-1",
      prompt:
        "Can you make refund retries respect Retry-After without delaying successful requests?",
      time: "10:42",
      author: "Codex",
      harness: "codex",
      mark: "CX",
      status: "done",
      steps: this.steps,
      answer:
        "Refund retries now respect the server’s `Retry-After` header, with a bounded backoff when the header is missing. Successful requests return immediately.\n\n- Added coverage for dates and delay values.\n- Kept the existing cancellation behavior.\n\nAll **200 tests passed**.",
      duration: 252,
      files: this.files,
    },
    {
      id: "demo-2",
      prompt: "What happens when the header is invalid?",
      time: "10:47",
      author: "Codex",
      harness: "codex",
      mark: "CX",
      status: "done",
      steps: [],
      answer:
        "An invalid header falls back to the existing exponential backoff. The delay is clamped to the configured maximum, so malformed values cannot pause the queue indefinitely.",
      duration: 8,
    },
    {
      id: "demo-3",
      prompt: "Add a regression test for a past date too.",
      time: "10:48",
      author: "Codex",
      harness: "codex",
      mark: "CX",
      status: "live",
      steps: [...this.steps.slice(0, 3), this.liveStep],
      answer:
        "The new test covers an expired HTTP date and confirms that the retry proceeds",
      elapsed: 19,
    },
  ]);
  readonly approval = signal<ApprovalStatus>("pending");
  readonly answers = signal<QuestionAnswers | undefined>(undefined);
  readonly selectedPreset = signal("Thorough");
  readonly running = signal(false);
  readonly queue = signal([
    { id: "queued-1", text: "Please document the fallback behavior too." },
  ]);
  readonly lastAction = signal("");
  readonly richMarkdown =
    "# A predictable retry policy\n\nThe **server’s guidance** wins. Invalid values use a *bounded fallback*, and ~~unlimited waits~~ are gone. See [the implementation](src/payments/retry.ts) or [HTTP semantics](https://www.rfc-editor.org/rfc/rfc9110).\n\n> [!TIP]\n> Keep cancellation connected to the caller.\n\n1. Read the header.\n2. Clamp the delay.\n   - Preserve abort signals.\n   - Keep successful requests fast.\n\n- [x] Date headers\n- [x] Numeric headers\n- [ ] Production observation\n\n| Input | Behavior |\n| --- | --- |\n| `5` | Wait 5 seconds |\n| Past date | Retry now |\n\n```ts\nconst delay = Math.max(0, Math.min(maxDelay, retryAfter));\nawait sleep(delay, { signal });\n```\n\n---\n\n![A report](report.html)";
  readonly questions = [
    {
      id: "policy",
      header: "Retry policy",
      question: "How should we handle a missing Retry-After header?",
      options: [
        {
          label: "Use bounded backoff",
          detail: "Keep the existing behavior with a maximum delay.",
          recommended: true,
        },
        {
          label: "Retry immediately",
          detail: "Useful only for safe internal requests.",
        },
      ],
    },
    {
      id: "coverage",
      header: "Coverage",
      question: "Which cases should the test cover?",
      kind: "multi" as const,
      options: [
        { label: "Past HTTP date" },
        { label: "Invalid value" },
        { label: "Cancellation" },
      ],
    },
  ];
  submitted(value: ComposerSubmission): void {
    this.lastAction.set(`${value.intent}: ${value.text}`);
    if (value.intent === "queue") {
      this.queue.update((items) => [
        ...items,
        { id: `queued-${items.length + 1}`, text: value.text },
      ]);
    } else {
      this.exchanges.update(items => [...items, {
        id: `sent-${items.length}`, prompt: value.text, sendOrigin: value.sendOrigin,
        isNew: true, status: "live", steps: [], answer: "",
        harness: this.agent().harness, mark: this.agent().mark,
      }]);
    }
  }
}
