# Leads (orchestrator agents): final product model and implementation plan

Status: **opt-in implementation**. See the [current workflow and supported engine capabilities](../apps/backend/src/orchestrators/README.md). This document supersedes the earlier draft of this plan. It merges
that draft with two audits of the design (gallery v16 and the `/leads` study), and it settles each
point where they disagreed. When this plan conflicts with the brand book's Leads section, the
component specifications or the `/leads` study, **this plan wins**. Phase 0 brings those documents
into line before any production code is written.

Naming: the interface says **Lead**. Code, APIs and database tables say **orchestrator**. This
document uses *lead* for the product and `orchestrator` for identifiers.

Read first: the root `AGENTS.md`, `docs/backend-client-architecture.md`,
`apps/backend/src/config/README.md#git-versions-and-performance`, `apps/renderer/README.md`,
`apps/renderer/src/app/tasks/README.md` and `docs/design-system/project/README.md` (Status, Motion,
Leads).

---

## 1. Goal

One person runs many goals at once (10 to 40), thinking at the level of the goal rather than holding
every agent's context:

- You start a **lead** and give it a goal. It plans the work, starts **tasks** (each a branch, a
  workspace and an agent), watches them, and answers their questions when the goal, the repository
  or its rules settle them.
- It brings you only the **decisions** that are yours. Each one has a **brief** you can read in
  under a minute.
- You see every goal's state in one line, steer a lead by talking to it, and clear one queue of
  everything waiting on you, across leads and projects.
- Nothing is fire-and-forget. Every agent turn end reaches its lead, whether or not the agent
  reported. Leads never poll. Silence (a quiet agent, a stuck lead) becomes a visible state with
  a next action.

Two qualities are as important as the features:

- **For people**: an ordinary task still feels exactly like Elevenex today. Leads add one section
  and one queue. They never change how your own tasks behave.
- **For agents**: every agent knows what to do, where to report and what it is allowed to do. It
  can recover its full picture from one cheap call after a restart, a compaction or a handoff.

## 2. Settled decisions

### 2.1 Product decisions carried forward (both audits agreed)

| Topic | Decision |
| --- | --- |
| Shapes | A square is a task, a circle is a session, and a hub tile (`LeadMark`) is a lead. Only **Needs you** tints a row. |
| Ownership | Every task has exactly one owner: you or one lead. Its place in the sidebar shows which. **Take over** and **Give to a lead** move it, and both can be undone. |
| Entry point | One **New** button opens `WorkStart`: you type first, then pick Task or Lead with a switch that keeps the draft. ⌘N opens it in Task mode and ⌘L in Lead mode. |
| Hierarchy | Project → lead → tasks → sessions. A lead cannot start another lead. Agents keep sub-tasks and their harness's own subagents. |
| Questions | An agent asks its lead first. The lead answers within its authority or escalates a decision with a brief. A question still unanswered after 10 minutes goes to you with an Elevenex-written brief, and only once. |
| Reports | Elevenex, not the agent, guarantees the report: the runtime detects the turn end. `report_to_lead` only enriches it. |
| Waking | The lead is woken and never polls. `ask_user` never blocks the lead's turn. |
| Autonomy | Three levels per lead: Ask first, Auto (the default) and Full auto. The tool layer enforces them on the server, and nothing merges to the default branch without a decision. |
| Briefs | A brief is a durable record with an id. A helper writes it from bounded inputs so the lead's context stays small. |
| Learning | “Next time, let the lead decide these” stores a rule for that lead, which you can see and revoke. |
| Three surfaces | The sidebar says where to look. The Tasks side view says how each task is going. The chat says what happened and why. The plan card is a record, not a live board. |

### 2.2 Disagreements between the gallery and the specs, settled

| Topic | Gallery v16 | Specs and study | **Decision** | Why |
| --- | --- | --- | --- | --- |
| A lead's task rows | Full task rows that fold their sessions | 28px light rows | **Standard `TaskGroup` rows**, identical to your own tasks: 34px task row, with session rows under it following the existing disclosure | The same task must look the same whoever drives it, and both audits asked for it. Only planned entries (no task yet) use a light row. |
| The lead's own sessions | Listed under the lead as circles | Not listed | **Not listed.** The lead row is its conversation, and investigations stay in the lead's chat. | A branchless standalone session would need its own lifecycle and persistence contract. Out of scope. |
| Clicking a decision in Needs you | Opens the agent's session | Opens the decision alone in the queue | **Opens the decision alone** (`DecisionQueue`), with links to the lead and the source session | One canonical place to answer, with full context. |
| Your tasks | One flat list | Stage groups | **`TaskList` unchanged**: existing stage groups, minus tasks owned by a lead | An ordinary task must feel like today's Elevenex. |
| Task with one session | The task row opens the session directly | Task row, then session rows | **Rejected.** Keep the task row and session rows as today. | The shortcut changed what clicking the title does when a second session arrived, and it landed on a chat titled differently from the row. Any change to this belongs in a separate `TaskList` decision for all users (§16). |
| Busy lead | Pinned waiting and running tasks first, folded the rest | All shown or all folded | **Plan order, never reordered.** The cap is 5. Then comes “N more”, carrying the combined signal of the tasks it hides. Merged and closed tasks fold into “N done”. | Stable order (Codex), and nothing hidden silently (Claude). Needs you is the pinned shortcut. |
| Signal order | Needs you, Running, Asked lead, New reply, Done | Needs you, Running, New reply, Done | **Needs you, Failed, Running, Asked lead, New reply, Ready for review, Done, Planned** (§3.2) | Failed and Asked lead had no position. “Ready for review” is not “Done”. |

### 2.3 Changes made because of the audits

| Finding | Decision |
| --- | --- |
| The sidebar doesn't scale to 40 leads | A lead row is **one line (34px)**. Its caption shows only while the lead is open. The LEADS section shows 6 leads, then “N more leads” with a combined signal. Finished leads fold into “N done”, and the heading folds (§4.2). |
| One decision appears in seven places | **One loud place**: only the Needs you row is tinted. The task and lead rows carry an untinted ◆. The plan card shows no live state. `LeadTasks` drops its “Waiting on you” strip, and the card's state carries it (§4.1). |
| The lead's chat floods with wake-ups | Consecutive **silent** update turns collapse into one **Activity** line that opens in place. A turn renders in full only when it produces something for you (§4.4). |
| Failed, Quiet and Stuck aren't designed | They are designed for every surface (§4.9). |
| “Asked its lead” has three looks | One look: ◇ outlined diamond, `ink-muted`, accessible name “Waiting for *Lead* to answer”. The session's question card stays answerable (§4.7). |
| Done isn't defined | Task stages are separate facts. **Done** means merged, or closed with an outcome. Before that, the task is **Ready for review**. Goal completion is separate (§3.1). |
| The decision mock recorded the wrong choice, and sending had no lifecycle | An answer carries an exact choice and a version. It moves through Saving, Sent, then Lead acted. Failure stays actionable. Two windows can't both answer. There is no Undo; you follow up with a note (§4.6). |
| The scope of takeover was ambiguous | Takeover is **task-level only**; `sessions.takeOver/handBack` are dropped. The receipt states who gets future questions, that running work continues, and which of the lead's queued messages were dropped. Undo depends on the ownership version (§4.8). |
| Focus is lost on moves | Every move, answer and fold has a focus rule and one live-region announcement (§4.12). |
| WorkStart hides what Send does | The primary button says **Start task** or **Start lead**. Autonomy is labelled and per lead. The repository and project are chips (§4.10). |
| The title is truncated first in headers | `TaskHeader` shrinks in priority order: the diff stat first, then the branch to its icon, then the title (§9.6). |
| The lead plans from a stale or dirty checkout | Each lead reads its own **managed read-only snapshot** of the freshly fetched default branch, refreshed on wake (§6.4). |
| Dependent tasks have no base rule | A plan entry with `after` must declare `base`. The assignment states the base commit (§6.5). |
| Quiet fires during long builds | Quiet means no transcript activity **and** no tool or command running. A separate, longer budget applies to one long-running command (§6.7). |
| Escalating takes too many calls | `ask_user` accepts an inline or asynchronously drafted brief. `start_tasks` accepts inline entries (§7.1). |
| An agent has two bosses | The assignment says the person's instruction wins, and the agent reports any conflict (§7.4). |
| Duplicate escalations | There is at most one open decision per `pendingActionKey`. The lead's `ask_user` improves Elevenex's automatic decision rather than duplicating it (§6.8). |
| Cost display came too late | Spend per lead appears in `lead_board` and in the header's ⋯ from phase 3, with an optional budget cap (§6.11). |
| A freed slot was unspecified | In Auto and Full auto, the server starts the next ready entry, and the lead hears about it. There is also a machine-wide cap, and the reason a task is queued is always shown (§6.6). |
| Authority relied on a generic adapter | A lead-specific **authority gate** runs at execution time. It checks ownership version, autonomy and the action's target (§6.9). |

---

## 3. Vocabulary and state model

A task's state comes from **independent facts**. The interface shows one dominant signal, by a fixed
priority, while its accessible name and tooltip carry the rest. Codex's audit was explicit:
attention, execution, unread, task stage and PR readiness must keep separate meanings.

### 3.1 Facts

| Fact | Values | Source |
| --- | --- | --- |
| Execution (the agent session) | `running`, `quiet` (running, but no activity for its budget), `idle`, `failed`, `stopped` | runtime |
| Waiting on | `none`, `you` (a decision, or a question in your own task), `lead` (asked its lead), `task` (an `after` dependency), `slot` (task or machine limit), `approval` (Ask first plan) | orchestrator + pending actions |
| Unread | boolean (a reply you haven't viewed) | existing `hasUnreviewedCompletion` |
| Plan entry stage | `planned` → `queued` → `starting` → `working` → `reported` → `ready` (PR open, or a branch pushed and ready for review) → `merged` / `closed`; or `failed`, `released` (taken over), `cancelled` | orchestrator |
| Lead health | `ok`, `stuck` (undelivered or unprocessed events older than 10 minutes), `failed` (lead turn failed or was stopped) | orchestrator |
| Goal | `planning`, `working`, `waiting_on_you`, `ready_for_review` (only PRs awaiting your review remain), `done` (every entry merged, closed or cancelled, and `finish_goal` written), `paused`, `closed` | derived |

**Done** always means merged, or closed with an outcome. A task whose PR is open is **Ready for
review**, never Done.

### 3.2 One signal per row, in this fixed priority

| # | Signal | Glyph | Trailing text (sidebar) | Accessible name example |
| --- | --- | --- | --- | --- |
| 1 | Needs you | ◆ `attention` | (none; the Needs you row carries the words) | “Needs your decision” |
| 2 | Failed | ✕ `danger` | “failed” | “Agent failed: npm ERR …” |
| 3 | Running | ⟳ `running` | elapsed time (“6m”) | “Working for 6 minutes” |
| 3b | Quiet | still ring (⟳ without spin), `ink-muted` | “quiet 14m” | “No activity for 14 minutes; nothing running” |
| 4 | Asked lead | ◇ outlined, `ink-muted` | (none) | “Waiting for Checkout revamp to answer” |
| 5 | New reply | • `accent` | (none) | “New reply” |
| 6 | Ready for review | PR chip (“#1931”) | “#1931” | “Pull request #1931 ready for review” |
| 7 | Done | ✓ `done` | (none) | “Merged” |
| 8 | Planned or queued | dashed ○ | “next”, or “waits for 2” | “Planned, after Idempotent retries” |

- Only **Needs you** tints, and only in the Needs you list. A task or lead row with ◆ is untinted.
- Quiet is a variant of Running (same position) so that a long build never looks failed.
- The brand book's status table and order line are updated in phase 0 to this list.

### 3.3 The lead row's aggregate signal

Priority: ◆ N (open decisions) → ✕ (the lead itself is stuck or failed) → ⟳ N (agents working,
quiet ones included; the mark's ring breathes only while the lead itself thinks) → • (unread lead
reply) → “N PRs” (ready for review, nothing working) → ✓ (goal done).

Failures of individual agents are the lead's job. They show on the task row and in `LeadTasks`,
not on the lead row, unless the lead fails to act on them (that is *stuck*).

The caption, shown while the lead is open and always in its tooltip and accessible name, uses count
nouns: “1 decision · 2 working · 1 ready for review”, “Planning the work”, “Paused”, “Stopped
responding · Retry”.

### 3.4 Waiting reasons always carry a next action

| Waiting on | Where it shows | Next action |
| --- | --- | --- |
| you | Needs you row, ◆ | Answer |
| lead | ◇ on the session row; the session's question card says “Checkout revamp is on it” | Answer it yourself (optional) |
| task | Planned row: “waits for *Idempotent retries*” | Start now (lead menu, Ask first only) |
| slot | Planned row: “queued · 6 of 6 running” or “machine limit” | Raise the limit (lead ⋯) |
| approval | Plan card: Start 3 tasks | Start, or Change |
| delivery failed | Lead row ✕ and a Needs you item | Retry delivery, or Open lead |

---

## 4. UX specification

This section is the source the phase 0 documents are rewritten from. Tokens, motion and component
rules follow the brand book. Every size listed is existing renderer metrics; no new tokens are
added.

### 4.1 Each thing shown once at its level

For one open decision while its lead is open:

| Place | What it shows | Loud? |
| --- | --- | --- |
| Sidebar, Needs you | The two-line row (question; lead · task) | **Yes, the only tinted row** |
| Sidebar, lead row | ◆ 1 | No |
| Sidebar, task row under the lead | ◆ glyph | No |
| Lead chat | The `DecisionCard`, inline in the turn that raised it (interactive) | It is content |
| `LeadTasks` card | State: “Waiting on you · Decide →” | No |
| Plan card | Nothing (it is a record) | — |
| Agent session | Its question card says “Brought to you as a decision · Open decision” | No |

### 4.2 Sidebar

Top to bottom, per project (and in All projects, where the project shows through `LeadMark`'s
color and the existing project marks):

1. **Head**: one primary **New** (opens `WorkStart`). Nothing else changes.
2. **Needs you** (owned by `MachineWorkspace`; `TaskList` is told `attentionShortcuts: false`):
   one list of everything waiting on you, **oldest first**. Each item is a two-line `SessionRow`
   whose leading glyph names its kind:
   - A lead decision: ◆ question, then `LeadMark` sm · lead · task.
   - A question or permission in a session you drive: ◆ question, then project · task (as today).
   - Stuck lead: ✕ “Checkout revamp stopped responding”, then lead · “3 updates waiting”.
   - Escalated by Elevenex (a lead didn't answer within 10 minutes): ◆ question, then
     lead · task · “lead didn't answer”.
   Three show, then “Show N more”. These rows, and only these, are tinted `attention-soft`.
3. **LEADS** (`LeadOutline`, shown only when the project has at least one open lead): a foldable
   heading with its count. The + appears on hover and focus.
   - **Lead row: one line, 34px**: chevron, `LeadMark` sm, goal (13.5 semibold, ellipsis, full
     title in the tooltip and accessible name), aggregate signal (§3.3). Clicking the row opens the
     lead's chat. The chevron folds.
   - **Open lead**: the caption appears as a second muted line under the title (easing in with
     `EaseSwap` and `Fold`). Below it are its tasks in **plan order**:
     - Started tasks are standard `TaskGroup` rows (34px), with their sessions under them following
       the existing disclosure model. They behave exactly like your tasks.
     - Planned entries are light 28px rows: dashed ○, title, trailing “next” or “waits for …”.
     - Cap 5, then “N more · ⟳ 1 · •”: a fold row that carries the combined signal of what it
       hides. Merged, closed and cancelled tasks fold into “N done” at the end.
     - Nothing reorders when a status changes. A selected task is always revealed (the existing
       `reveal` request pattern), never moved.
   - **Open by default** when the lead or one of its tasks is selected. Otherwise folded. Your
     explicit fold wins and persists in the disclosure model.
   - **Cap**: 6 leads in start order, then “N more leads · ◆ 2 · ⟳ 9”, which reveals 6 more per
     click. A selected lead past the cap is revealed in place.
   - **Finished leads** (goal done, waiting to be closed) fold into “N done” at the end of the
     section. Closed leads live in the existing Closed view.
4. **Your tasks**: the existing `TaskList`, unchanged, minus tasks owned by a lead. When the project
   has leads, its first stage heading keeps its own label. No second heading level is added.

**Density check (required capture)**: at 1440×900 with 40 leads in one project, 3 Needs you items
and 8 of your own tasks, your first task row must be visible without scrolling. Headings, Needs you
(3 rows, about 110px), 6 one-line leads plus “more” (about 240px) and one open lead with 4 tasks
(about 170px) leave room for your tasks.

### 4.3 The lead view (main area)

- **`LeadHeader`** (in `TaskHeader`'s place and shape, 47px): `LeadMark` md, goal, the checkout
  chip (“web · main @ 3f2a1c9 · read only”, whose tooltip says how fresh it is and that the lead
  never changes it), then `LeadProgress`, ⋯ and the panel toggle. Shrink order: the progress label
  goes first, then the chip collapses to its icon, then the title shrinks.
- **`LeadProgress`**: one pill per entry in plan order. Colors: running, attention, danger,
  **review (ready for review)**, done in muted ink, planned as a dashed outline. The label reads
  “1 of 4 done · 2 ready” (it omits a zero part). Its tooltip lists every state. Tasks you took over
  leave the bar.
- **⋯ menu**: Rename · Autonomy ▸ · Task limit ▸ · Rules (N)… · Spend: about $4.20 today (budget ▸)
  · Pause / Resume · Close lead…
- **Composer**: the lead's own agent chip, and the `PermissionPicker` with the lead's three levels,
  `ariaLabel="Autonomy"` and a **visible text label** (“Auto”). It reflects the lead's stored value,
  never a window-global signal.

### 4.4 The lead's chat

Every element in the chat, top to bottom as it occurs:

- **Your messages**, as bubbles (unchanged).
- **The lead's turns**, as ordinary turns (unchanged anatomy: work line → thread → answer → what
  changed). Work steps use verbs: Started *X*, Answered *X*, Messaged *X*, Wrote brief · *title*,
  Asked you · *question*, Merged *#1931*.
- **`LeadPlan`**, inside the reply that proposes it. In Ask first it shows **Start N tasks** and
  Change. Once the plan starts, the card is a **record**: number, title, one-line brief, and “after
  1 and 2” for dependencies. It carries **no live status glyphs**. A row opens its task. Re-planning
  adds a new card in a later reply; history is never edited.
- **Activity line** (new; it replaces a `LeadWake` plus turn for each silent update): consecutive
  update-started turns that produced nothing for you collapse into one line:
  “◌ 4 updates · Answered 2 · Started 1 · last 3 min ago ›”. Opening it shows each update's
  `LeadWake` rows and the lead's one-line answers, in place. It keeps growing while further silent
  updates arrive, and a user turn or a notable turn closes it.
- **Notable update turns render in full** (`LeadWake` well, then the turn) when the turn creates a
  decision, a plan card, a goal-done row, a `notify_user` milestone, or a lead failure. The
  backend marks these turns (§6.3), and the renderer never guesses from text.
- **`DecisionCard`**, inline in the turn that raised it. It is interactive while open. It shows the
  settled one-line answer once answered, and one quiet line if withdrawn.
- **Now line**, under the last turn: “⟳ Watching 3 tasks · wakes when one reports or asks”, or
  “Paused”, or “Waiting for your decision”.
- **Goal done row**: “✓ Goal done · 3 tasks · 3 PRs merged · 1 decision from you · 52 min” with
  Keep open and **Close lead**. When PRs still await review, the row reads “Ready for your review ·
  3 PRs” instead.
- **Pinned reminder**: while a decision is open and its card has scrolled out of view, the existing
  `ChatScroll` pinned message shows “1 decision waiting · Answer”, which scrolls to the card.

### 4.5 The Tasks side view (`LeadTasks`)

It is the first panel tab for a lead or for any of its tasks. Terminal and Browser follow, on the
lead's read-only checkout. It opens with the lead at 1280px and wider; otherwise `LeadProgress`
opens it.

1. A one-line summary with count nouns: “4 tasks · 1 waiting on you · 1 working · 1 ready ·
   1 next”.
2. Cards **in plan order**. There is no separate “Waiting on you” strip. Top line: the agent's
   mark, the title, and the state, in words from §3 (“Working · 6m”, “Quiet · 14m · nothing
   running”, “Waiting on you · Decide →”, “Asked the lead”, “Reported · 12m”, “Ready for review ·
   #1931”, “Failed · Retry?”, “Queued · 6 of 6 running”, “Up next · after 1 and 2”). Then the live
   line (the agent's latest sentence, or the report's first line). Then the branch, the diff and the
   PR in `mono-meta`.
3. Hover or focus a card: Message, Take over and Stop replace the state. **Message** opens a field
   under the card, and its lead sees the message. Clicking a card opens its session; the open one
   is ringed.

### 4.6 Decisions: card, queue and answer lifecycle

**Kinds** (`decisions.kind`):

| Kind | Card | Keys |
| --- | --- | --- |
| `question` | Options (5 or fewer, each with its consequence, the lead's suggestion marked and never preselected), “Something else…” last. Let the lead decide. Next time, let the lead decide these. | 1–9, ↵, L |
| `approval` (push, PR, merge, an external message) | The **exact action and target** (“Merge #1931 into main · 3 files · checks passed”), Approve or Decline, and an optional note. **No** Let the lead decide and **no** rule checkbox. Merging into the default branch needs a deliberate click on the action-named button (“Merge #1931”); ↵ does not trigger it. | 1–2 only |
| `plan` (Ask first) | The `LeadPlan` content with Start and Change | ↵ = Start |
| `stuck` (Elevenex escalation) | The agent's question, the Elevenex brief, the original options, plus “Tell Checkout revamp to retry” | as `question` |

**Answer lifecycle** (all states visible on the card in the queue and in the lead's chat):

1. **Draft**: the choice and the note are local, and you can change them freely. Send reads “Pick
   one” until there is a choice.
2. **Saving…**: `decisions.answer` runs with `{ choice, note, delegated, remember,
   expectedVersion, requestId }`. The Send button shows busy state.
3. **Sent to *Checkout revamp***: saved and handed to the lead's event outbox. The Needs you row
   folds out and the count rolls. The card eases down to one line: “✓ You chose **Remove it now** ·
   Sent to Checkout revamp”. **It records the exact choice you picked** (a regression test
   requires this).
4. **Checkout revamp acted** (the lead processed the event): the one-line answer gains “· acted
   2 min ago”. If the decision came from an agent's native question, the source session's question
   card resolves too.
- **Failure to save**: the card stays a draft with an inline error and Retry. The Needs you row
  stays.
- **Lead can't take it** (stuck): the answer is saved and the stuck item appears in Needs you
  (§4.9). Nothing is lost.
- **Another window or surface answered first**: the reply is a version conflict. The card shows
  “Answered in another window: Keep it behind a shim”. No second answer is recorded.
- **Withdrawn while you're on it** (the task changed hands, or the source answered itself): the card
  becomes “Withdrawn: …”, and the queue moves on after the announcement.
- **No Undo.** To change course, use **Add a note**, a link on the settled line that opens the lead
  chat composer with the decision quoted. “Let the lead decide” appears only on `question`
  decisions.

**`DecisionQueue`** (main area, ⌘I, or a click on a Needs you row): its header reads “◆ Needs you ·
2 of 5” with K and J. It walks **every Needs you item in sidebar order**, so there is one keyboard
path:
- Lead decisions show `DecisionCard` `focus`, then the links Open *lead* · Open *source session*
  (at the turn that asked).
- Questions in your own sessions show the session's existing question or approval card with the
  last agent message and Open session. If the pending action can't be loaded in bounded form, the
  item shows its question and **Open session ↵** instead. Both are acceptable. The fallback must
  not be a dead end.
- Answering advances after the card settles (about 1 s) and announces the next item. The last item
  leaves “Nothing waiting on you”, with what is still running (“4 leads, 9 agents working”).

**Rules**: “Next time, let the lead decide these” stores a rule. The lead writes the summary line,
and its scope (“coupon migration fallbacks in this goal”) is shown in the settled answer: “It
decides these next time · Rules”. Lead ⋯ → Rules lists every rule with its source decision and a
Revoke action.

### 4.7 Agents in a lead's tasks

- **Owner line** above the chat (slim, `ink-muted`): “`LeadMark` Led by **Checkout revamp** · it
  answers this agent and gets its reports · **Take over**”. After a takeover: “Yours now · taken
  over from Checkout revamp · **Give back to Checkout revamp**”.
- The **first message** is the `AgentAssignment` built by Elevenex (§7.4).
- **Asked its lead**: the native question card stays in the session, with its real options
  rendered **muted but enabled**, under “Checkout revamp is on it · you can still answer here”. If
  you answer, the pending action resolves and the lead receives a `user_answered` event; a later
  answer from the lead returns “already answered by the person: …”.
- **Escalated**: the card reads “Checkout revamp brought this to you · Open decision”, and the
  session row's glyph becomes ◆.
- **Composer hint** in a led session: “Checkout revamp sees what you send here”.
- **Tasks you drive are yours**: a lead never posts in them, steers them or interrupts them.

### 4.8 Changing hands

**Take over**: from the owner line, a `LeadTasks` card, or the task actions menu.

- It applies at once (it can be undone). Running work continues: the agent's current turn is not
  interrupted.
- The server, in one transaction, sets the task's owner to you, withdraws the lead's open decisions
  about the task, restores any routed native question to a normal ◆ question, cancels the lead's
  **queued** (not yet delivered) messages to that agent, and emits `task_released` to the lead.
- **Receipt toast**: “You took over *Remove v1 coupons* · its questions now come to you · 1 queued
  message from Checkout revamp was dropped · **Undo**”. The parts that don't apply are omitted.
- **Undo** works only if the ownership version hasn't changed and no new event happened on the task.
  Otherwise Undo becomes **Give back to Checkout revamp**, the normal action with its current
  consequences.
- The task moves from the lead's group to your Tasks. Nothing else in the sidebar moves. Focus stays
  on the owner line's new action (Give back), or moves to the next card in `LeadTasks`.

**Give to a lead**: the task actions menu → “Give to a lead ▸” (the open leads of the task's
project). Dragging onto a lead row is an optional enhancement in phase 4, with the menu as the
accessible path. `@` mentions do **not** transfer ownership.

- The agent and its session are untouched. The task joins the lead's plan as an `adopted` entry
  (the plan card's next record: “Given by you: …”), and `task_adopted` wakes the lead with the
  task's last report.
- Toast: “*X* is now led by Checkout revamp · it answers its questions · **Undo**”.

**Lineage stays distinct**: *created by* (`workspaces.taskCreatedBySessionId`, never rewritten),
*led by* (the current owner) and *reports to* (resolved from the owner, §6.2).

### 4.9 Failure and silence states

| State | Task row | Lead row | `LeadTasks` card | Needs you | Lead chat |
| --- | --- | --- | --- | --- | --- |
| Agent failed | ✕ “failed” | unchanged (the lead handles it) | “Failed · error first line”; Take over, Message (as Retry), Stop | — | Update (`failed`) in Activity, or notable if the lead escalates |
| Agent quiet | still ring, “quiet 14m” | unchanged | “Quiet · 14m · nothing running” | — | Update (`quiet`) |
| Long command | ⟳ “22m” (still running) | unchanged | “Running `pnpm test` · 22m” | — | Update (`long_command`) at its budget |
| Lead stuck or failed | — | ✕; caption “Stopped responding” | Banner above the cards: “Checkout revamp stopped responding · Retry” | ✕ item with Retry and Open lead | The now line: “Stopped responding at 14:02 · Retry” |
| Agent question unanswered for 10 minutes | ◆ | ◆ N | “Waiting on you” | ◆ item marked “lead didn't answer” | The lead is told: “Elevenex brought *question* to the person” |
| Delivery failed (event couldn't reach the lead) | — | ✕ | banner | ✕ item: Retry delivery | — |

**Retry** on a stuck lead restarts a lead turn carrying its undelivered events. It is idempotent.

### 4.10 `WorkStart`

- The **Task · Lead** switch keeps the draft. It opens on the last mode used, or on the shortcut's.
- The where-it-runs line is made of **chips**: a project chip with ⌄ (in All projects), a
  repository chip (when there are several), then:
  - Task mode: the branch named from the draft “from main ⌄”, which opens `BranchPicker`, or
    `NewTask` for an existing branch.
  - Lead mode: “main · read only”, then “Tasks on Claude Code · Sonnet ⌄”.
- The composer's primary button is labelled **Start task** or **Start lead** (plus the ↵ hint), not
  an icon alone.
- Lead mode shows autonomy as the labelled picker (“Autonomy: Auto ⌄”), with each level's one-line
  meaning in its menu.
- Task mode only: when the draft reads like several pieces of work, one quiet line appears: “This
  reads like several tasks · Give it to a lead ⌘L”. It never switches mode by itself.
- After Start, a task appears as an optimistic row and its session opens. A lead appears as a lead
  row with the “Planning the work” caption, and its chat opens.

### 4.11 Pause and close

- **Pause**: the lead stops starting tasks and isn't woken; events accumulate. Running agents finish
  their current turn, and their follow-ups queue. The row caption reads “Paused · 3 updates
  waiting”. **Resume** wakes the lead once with everything that accumulated.
- **Close lead…** opens a close preview (`leads.previewClose`): its running agents, open decisions
  and unmerged branches. You choose to stop the open tasks or make them yours. Closing keeps the
  chat, tasks and branches under Closed, and an Undo toast appears for actions that can be reversed.

### 4.12 Keyboard, focus and accessibility

- Shortcuts (update the brand book's table): ⌘N New (Task), ⌘L New (Lead), ⌘I Needs you. In the
  queue, when no text field has focus: J/K next and previous, 1–9 pick, ↵ send (never for merge
  approvals), L let the lead decide. Single-key shortcuts are local to the focused queue card.
- Options are a native radio group (arrow keys move, Space selects).
- **Focus rules**: after Take over or Give, focus moves to the surviving trigger or the next card.
  After an answer, it moves to the next item's question heading. When a sidebar row folds out,
  focus goes to the next row, or the list heading. Adding a session moves focus to the new session
  row. Focus never falls to `<body>`; the regression captures check this.
- **One polite live-region announcement** per state change: Sent, Withdrawn, Moved to your Tasks,
  Lead stopped responding.
- Clipped titles expose the full text through the tooltip and the accessible name. Rows announce
  their dominant signal plus the other facts (“Remove v1 coupons, working for 6 minutes, pull
  request #1931, new reply”).

### 4.13 Motion

Use the brand book's lead rules, plus:

- The Activity line grows by one count with the `Ticker`, and the line itself doesn't move.
- Lead rows never animate position. A caption appears with `Fold` and `EaseSwap`.
- A decision settles with `AutoHeight` down to one line, then its Needs you row folds out while the
  count rolls (`dur-glide`, `ease-out`).
- With reduced motion: no ring, no rise; states apply at once.

### 4.14 Notifications

Desktop main sends a system notification on `decisionAdded` and on a lead becoming stuck or failed,
**only when the window isn't focused on that decision or lead**. There is one notification per
decision, none for reports, and they coalesce within 30 s per lead.

---

## 5. What exists today (verified)

Paths are under `apps/backend/src` unless stated.

- **Delegation with durable wake-up inside a task**: `sessions/session-creation.ts` sets
  `delegatedBySessionId`. Notices live in the `session_completion_notices` table
  (`database/schema/session-completion-notices.schema.ts`, states `waiting|ready|dispatching|
  accepted|consumed|unconfirmed`, plus `actionKey` and `outcome`). The engine is
  `agent-runtime/session-completion-notices.service.ts`, with `sessions/session-completion-outbox.ts`
  and `sessions/session-delegation-handoffs.ts`. It batches notices, steers, queues or starts a
  turn, and recovers after a restart.
- **Pending actions**: `mcp/tools/drive/get-pending-action.tool.ts` and `resolve-action.tool.ts`
  (a generic provider adapter).
- **Task lineage**: `workspaces.task_created_by_session_id`. **Snapshot checkouts**:
  `tasks/task.types.ts` `TaskCheckoutMode = 'branch' | 'snapshot'`, through the worktree pool.
- **Cheap model calls**: `agent-generation/text-agent-generation.service.ts` (used by
  `session-title`).
- **Context and usage**: `agent-runtime/context-usage.ts`.
- **Tool policy**: `mcp/agent-tool-policy.ts`. The tool registry is `mcp/tool-registry/`.
- **Human channel**: `mcp/human-channel/human-channel.ts`. It is in memory and used only by the
  legacy frontend.
- **Missions**: `elevenex-agent/` (the legacy surface, autonomy modes, `meta-agent-prompt.ts`,
  standby).
- **Engine capabilities**: features are advertised (for example `sessionPriority` and
  `presetEditing` in `docs/backend-client-architecture.md`). Leads are advertised as the `leads`
  capability.
- **Renderer**: `tasks/outline/` (`TaskList` with `attentionShortcuts`, `TaskGroup` with
  `cap`/`reveal`/disclosure, `SessionRow`, `TaskSignal`), `ui/status`, `conversation/agents/`
  (`AgentWorkBoard`, `AgentAssignment`, `AgentWorkReply`), and
  `machines/application/machine-workspace.component.*`. The study is in
  `apps/renderer/preview/leads/`.

Gaps this plan closes: cross-task delegation and owner-based report routing; a lead checkout;
persisted decisions, briefs and the human channel; stall and long-command detection; routing of
agents' questions to their lead; ownership transfer; the authority gate; and lead-facing tools.

---

## 6. Backend

### 6.1 Module layout (`apps/backend/src/orchestrators/`)

Keep the controller, gateway and MCP adapters thin. Each file has one reason to change:

| File | Owns |
| --- | --- |
| `orchestrators.module.ts` | Nest wiring |
| `orchestrators.service.ts` | create, rename, pause, resume, close (with preview), autonomy, limits |
| `lead-checkout.service.ts` | the lead's managed snapshot worktree: create, refresh on wake, release |
| `plan.service.ts` | plan entries: upsert, validation, overlap of declared scopes, dependency and base resolution |
| `task-starter.service.ts` | starting entries: task, branch and agent session, then the assignment; limits, queueing, slot-free auto-start |
| `ownership.service.ts` | adopt and release with `ownershipVersion`, run transactionally |
| `report-route.ts` | pure: which session receives a session's reports (§6.2) |
| `lead-events.service.ts` | enqueues lead events on the notice outbox, coalescing, formatting the update message |
| `report-builder.ts` | builds the guaranteed report and its computed facts |
| `activity-monitor.service.ts` | quiet, long-command, stuck-lead and auto-escalation timers, rebuilt from rows on start |
| `decisions.service.ts` | the decision state machine, answers with versions, withdrawal, dedupe |
| `briefs.service.ts` and `brief-helper.ts` | brief storage and versions; the helper model call with a budget |
| `authority-gate.ts` | pure policy plus an execution-time check (§6.9) |
| `lead-instructions.ts` | the lead's system prompt and server instructions (§7.3) |
| `lead-board.ts` | the bounded board projection (§7.1) |
| `orchestrators.controller.ts` and `orchestrators.gateway.ts` | HTTP and events for the desktop |

The MCP tools live in `mcp/tools/lead/` (lead caller) and `mcp/tools/lead-agent/` (agents in a led
task). They are registered conditionally by caller identity (§7.1).

### 6.2 Data model (Drizzle schema plus generated migrations, never `push`)

Every list is bounded and indexed by owner and state.

**`orchestrators`**: `id`, `projectId`, `repoId`, `sessionId` (the lead's conversation, unique),
`checkoutWorkspaceId` (§6.4), `checkoutRef`, `checkoutCommit`, `checkoutRefreshedAt`, `title`,
`goal`, `autonomy` (`ask|auto|full`), `taskPreset` (JSON), `taskLimit` (default 6),
`quietBudgetSec` (default 600), `longCommandBudgetSec` (default 2700), `budgetUsd` (nullable),
`state` (`active|paused|done|closed`), `health` (`ok|stuck|failed`), `version`, `createdAt`,
`closedAt`.

**`orchestrator_plan_entries`**: `id`, `orchestratorId`, `entryKey` (stable, chosen by the lead,
for example `retries`; unique per orchestrator), `position`, `title`, `brief`, `doneWhen`,
`reportSpec`, `scope` (JSON list of paths or globs it expects to touch, 20 at most), `after` (JSON
list of entryKeys), `base` (`default|stacked|after_merge`), `preset` (JSON, nullable), `taskId`
(nullable until started), `agentSessionId`, `origin` (`planned|adopted`), `stage` (§3.1),
`queueReason` (nullable), `startRequestId` (unique), `lastReportEventId`, `lastActivityAt`,
`createdAt`, `updatedAt`. Plan entries are capped at 40 per lead.

**Ownership is authoritative on `workspaces`**: add `ownerOrchestratorId` (nullable, indexed) and
`ownershipVersion` (integer, default 0). Every task listing already reads workspaces, so sidebar
filtering and the authority gate read one place. A plan entry's `taskId` links to the task. Adopt
and release update both the workspace and the entry in **one transaction** and bump
`ownershipVersion`.

**Lead checkout workspaces**: add `workspaces.role` (`task|lead_checkout`, default `task`).
`lead_checkout` rows are excluded from every task listing, the pool's assignable set, the MCP task
tools and `finish_task`.

**`session_completion_notices`** (extended, not duplicated; it stays the one durable outbox):
add `kind` (`completed|failed|asked|quiet|long_command|user_message|user_answered|
decision_answered|decision_withdrawn|task_released|task_adopted|task_started|slot_free|git`, with
existing rows defaulting to `completed` or `failed` from `outcome`), `payload` (JSON, 4 KB at
most), `orchestratorId` (nullable, indexed with state), `entryId` (nullable), `ownershipVersion`
(nullable), and `processedAt` (when the recipient's turn that consumed it completed). The existing
`accepted` and `consumed` states map to the delivered and processed facts the interface shows.
`sessionId` stays the source session (an agent session, or the lead session itself for decision
events).

**`decisions`**: `id`, `orchestratorId`, `kind` (`question|approval|plan|stuck`), `sourceSessionId`
(nullable), `entryId` (nullable), `pendingActionKey` (nullable), `question` (300 characters at
most), `options` (JSON, 5 at most: `label`, `detail`, `suggested`), `approvalAction` (JSON for
`approval`: `{ action, target, summary }`), `briefId` (nullable while drafting), `blocks` (JSON
session ids), `state` (`drafting|open|answered|withdrawn`), `withdrawReason`, `version`, `answer`
(JSON: `choice`, `note`, `delegated`, `remember`), `answeredBy` (`user|lead|timeout`),
`answerRequestId` (unique), `escalatedBy` (`lead|elevenex`), `createdAt`, `answeredAt`. Indexes:
`(state, createdAt)` for the global queue, `(orchestratorId, state)`, and a **unique partial
index on `pendingActionKey` where `state in ('drafting','open')`**. Each lead has at most 10 open
decisions; beyond that `ask_user` returns an error that tells the lead to withdraw one or wait.

**`briefs`**: `id`, `orchestratorId`, `kind` (`decision|walkthrough|stuck`), `title`, `summary`
(markdown, 1,200 characters at most), `evidence` (JSON, 10 at most: `kind`
`file|session|metric|pr|link|artefact`, `label`, `detail`, `target`), `excerpt` (20 lines at most),
`source` (“From 2 sessions”), `inputs` (JSON: the bounded inputs used), `createdBy`
(`lead|helper|elevenex`), `version`, `supersedesId`, `usage` (JSON: the helper's tokens and cost),
`createdAt`. A brief becomes immutable once a decision references it; a correction creates a new
version.

**`orchestrator_rules`**: `id`, `orchestratorId`, `text` (one line), `scope` (one line: what it
covers), `fromDecisionId`, `createdAt`, `revokedAt`.

No `sessions.orchestratorId` column: a lead's session is `orchestrators.sessionId`, and an agent's
relationship to a lead is derived from its task's owner.

**Report routing (`report-route.ts`, pure, unit-tested)**: a session's turn-end report goes to:

1. its `delegatedBySessionId` if that delegator is in **the same task** (the existing behavior for
   children);
2. otherwise the **owner lead's session**, if its task's `ownerOrchestratorId` is set;
3. otherwise its `delegatedBySessionId` across tasks (today's behavior, kept);
4. otherwise no one.

Routing is evaluated at **enqueue and at delivery**. A notice whose task changed owner in between is
delivered to the new route, or dropped with a `task_released` notice to the old lead.

### 6.3 The completion and wake contract

1. **Every agent turn end reaches its route.** On settle (idle, empty queue, no background work),
   `report-builder` creates a report:
   - the agent's `report_to_lead` payload if it made one during the turn, otherwise its last answer
     (1,500 characters at most, with a truncation flag);
   - computed facts: files changed with +/− (`turn-change-stats`), detected test command results,
     the PR and its checks, the base and head commits;
   - the pending-question flag and the outcome.
   Every event has a stable id and carries `{ orchestratorId, entryKey, taskId, sessionId,
   ownershipVersion }`.
2. **The lead is woken, never polled.** If the lead is idle, a turn starts with one **update
   message** (§7.2). If it is running, the update steers when the harness supports steering and
   queues otherwise. Events within 3 s coalesce, and actionable events (`asked`, `failed`,
   `decision_answered`, `task_released`) are never dropped by coalescing; informational ones
   (`task_started`, `slot_free`, `git` checks pending) merge. The turn is marked
   `startedBy: { kind: 'update', eventIds, notable }`. `notable` is set after the turn when it
   created a decision, a plan, a `notify_user`, a goal-done record, or failed. The renderer reads it
   (§4.4).
3. **Questions route to the lead.** A pending native question or permission in a led agent emits
   `asked` and does **not** count as user attention. The session's attention state becomes
   `waitingOn: 'lead'`. The lead answers (`answer_agent`) or escalates (`ask_user` with
   `pendingActionKey`). Answering the decision resolves the native request.
4. **Silence becomes a state** (§6.7).
5. **Your actions are events**: `user_message` (you wrote in a led session), `user_answered` (you
   answered a routed question yourself), `decision_answered`, `task_released`, `task_adopted`, and
   `git` (PR opened, checks finished, merged, or the branch was deleted outside Elevenex).
6. **Nothing is lost on restart.** Events are rows. `recover()` replays `waiting` and `ready`.
   Timers are rebuilt from `lastActivityAt`, `decisions.createdAt` and undelivered notices.
   Processing an event twice is harmless: lead tools are idempotent by `requestId` and `entryKey`,
   and the update message carries the board version so the lead reconciles from `lead_board`.
7. **No orphans.** Closing a lead requires a choice for its open tasks. The task limit caps
   concurrent agents, and entries beyond it are queued with a reason.

**Harness matrix (phase 1 exit)**: for each supported harness (Claude Code, Codex, OpenCode, Pi,
Antigravity), verify with real runtimes: wake while idle, steer or queue while running, read-only
enforcement, native question detection and resolution, and settle detection. Expose the results as
the capability `canHostLead` in `list_agent_harnesses` and the agent picker. A harness that fails
read-only or settle detection cannot host a lead, though it can still run a lead's tasks.

### 6.4 The lead's checkout (read-only, fresh)

- Each lead owns one **managed snapshot worktree** (`workspaces.role = 'lead_checkout'`). It comes
  from the existing pool with `checkoutMode: 'snapshot'`, detached at the freshly fetched
  `origin/<default>`. The lead's session is an ordinary session in that workspace, so there is
  **no exception for the default workspace** in `TasksService.record()` or `insertTaskSession`.
- **Refresh on wake**, only while the lead is idle and at most once every 2 minutes: reuse the
  repository's coalesced remote refresh (never a fetch per lead), then `checkout --detach` the new
  commit. If the worktree is dirty (a read-only violation), record a policy event, reset it (it is
  the lead's private managed checkout) and tell the lead in its next update.
- The path stays stable for the session's lifetime, so harness resume keyed by cwd keeps working.
- `lead_board` and the header chip report `{ ref, commit, behindBy, refreshedAt }`, always truthful.
- **Read-only enforcement** happens at two layers:
  - the harness: Claude Code gets a permission mode denying edit and write tools plus a read-only
    Bash allowlist; Codex gets the read-only sandbox; others get their verified plan or read-only
    mode;
  - Elevenex: actions, apps and terminals that *the lead* starts run read-only commands only. Your
    own Terminal tab on that checkout is unaffected.
- The checkout is released (returned to the pool, cleaned) when the lead closes.
- Cost: one checkout per lead. Git worktrees share the object store, so the cost is the checkout
  files. Revisit a shared generation-based snapshot only if measurements on large repositories
  require it.

### 6.5 Plans, dependencies and bases

- `set_plan` upserts entries by `entryKey` and returns warnings, never silent changes: overlapping
  `scope` between entries that could run concurrently, unknown `after` keys, and cycles (rejected).
- An entry with `after` **must** declare `base`:
  - `default`: start from the current `origin/<default>` and ignore the dependency's code. Use it
    when the dependency only gates timing.
  - `stacked`: start from the head of the **single** dependency's branch at start time. This is
    rejected for more than one dependency; split the work, or use `after_merge`.
  - `after_merge`: start only once every dependency has merged, from the refreshed default branch.
- The assignment states the exact base commit and why (“Based on *retries* @ 9c1e2ab, stacked”).
  When a stacked dependency later changes, the dependent agent receives a `git` event noting the new
  head. Rebasing is a lead decision, carried out with a message.

### 6.6 Limits and queueing

- Per lead: `taskLimit` running agents (default 6). Per machine: `leads.maxRunningAgents`, an app
  setting (default 12), counted across all leads. Your own tasks are never counted or blocked.
- An entry that can't start gets `stage: 'queued'` and a `queueReason` (`lead_limit`,
  `machine_limit`, `waiting_for:<keys>`, `needs_approval`).
- **When a slot frees**: in Auto and Full auto, the server starts the next entry whose dependencies
  are satisfied, in plan order, because the plan was already accepted. It tells the lead with a
  coalesced `task_started` event. In Ask first, entries start only as part of an approved plan
  batch, and the lead receives `slot_free`.

### 6.7 Activity, quiet and stuck

- **Activity** means a transcript event, **or** a tool or command currently running, **or** harness
  background work. The runtime registry already knows when a tool is in progress; expose it to the
  monitor.
- **Quiet**: no activity and nothing running for `quietBudgetSec`. It emits one `quiet` event per
  episode, and new activity resets it.
- **Long command**: a single command running longer than `longCommandBudgetSec` emits one
  `long_command` event with the command line (truncated) and its elapsed time. The agent isn't
  considered quiet.
- **Stuck lead**: actionable events for the lead that are unprocessed for more than 10 minutes, or a
  failed or stopped lead turn. This sets `health`, emits `leadChanged`, creates the Needs you stuck
  item (a `stuck` decision with an Elevenex brief built from the waiting events), and starts the
  auto-escalation of its agents' questions.
- **Auto-escalation**: an agent question routed to a lead and unanswered for 10 minutes becomes a
  `stuck` decision (escalated by `elevenex`), once per `pendingActionKey`. The lead is told.
- Timers run with fake clocks in tests, and the monitor is rebuilt from rows on start.

### 6.8 Decisions and briefs

- `ask_user` creates a decision and **returns at once** with `{ decisionId, state }`:
  - `brief: { briefId }` uses an existing brief;
  - `brief: { text, evidence }` makes Elevenex store the lead's own brief;
  - `brief: { draft: { sources, focus } }` creates the decision in `drafting` state, which is
    invisible to you, while `brief-helper` writes it. The decision opens when the brief is ready, or
    after 60 s with a fallback brief (the question plus its source links).
- **Dedupe**: if an open or drafting decision already exists for the `pendingActionKey` (for
  example, Elevenex's auto-escalation), `ask_user` **updates it**: a better brief, options and the
  lead as `escalatedBy`. It returns the same `decisionId`.
- `brief-helper`: a bounded, read-only call through `TextAgentGenerationService`, using the task
  preset's light model, a budget of 8k input tokens and 600 output tokens, and only the given
  sources (session turn ranges, file paths, a PR, a diff spec). It returns `{ briefId, title,
  summary }`, about 60 tokens for the lead.
- **Withdrawal** (automatic, with one quiet line in the lead's chat and a `decision_withdrawn`
  event): the source answered its own question, the task was released, closed or changed owner,
  the pending action disappeared, or the lead called `withdraw_decision`.
- **Rules**: an answer with `remember` asks the lead (in its next update) to call `add_rule` with a
  one-line `text` and `scope`. Active rules are injected into every update message, 20 at most.
- The **human channel's** `notify_user` and `request_approval` are persisted for leads:
  `request_approval` becomes an `approval` decision. `escalate_to_user` is superseded by `ask_user`
  for leads, and the legacy behavior stays for the legacy frontend until phase 6.

### 6.9 Authority gate (server-side, at execution time)

`authority-gate.ts` is a pure table, plus a check run inside every lead tool and on every relayed
pending-action resolution:

| Action | Ask first | Auto | Full auto |
| --- | --- | --- | --- |
| Start planned entries | `plan` decision (one per batch) | yes | yes |
| Message, steer or stop its own agents | yes | yes | yes |
| Answer its own agent's **question** | yes | yes | yes |
| Approve its own agent's **permission** inside that task's permission mode | yes | yes | yes |
| Approve a permission **beyond** the task's mode | `approval` decision | `approval` decision | `approval` decision |
| Push a task branch, open a draft PR | `approval` | `approval` | yes |
| Merge to the default branch, force-push, delete a branch | `approval` | `approval` | `approval` |
| Anything outside the machine (comment, message, ticket) | `approval` | `approval` | yes |

On every call the gate checks: the caller is the lead's session; the target task's
`ownerOrchestratorId` is this lead **and** its `ownershipVersion` matches the version the lead last
saw (a stale version returns `ownership_changed` with the current owner); the autonomy level at the
time of the call; and the exact target (branch, PR). An approval relayed through an agent is never
consent. `answer_agent` wraps the generic `resolve_action` adapter behind this gate; leads don't get
raw `resolve_action`.

### 6.10 Git and PR events

Reuse the existing git jobs and GitHub integration (`github/`) to watch the PRs and branches of led
tasks: PR opened, checks finished, review state, merged, closed. They emit coalesced `git` events.
A merge moves the entry to `merged`. A branch deleted outside Elevenex moves it to `closed` with a
note. Use bounded, coalesced polling, or webhooks where the integration already has them; never one
poll per task.

### 6.11 Spend

Aggregate usage per lead (the lead's session plus its agents' sessions, plus brief-helper usage)
from the existing usage accounting. Where a harness doesn't report cost, show tokens, or “—”.
`lead_board.spend` and the header's ⋯ show today's and the total. When the optional `budgetUsd` is
reached, the lead pauses and an `approval` decision appears: “Budget reached ($20) · Raise to $40 /
Keep paused”.

---

## 7. Agent experience (tools, messages, prompts)

Design rules for every tool: **summary first, bounded, idempotent** (`requestId` or `entryKey`),
errors name the recovery (“ownership_changed: *X* is now led by you; call `lead_board`”), and each
description names the next likely tool. There are few tools, and each does one complete job.

### 7.1 Tools for the lead (registered only when the caller is a lead session)

| Tool | Input (essentials) | Returns |
| --- | --- | --- |
| `lead_board` | `since?` (board version, for deltas) | `{ version, goal, autonomy, limits, checkout, spend, rules[], entries[] (plan order: entryKey, title, stage, queueReason, waitingOn, lastReport first line, pendingQuestion?, quietFor, diff, pr, ownershipVersion), openDecisions[], unprocessedEvents }`, bounded at about 4 KB with full detail on demand |
| `set_plan` | `entries[]` (entryKey, title, brief, doneWhen, report, scope, after, base, preset?), `remove?: entryKey[]` | entries, plus warnings (scope overlap, base required) |
| `start_tasks` | `entries: (entryKey or inline entry)[]`, `requestId` | per entry `started` (taskId, sessionId, base commit), `queued` (reason) or `needs_approval` |
| `message_agent` | `entryKey`, `text`, `mode: steer or queue` | delivered or queued |
| `answer_agent` | `entryKey`, `pendingActionKey`, `answer` | resolved, `already_answered` (by whom, with what), or `needs_approval` |
| `stop_agent` | `entryKey`, `reason` | stopped |
| `release_task` | `entryKey`, `note` | released to the person |
| `ask_user` | `kind`, `question`, `options` or `approvalAction`, `brief` (see §6.8), `blocks?`, `pendingActionKey?`, `requestId` | `decisionId` and state; **never blocks** |
| `withdraw_decision` | `decisionId`, `reason` | withdrawn |
| `draft_brief` / `write_brief` / `read_brief` | sources and focus / text and evidence / `briefId` | `{ briefId, title, summary }` / the full brief |
| `read_report` | `eventId` or `entryKey` (latest) | the full report and facts (8 KB at most) |
| `add_rule` | `text`, `scope`, `fromDecisionId?` | the rule |
| `notify_user` | `text` (a milestone; rare) | ok |
| `finish_goal` | `walkthrough` (or `draft: true`), `requestId` | a walkthrough brief, the goal state, the close proposal |

Leads keep read-only observation tools: native file reads and search on their checkout,
`read_session` and `read_session_range` restricted to their own agents' sessions, and
`find_branches`. Leads **don't** get `create_task`, `create_session`, `prompt_session`,
`resolve_action`, `finish_task` or `escalate_to_user`. For a lead caller, `await_session_event`
returns at once with “You will be woken by an update; end your turn.”

### 7.2 The update message (what wakes a lead)

The text is compact and lists actions first. Every line names its next tool:

```
<elevenex-update board="v42" checkout="main@3f2a1c9 (0 behind)">
asked     coupons  task 813 · “Remove the legacy coupon flow now, or keep a shim?”
          pendingAction=pa_19 · answer_agent, or ask_user(pendingActionKey)
reported  retries  task 812 · done · “Retries are idempotent; 14 tests pass.” · PR #1931 checks ✓
          read_report(evt_77) for the full report
quiet     e2e      task 814 · no activity for 11m, nothing running · message_agent or stop_agent
decision  dc_8     you chose “Keep it behind a shim” · note: “add a deprecation header”
rules     · Coupon fallbacks: keep a shim (this goal)
</elevenex-update>
```

The update carries no transcripts. Report summaries are their first sentence, and the rest is one
`read_report` away.

### 7.3 The lead's instructions (server instructions plus the lead's system prompt)

`lead-instructions.ts` succeeds `elevenex-agent/meta-agent-prompt.ts` and states:

- **Role**: you coordinate and never edit files. Every change happens in a task you start. Simple
  read-only work (answering, investigating, triaging CI) you may do yourself on your checkout.
- **Planning**: split the work by files so tasks don't collide (declare `scope`). Give each entry a
  brief, **Done when** and **Report**. Choose `base` for every dependency. Start at most the task
  limit at once.
- **Waiting**: end your turn. Updates wake you. Never poll, never sleep, never loop on status.
- **On an update**: act on actionable lines first. Use `lead_board` when unsure of the state; it is
  authoritative after a restart, a compaction or a handoff. Most updates need no message to the
  person, or one sentence.
- **On a question**: answer from the goal, the repository docs and your rules. Escalate only product
  calls, scope changes, actions your autonomy gates, and anything uncertain and costly to reverse.
  Escalate with `ask_user` using `brief.draft`. Give every option its consequence, and mark one
  suggestion.
- **Never relay an agent's approval as consent.** The person's instruction outranks yours. Adapt
  when you see `user_message`.
- **Finishing**: verify each entry against Done when, preferably through a fresh review task rather
  than its author. Then call `finish_goal`. PRs awaiting review mean the goal is *ready for review*,
  not done.

### 7.4 The assignment (first message to every agent the lead starts; Elevenex builds it)

```
You're working on “Idempotent retries” for the goal “Make checkout retries safe”.
Led by: Checkout revamp (lead). It answers your questions and receives your reports.

Task: <brief>
Repository: payments-api · branch feat/idempotent-retries · base main @ 3f2a1c9 (default)
Your scope: src/retry/**, test/retry/** — stay inside it; ask before touching other paths.
Depends on: (none) | “retries” @ 9c1e2ab (stacked)
Done when: <doneWhen>
Report: <reportSpec>
Permissions: Auto-edit inside this task. Push/PR: ask your lead.

How to work with your lead
- When you finish, just end your turn: Elevenex reports for you. Call report_to_lead to add
  status, checks and evidence.
- Ask with your normal question tool; your lead answers. Never wait silently.
- The person may write to you directly. Their instruction wins over your lead's; mention any
  conflict in your report.
Ids: orchestrator 14 · entry retries · task 812 · session 2051
```

### 7.5 Tools for agents in a led task

| Tool | Purpose |
| --- | --- |
| `report_to_lead` | Optional: `status` (`done|blocked|partial`), `summary`, `checks[]` (name, result), `evidence[]`, `pr?`. It enriches the guaranteed report and is idempotent within a turn (the last call wins). |
| Native question and permission tools | Routed to the lead automatically. There is nothing new to learn. |
| `send_session_message to:"parent"` | Resolves to the lead through `report-route`. |

---

## 8. Shared contracts and desktop IPC

These are additive. The engine advertises the `leads` capability; without it, the desktop hides
every lead surface and older engines keep working. Every method takes the backend scope and is
validated at runtime in main (sending frame, origin, argument shapes, bounds). Replies are matched
to the current scope and selection, and stale ones are discarded. Mutations are never replayed on
reconnect: an interrupted mutation reconciles from `leads.get` or `decisions.get` before any retry.

Types go in `packages/shared/src/leads.ts`, exported from `index.ts`. Add them to
`InvokeContracts`, `EventContracts` and `ElevenexBridge`:

| Method | Notes |
| --- | --- |
| `leads.list(scope, { projectId?, cursor })` | Pages of `LeadSummary` (id, title, project, health, goal state, signal counts, caption, unread, version). No tasks. |
| `leads.get(scope, leadId)` | Header, autonomy, limits, checkout, spend, plan entries (bounded) with their `taskId`s, rules count |
| `leads.create(scope, { projectId, repoId, goal, autonomy, taskPreset, leadAgent, requestId })` | Returns the summary, optimistic-safe |
| `leads.update(scope, leadId, { title?, autonomy?, taskLimit?, budgetUsd?, expectedVersion })` | |
| `leads.pause` / `leads.resume(scope, leadId)` | |
| `leads.previewClose(scope, leadId)` → `leads.close(scope, leadId, { openTasks: 'stop' or 'release', expectedVersion })` | |
| `leads.retry(scope, leadId, requestId)` | For a stuck or failed lead |
| `leads.adoptTask(scope, leadId, taskId, { expectedOwnershipVersion, requestId })` | Give to a lead |
| `leads.releaseTask(scope, taskId, { expectedOwnershipVersion, requestId })` | Take over. Returns `{ withdrawnDecisions, droppedQueuedMessages, ownershipVersion }` for the receipt. |
| `leads.messageAgent(scope, taskId, text, requestId)` | From `LeadTasks` |
| `leads.stopAgent(scope, taskId, requestId)` | |
| `leads.rules(scope, leadId)` and `leads.revokeRule(scope, ruleId)` | |
| `decisions.list(scope, { cursor })` | The global queue, oldest first, bounded pages |
| `decisions.get(scope, decisionId)` | Includes the brief |
| `decisions.answer(scope, decisionId, { choice, note, delegated, remember, expectedVersion, requestId })` | Conflict reply carries the current answer |
| `briefs.get(scope, briefId)` | |
| `tasks.createWithSession(scope, { projectId, repoId, prompt, branch?, base, preset, permissions, requestId })` | WorkStart's Task mode |
| Events: `leadChanged` (summary delta with version), `leadPlanChanged` (leadId, changed entries), `decisionChanged` (added, updated, delivered, acted, resolved, withdrawn, with version) | Small deltas keyed by id |

**Dropped** from the earlier draft: `sessions.takeOver` and `sessions.handBack` (control is
task-level).

The **workspace stream** adds optional fields so the sidebar needs no second request:
`task.ownerOrchestratorId`, `task.ownershipVersion`, `session.waitingOn` (`'lead'` when a question
is routed), `session.quietSinceMs`, and `session.longCommand`. Main validates them, and older
engines omit them.

Tests: `tsc` negative type tests for the new contracts; runtime tests for the validation of every
handler, stale-scope rejection and event-subscription cleanup.

---

## 9. Renderer

### 9.1 Family and promotion

Promote `apps/renderer/preview/leads/*` into `apps/renderer/src/app/leads/`, with a family
`README.md`, an `index.ts` barrel and specs for each component (inputs, outputs, keyboard,
accessible names). Fixtures stay in `preview/`. Revise the components to this plan **before**
promotion (phase 0); don't promote the study as it stands.

| Component | Changes from the study |
| --- | --- |
| `LeadOutline` | One-line rows. The caption shows only while open. A lead cap with “N more leads”. Children rendered with **`TaskGroup`** for started tasks and a light row for planned entries. A fold row with a combined signal. “N done”. |
| `LeadHeader` / `LeadProgress` | A checkout chip with the commit. A review color. The “1 of 4 done · 2 ready” label. Shrink order. |
| `LeadTasks` | No waiting strip. States from §3. Banners for stuck or failed. Queue reasons. |
| `LeadPlan` | No live glyphs after start. The `adopted` row copy. |
| `LeadWake` + **`LeadActivity`** (new) | The collapsed Activity line, which expands into `LeadWake` rows and the one-line answers |
| `DecisionCard` | Kinds; the answer lifecycle states; conflict and withdrawn states; native radio group |
| `DecisionQueue` | Walks every Needs you item. Session items use the existing cards, or the Open-session fallback. |
| `WorkStart` | Labelled Start buttons, chips, per-lead autonomy |
| `LeadMark`, `Brief` | Unchanged, except `Brief` evidence may target an artefact |
| **`NeedsYouList`** (new, in `leads/` or `workspace/`) | The combined list model and rendering (§9.3) |

### 9.2 Stores (one instance per window; no global singletons)

- **`LeadsStore`**: lead summaries (paged, per project), the selected lead's detail and plan
  entries, disclosure and cap state, and optimistic ownership moves with rollback. It invalidates on
  `leadChanged` and `leadPlanChanged`, coalesces duplicate reads, rejects stale replies by scope,
  lead and version, and caps its cache to the visible and selected leads.
- **`DecisionsStore`**: the queue pages, per-decision answer lifecycle (draft → saving → sent →
  acted, or error or conflict), and the brief cache (bounded LRU). It invalidates on
  `decisionChanged`.
- The connection service stays connection-only. Platform calls go through the existing per-window
  scoped client.

### 9.3 Needs you

Extract the attention-row derivation inside `TaskList` into an exported pure function in the tasks
family, so `MachineWorkspace` can merge it with decisions and stuck items into one `NeedsYouItem[]`,
sorted by `since` (oldest first), with stable keys. `TaskList` keeps `attentionShortcuts` (already
added). `StatusSummary` and the rail tile counts include decisions.

### 9.4 `MachineWorkspace` composition

- The sidebar: head → `NeedsYouList` → `LeadOutline` (when the `leads` capability is present and
  the project has leads) → `TaskList`, filtered to tasks without an `ownerOrchestratorId`.
- The main area switches between session chat, lead view, `WorkStart` and `DecisionQueue`, using
  the existing main-area selection model. The selection is keyed so that stale async results for a
  previous selection are dropped.
- Panel tabs for a lead or a led task: Tasks, Terminal, Browser.
- Task actions menu: **Give to a lead ▸** (the open leads of the task's project). The led-session
  owner line holds Take over and Give back.
- Keyboard: ⌘N, ⌘L and ⌘I belong to the shell. Queue keys belong to the focused queue card.

### 9.5 Chat projection

- The backend marks update-started turns (`startedBy.kind = 'update'`, `eventIds`, `notable`). The
  renderer groups consecutive non-notable update turns into `LeadActivity`. Notable turns render
  `LeadWake` followed by the turn.
- Lead tool calls project to verbs (Started, Answered, Messaged, Wrote brief, Asked you, Merged) in
  the existing tool-heading projection.
- `ask_user` renders `DecisionCard` inline. `set_plan` together with `start_tasks` renders
  `LeadPlan`. `finish_goal` renders the goal row.
- Led agent sessions render the owner line, the `AgentAssignment` and the routed question card
  state (§4.7).

### 9.6 Related fixes in scope

- **`TaskHeader` shrink priority** (all tasks): the diff stat hides first, then the branch collapses
  to its icon, and the title shrinks last. The full title is in the tooltip.
- `PermissionPicker`: an `ariaLabel` input and an optional visible label.
- `Toast` placement: never cover card footers or the composer (the queue's Send, the owner line).

---

## 10. Phases

Every phase ships behind the engine's `leads` capability and an app setting, `leads.enabled`
(default off until phase 4 passes). Each phase lists its exit checks; report what passed and what
couldn't run.

### Phase 0: settle the design sources (documents and preview only, no production code)

1. Rewrite the brand book's Leads section (`docs/design-system/project/README.md`) from §3 and §4:
   the status table and order (§3.2), the sidebar (§4.2), one loud place (§4.1), the Activity line,
   the decision kinds and lifecycle, failure states, takeover receipts, WorkStart labels, and the
   keyboard table. Update open questions 14 to 20 with the answers in §15.
2. Update the 11 component specs under `docs/design-system/project/components/` and add
   `LeadActivity` and `NeedsYouList`.
3. Update the `/leads` study (`apps/renderer/preview/leads/`) to match: one-line leads, `TaskGroup`
   children, caps and fold signals, a 40-lead fixture across 3 projects with long similar names,
   failure, quiet and stuck states, the Activity line, the decision lifecycle with the
   exact-choice regression, a conflict state, takeover receipts with conditional Undo, per-lead
   autonomy, and focus handling.
4. Mark gallery v16 superseded by this plan wherever it is referenced.
- *Exit*: `pnpm desktop:lint` and `pnpm desktop:test` pass. A verified `report.json` from
  `pnpm desktop:capture --url http://127.0.0.1:4310` covers both themes, 1440×900 and a narrow
  window, reduced motion, the keyboard-only queue and the density check (§4.2), with the PNGs
  inspected.

### Phase 1: backend foundations

- The schema (§6.2) with generated migrations: orchestrators, plan entries, workspace ownership and
  role columns, notice extensions.
- The lead checkout (§6.4), `report-route`, cross-task report delivery, `report-builder`, the
  activity monitor (quiet, long command, stuck), plans with bases and limits, slot-free auto-start,
  ownership adopt and release (service and tests), and the authority gate.
- MCP: `lead_board`, `set_plan`, `start_tasks`, `message_agent`, `answer_agent`, `stop_agent`,
  `release_task`, `read_report`, `report_to_lead`, and the lead-caller behavior of
  `await_session_event`. `lead-instructions.ts`.
- *Exit* (integration tests with real modern Git and real runtimes where marked):
  - A lead starts three tasks, and three reports arrive with agents told **not** to report.
  - An agent killed mid-turn yields `failed`. A 15-minute command yields `long_command`, never
    `quiet`. An idle agent yields `quiet`.
  - A backend restart mid-delivery recovers with no duplicate start and no lost event.
  - A release mid-turn reroutes the report, and the old lead receives `task_released`.
  - `stacked` and `after_merge` bases start from the right commits.
  - Concurrent leads never write the user's checkout or each other's.
  - The harness matrix (§6.3) is recorded, and `canHostLead` is set from it.

### Phase 2: decisions and briefs

- The decisions, briefs and rules tables. `ask_user` (all three brief modes, dedupe),
  `draft_brief`, `write_brief`, `read_brief`, `withdraw_decision`, `add_rule`, `notify_user`
  persisted, `finish_goal`. Question routing and auto-escalation. Answer versions and conflicts.
- *Exit*:
  - A native question is answered by the lead, or escalated, answered and resolved at the source.
  - Elevenex's auto-escalation and the lead's `ask_user` for the same `pendingActionKey` give
    **one** decision.
  - Briefs stay within their bounds and the helper respects its budget.
  - No MCP call blocks.
  - Two concurrent answers produce one answer and one conflict.

### Phase 3: desktop surfaces

- Shared contracts and IPC (§8) with runtime validation and security tests. The stores. The
  promoted components. Sidebar, lead view, lead chat projection (Activity, notable turns), Tasks
  side view, WorkStart and `tasks.createWithSession`. Spend in ⋯. The `TaskHeader` shrink fix.
- *Exit*:
  - `pnpm desktop:lint`, `desktop:test` and `desktop:build` pass, with `tsc` negative IPC type
    tests.
  - A verified capture `report.json` covers both themes, narrow, reduced motion and keyboard.
  - The Electron smoke test passes.
  - Dogfood: one real lead on this repository runs a multi-task change end to end.

### Phase 4: Needs you, ownership and scale

- `NeedsYouList`, a `DecisionQueue` that walks every item, the decision lifecycle in the interface,
  Take over and Give to a lead with receipts and conditional Undo, the stuck and failure states,
  notifications, rules management, and optional drag to a lead.
- *Exit*: the acceptance scenarios (§11.2) pass in captures. A 40-lead, multi-project fixture keeps
  the sidebar and queue bounded and smooth, with paging, no full rescans and no frame jumps in the
  motion probe. Turn on `leads.enabled` by default.

### Phase 5: git and autonomy hardening

- PR and check events, push, PR and merge `approval` decisions with exact targets, the close preview
  and walkthrough, budget caps, and verification of the machine-wide limit under load.

### Phase 6: retire missions

- Migrate what is useful from `elevenex-agent/` (standby pre-warm). Remove the legacy
  `agent-control` surfaces and the in-memory human channel paths. This removal is authorized
  together with `apps/frontend`.

---

## 11. Testing

### 11.1 Layers

- **Backend unit**: `report-route`, `report-builder` (truncation, facts), coalescing (actionable
  events never dropped), the activity monitor with fake clocks (quiet, long command, stuck,
  auto-escalation, rebuild after restart), the authority table and the stale-ownership check, the
  decision state machine (drafting → open → answered or withdrawn; dedupe; versions), plan
  validation (cycles, overlap, base rules), brief bounds.
- **Backend integration** (real modern Git, runtime fakes that behave like harnesses, plus the real
  harness matrix): cross-task delivery to idle, busy and dead leads; restart recovery; routed pending
  actions; ownership changes during a turn; concurrent leads on one repository; slot-free starts;
  base commits.
- **Contracts**: IPC validation, stale-scope rejection, event cleanup, `tsc` negative tests, and the
  engine without the `leads` capability (the surfaces hide).
- **Renderer**: component specs (inputs, outputs, keyboard, accessible names, focus targets); store
  tests (stale replies, invalidation, optimistic rollback, answer conflicts); captures that reuse
  the `/leads` scenarios.

### 11.2 Acceptance scenarios (each a capture scenario plus an integration test where it applies)

1. **First use**: start a task, then a lead, from the same draft. Use an existing branch in Task
   mode. Start a lead in Ask first and approve its plan. Start a second lead in Auto and check that
   both autonomy settings stay independent.
2. **Decision**: choose the **non-suggested** option and check that exactly that choice appears in
   the queue, the lead chat and the agent session. Exercise a failed save with Retry, a
   second-window answer (conflict), and a source that stopped waiting (withdrawn). Navigate the
   whole queue with the keyboard only.
3. **Ownership**: take over while the agent is editing and a sibling has a routed question. Check
   that the task keeps its identity and selection, questions now come to you, and the receipt lists
   the dropped queued messages. Undo, then take over again, let a new event happen, and check that
   Undo has become Give back with its consequences.
4. **Recovery**: restart after an assignment is accepted and after a decision answer is saved. There
   must be no duplicate start and no missed question, and a dead lead must reach the stuck state
   with Retry working. Cover a long quiet command, lost network, and a harness without live
   steering (the update is queued).
5. **Scale and density**: 40 leads across projects with long similar names, several repositories,
   questions in your own tasks, failures and hidden tasks. Use a narrow window in both themes.
   Check that arriving work preserves selection and scroll, that a waiting decision can be found
   with the Tasks panel closed, and that your first task is visible at 1440×900.
6. **Silent wakes**: 12 updates with no message for you collapse into one Activity line. One
   decision in the middle splits the run and renders in full.

---

## 12. Performance and bounds (summary)

- Sidebar: `leads.list` returns summaries only, and tasks come from the existing workspace stream
  filtered by owner. Per lead, at most 40 plan entries and 10 open decisions. The board is about
  4 KB, an update message about 2 KB, a report 1,500 characters inline and 8 KB on request.
- Events coalesce over 3 s, and the reconciliation is incremental by version. There are no full
  rescans, no fetch per lead and no git process per poll.
- Timers are in-process, rebuilt from indexed rows. Notifications coalesce over 30 s.

## 13. Risks

| Risk | Mitigation |
| --- | --- |
| Leads burn tokens on wakes | Coalescing; first lines only in updates; `lead_board` instead of transcripts; silent turns allowed; spend visible from phase 3; budget caps |
| Leads decide too much or too little | The authority gate; scoped and revocable rules; Activity shows what the lead answered alone |
| File collisions across tasks | Declared `scope`, overlap warnings, base rules, merges through the existing git jobs |
| The lead's context grows | State lives in the database; `lead_board` is authoritative; briefs and reports by id; compaction is safe |
| Read-only differs by harness | The harness matrix and `canHostLead`; a private snapshot checkout, so a violation can't touch your files |
| 40 leads overwhelm the sidebar | One-line rows, caps, fold signals, “N done”, paging; the density capture is a phase exit |
| Disk use from many lead checkouts | Shared object store; release on close; measure, and revisit a shared snapshot only if needed |

## 14. Out of scope (follow-ups)

- A task row that opens its last conversation directly (the one-session shortcut). If it's wanted,
  decide it separately for **all** tasks, with a stable title action and a separate chevron.
- A branchless standalone session listed under a lead.
- A dedicated Needs you tile in the rail (revisit with real use at 20+ leads).
- Nested leads.

## 15. Answers to the brand book's open questions 14 to 20

14. Name: **Lead** in the interface, `orchestrator` in code.
15. **One New** button with a Task · Lead switch. Task mode is the default way to start a task, and
    `NewTask` sits behind the branch chip.
16. A lead **never changes** a checkout. It reads a private, fresh snapshot, and every edit is a
    task.
17. **No nested leads.**
18. An agent question unanswered by its lead goes to you **after 10 minutes**, once, with an
    Elevenex brief, and the lead is told.
19. Needs you stays a **sidebar area plus ⌘I**.
20. Decisions **don't expire**. Let the lead decide is one key, for questions only.

Engineering defaults: a lead uses the strongest model of its harness, and its tasks use the
`taskPreset` chosen in WorkStart (Sonnet-class by default). The brief helper uses the task preset's
light model.
