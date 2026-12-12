Elevenex is an agent-first workspace: people start tasks, agents work in them, and the interface tells you at a glance what is running, what needs you, and what is ready to review. The look is cool glass: slate neutrals layered over a canvas, one teal accent, and calm, dense type. Build every screen from `tokens.json` and the components here; never hard-code a value the tokens name.

## The model, in the interface's words

- **Project**: a workspace holding one or more repositories, shown by its own logo or a face (two letters, an emoji or an icon, on its color). Work across all of them in **All projects** (⌘0), or open one project (⌘1–⌘9) to focus on it; **Focus mode** also mutes the other projects' badges until you leave it.
- **Task**: a unit of work you open, work on with agents, and **close** when it is finished. Each task has its own **branch** (named from the task, easy to rename, or an existing branch you pick) and a **workspace**: a ready checkout taken from the project's pool, chosen or set up for you. Say *task* for the work, *branch* for its git branch and *workspace* for where its files live; *worktree* appears only in Manage workspaces.
- **Stage**: where a task is in its life: Planned, In progress, Waiting, Closed. Many tasks live side by side in different stages.
- **Link**: a task may be linked to a pull request and/or a ticket, at creation or any time later, or to nothing at all. Links are optional and never nagged about.
- **Sub-task**: a short-lived branch off a task (or off another sub-task), with its own workspace and sessions, to tackle one thing (a bug, a spike) and merge right back into its parent. It's not a separate task: it lives in its parent's tree and has no stage of its own. Nor does it have a screen: like a task, it only groups sessions, and you only ever look at a session's chat. Above a session in a sub-task, the header names the sub-task and its parent (`TaskHeader parent`).
- **Session**: one agent conversation inside a task. A task holds many sessions.
- **Fork**: a new session copied from another at a chosen message, with full history; it can diverge and change files.
- **Side chat**: a short thread branched from one message to ask a follow-up; it is not added to the main session's context and does not edit files. It can be promoted to a fork.
- **Mention**: `@` a session, task or file in a message to hand its summary, outcome or contents to the agent.
- **Agent**: a harness (Claude Code, Codex, a local runner), a model, a thinking level and optionally fast mode. A **preset** saves that mix under a name; you pick one with a single click when a session starts. During a session the harness stays fixed (fork to change it); model, thinking and fast mode can still be adjusted.
- **Plan / Code**: Plan reads and proposes without editing; Code makes changes within the **permissions** (Ask first, Auto-edit, Full auto).
- **Machine**: where the engine (the backend that runs the agents) lives: **This Mac**, a **server** reached over SSH, or **another computer** running Elevenex that you paired with. Each window runs on one machine; open another window to work on two. Say *machine* in the interface; *engine* only where it matters (downloading, updating).
- **Queue / Steer**: a message sent while the agent runs waits in the queue for the turn to end; **steering** hands it to the agent at its next step without stopping it.
- **Lead** (draft, see *Leads*): an agent you give a goal to. It plans the work, starts tasks and their agents, watches them, answers what it can and brings you only what it shouldn't decide alone. One lead per goal; many run side by side. Internally, an *orchestrator*.
- **Owner**: who drives a task: you, or one lead. A task has exactly one owner, its place in the sidebar says which, and it can change hands (Take over, Give to a lead).
- **Report**: what an agent sends its lead when its turn ends. It always arrives, whether or not the agent wrote one.
- **Decision**: a question a lead brings you, with its options (what each changes, its suggestion marked), what waits on it, and a **brief**: a short document that lets you decide in under a minute without opening a session.

## Content fundamentals

- Voice: calm, brief, specific. The agent reports; the interface labels. No exclamation marks, no emoji, no “Oops”.
- Address the person as *you*; the agent speaks as *I* in its own messages only.
- Sentence case everywhere: buttons, tabs, menus, titles. Overlines (`overline`) are the only uppercase text.
- Lead buttons with a verb, one or two words: “New session”, “Commit”, “Push”, “Fork from here”, “Approve”.
- Name sessions by intent (“Reproduce flake locally”), never “Session 3”. Agents propose names; people can rename.
- Status words are fixed: Running, Needs you, New reply, Done, Failed, Queued.
- Numbers over adjectives: “6 of 50 failed”, “+214 −38”, “2 to push”.

## Visual foundations

### Layers (the glass stack)

1. `canvas` fills the window. Regions float on it with `space-2` gutters; no full-bleed dividers.
2. `glass` for chrome that frames the work: the project rail and the sidebar. Use the glass tint, `shadow-glass`, and `radius-lg` on the solid canvas. Reserve backdrop blur for overlays over visible content.
3. `surface` for where the work happens: the main chat and the side panel, also `shadow-glass` and `radius-lg`.
4. `surface-raised` for things you act on inside a surface: the composer, the person's messages, the selected row, menus (`shadow-raised` or `shadow-pop`).
5. `surface-sunken` for wells: terminal, code, tool steps, hovered rows, tab tracks.

Separate with layers and gutters first, `line` hairlines second, and never with heavy borders. `line-strong` is for control outlines only.

### Color

- `accent` (Tide teal) is the only brand hue. It marks the primary action, selection, focus, links and running work. Use at most one `accent` fill per region.
- Text is `ink` or `ink-muted`; both hold 4.5:1 or more on canvas, glass and every surface in both themes. Put `accent`, `attention`, `review` and `danger` text only on the surfaces or their own `-soft` ground.
- Fills that carry text pair with their `on-` token: `on-accent` on `accent`, `on-project` on `project-*`.
- Project hues (`project-ocean` `pine` `plum` `rust` `steel` `rose`) identify projects that have no logo: monogram tiles and the switcher. Never use them for status or actions.

### Status (the core of the product)

| State | Token | Glyph | Means |
| --- | --- | --- | --- |
| Needs you | `attention` | diamond with a bang | blocked on a question, a permission or a decision |
| Running | `running` (= `accent`) | spinning ring | an agent is working |
| New reply | `accent` | small solid dot | finished a turn you have not viewed; clears when the latest chat is visible |
| Done | `done` (= `ink-muted`) | check circle | finished, latest reply viewed |
| Failed | `danger` | filled cross | stopped on an error |
| Queued | `ink-muted` | dashed circle | waiting to start |

- Every status shows its glyph (`StatusGlyph`); color is never the only signal. Badges add the word.
- A session in a lead's task that asked its lead (not you) shows ◇, an outlined diamond in `ink-muted`, named “Waiting for *Checkout revamp* to answer”. It turns ◆ *Needs you* only if the lead brings the question to you, or after 10 minutes without an answer.
- *Quiet* is a still ring in `ink-muted` with “quiet 14m” (no activity and nothing running); it sits in Running's place, so a long build never looks failed. *Ready for review* shows the PR chip (“#1931”); it is never *Done*, which means merged or closed with an outcome.
- Loudness follows urgency: only *needs you* tints a whole row (`attention-soft`) and puts a count on a project tile. *Done* is deliberately quiet.
- Order is fixed wherever states are listed, counted or chosen as a row's one signal: needs you, failed, running (quiet included), asked lead, new reply, ready for review, done, planned. A row shows the first that applies; its tooltip and accessible name carry the rest (“Remove v1 coupons, working for 6 minutes, pull request #1931, new reply”).
- Diffs use `diff-add` and `diff-del` with their `-soft` line grounds, always with + and − signs; the changed words inside a changed line sit on `diff-add-strong` / `diff-del-strong`. Code in the changes view is colored with the small `code-*` palette (keyword, string, number, function, comment), checked at 4.5:1 on every surface and diff ground.

### Task stages and links

Sessions are circles, tasks are rounded squares: a task's stage never borrows a session glyph or a status color.

| Stage | Glyph (`StageGlyph`) | Means | Moves automatically when |
| --- | --- | --- | --- |
| Planned | dashed square | created, not started | saved from New task without starting |
| In progress | square with a bar | being worked on | a session starts |
| Waiting | square with a pause | parked: on review, CI, a person, or by choice | a PR is open and nothing runs |
| Closed | filled square with a check | finished and archived | you close it (a merged PR suggests it) |

- Stages are neutral (`ink`, `ink-muted` on `surface-sunken`); people can always change one from the `TaskStage` pill.
- Links show as `LinkChip`: the PR or ticket key in `mono-meta` with its live state. Only *checks failing* (`danger`) and *merged* (`accent`) take color; a merged PR turns Close task accent.
- Closing stops running sessions, archives the sessions and cleans up the task's files; unpushed work is called out first (`CloseTask`). Closed tasks can be reopened.
- A task with no links is complete as it is; “Link PR or ticket” stays a quiet ghost.

### Type

- Instrument Sans for the interface (`ui` for controls and rows, `body` for chat, `title` for the task header, `caption` for metadata, `overline` for sidebar section labels), Geist Mono for code and identifiers (`code`, `mono-meta`). Both load from Google Fonts.
- One `display` line per screen at most (empty states, the project title).
- Use tabular numerals for counts and diff stats; PR numbers (`#482`), ticket keys (`PAY-212`), branch names and commands always set in mono (`mono-meta`, `code`). Model and preset names stay in the interface face: they are names, not identifiers.

### Space, size and radius

- 4px base: `space-1` 4 · `space-2` 8 · `space-3` 12 · `space-4` 16 · `space-6` 24 · `space-8` 32.
- Shell sizes are tokens: `rail-width`, `sidebar-width`, `panel-width`, `chat-max`, `row-height` (32), `control-height` (30).
- Radii nest: a region at `radius-lg` holds rows and buttons at `radius-sm`, chips at `radius-xs`; cards and menus use `radius-md`; badges are `radius-full`.

### Layout: agent first, never cluttered

- At most four regions: project rail, sidebar, main chat, one side panel. No top app bar; ⌘K opens the command palette. Above them, the window's own title bar holds only the window controls and the island (`TitleBar`, `TitleIsland`), which names the window's machine.
- The rail switches scope: All projects on top, then each project. In All projects, task rows carry a small `ProjectMark`; inside one project they don't.
- The sidebar is an outline of tasks and their sessions (`TaskList`), built for many sessions per task:
  - **Two levels that never look alike.** A task is a 34px header row: its project's mark (in All projects), the title in 13.5 semibold, and its signal (the PR, branch and workspace live in the task header). A session is a lighter 28px row, 12.5 regular, under a thin guide line. The task header stays pinned while you scroll its sessions.
  - **Grouped by stage, in this order:** IN PROGRESS, WAITING, PLANNED, each counted. Waiting and Planned tasks start folded; closed tasks leave for the Closed list at the foot.
  - **Working sessions first, finished ones folded.** Needs you, running, to review and queued sessions are listed in the order they started; done ones fold into one “N finished” row per task. Forks and side chats sit at the same level, marked by their icon.
  - **Needs you is marked, never moved.** The session's glyph turns `attention` and its task shows “◆ 2”; tasks keep their place. No approvals or actions live in the sidebar: you answer in the session, with its context. To see only what needs you, the Needs you count in `StatusSummary` filters the list, and clearing it brings everything back.
  - **More sessions are one click away:** the task you're in ends with a quiet “+ New session” row and keeps its “+” shown; other tasks show their “+” on hover. ⌥⌘N starts one in the task you're in.
  - **A task shows at most 5 working sessions** (a setting). The earlier ones wait above one quiet row, “› 9 older”, shaped like “N finished”, and the first row under it turns muted. Each click brings back 5 more, scrolling in from under that row; Show fewer scrolls them away. A session that needs you, the open one and a new one always show. Hidden is never finished.
  - **Archiving a session is one click on its row:** the archive button takes the place of its diff or time on hover. A running session asks first, in place: the button stretches into a red “Stop and archive” and a second click confirms; everything else goes at once, with Undo in a toast. Archived sessions keep their conversation and change nothing on disk.
- The task header (`TaskHeader`) has two rows: project mark, title, stage pill, then Close task (always there: a quiet “☑ Close task” in muted text, accent once the work looks finished) and, after a thin line, the panel toggle; below, the branch (`BranchChip`: click to rename, hover to copy), the links, a short meta and the `GitBar` (its one next step, or “Up to date”).
- New task (⌘N, or paste a ticket or PR link) opens `NewTask`, a small card you drive with the keyboard: **1 Name ↵ 2 Branch ↵ 3 From ↵**, shown as numbered rows that all stay visible (open step expanded, done steps checked, upcoming ones showing their default). Each step arrives with an answer highlighted (the branch from the name, the project's default base), so typing a name and pressing ↵ three times creates the task; ⌘↵ creates at any step, ⌥↵ saves as Planned. The footer shows no key hints: Save as planned on the left, and one main button that does what ↵ does, **Next ↵** until the last step, From, then **Create task ↵** (as in New project). An existing branch still goes on to From, which says it isn't needed. The branch step is one field that finds or creates (`BranchPicker`): matching branches below, **Create** on top when the name is new. Workspace (automatic) and Link (optional) are rows, not steps. The task opens on its first session at once while the workspace finishes setting up; there is no prompt field.
- **New project** (`NewProject`) is New task's shape for a project: **1 Repositories ↵ 2 Name ↵ 3 Look ↵**, under a head that says what it is, "dev-box / New project". Repositories is one box: the ones you've added as rows, then the field where you add one, which the machine answers folder by folder (nothing is scanned). The name starts as the first repository's; the look is letters, an emoji or an icon on one of six colors. The footer holds one button and no hints: **Next ↵** until Look, then **Create project ↵**. A machine with no project opens on this card alone, over the app out of focus, and Create sends the face home (see Motion). Later, the rail's + opens it in a `ModalLayer` that grows out of the + tile, and Create simply pops the project into the rail: the card leaves, the tiles below slide down, the new tile springs in with one ring in its color, and the project opens. Either way it opens on New task, never on a task named for you.
- Side views (Terminal, Code, Changes, Actions, Browser) share one panel, switched by `PanelTabs`; only one is open at a time and the panel closes to give the chat its full width.
- A new session opens on `SessionStart`: the task line (name, branch, workspace setup progress), “What should we work on?”, the presets as cards (one click or ⌥1–⌥9, the task's last preset preselected), and the composer. No menu stands between you and a preset. Forks and side chats skip it and inherit their parent's agent.
- The composer sits at the foot of the chat, no wider than `chat-max`, and holds every agent control (see below).
- The **Changes** side view is a pull-request-style review (`DiffReview`): every changed file in one scroll with a few lines around each change, more context on demand, files you mark Viewed, a file list to jump with, and Full files to read changes in their whole file. **Wider review** (the expand icon in the panel header, ⇧⌘R) lets the panel take over the chat's place for a while, with the file list in a column; Esc or the same icon brings the chat back. Lines load as files come near, behind skeletons sized from the counts.
- **Sub-tasks** start from where you are:
  - **Entry points:** a message or session (⋯ → Fix in a sub-task), the branch chip's menu (New sub-task from here), or ⇧⌘B.
  - **The name** comes from what you ask, and you can edit it.
  - **The base** is the parent branch's latest commit. Your uncommitted changes stay put unless you choose to bring them.
  - **In the sidebar,** they sit in the parent's tree at one indent, whatever their depth (`TaskGroup`). The mark steps down once per level (capped at three), the sub-tasks around the selected session light up, and hovering one lights its path and names it.
  - **The way back** is the git button: Merge into <parent> (`GitBar mergeInto`).
- **Several repositories in a project.** A project can hold several repositories; a task works in exactly one. With two or more, tasks carry a `RepoTag` in the sidebar and the header, and New task asks which one as step 2 (preselected). With one, nothing shows. Adding a repository is a setup step, never on the main path: in the project's ⋯ (Add a repository…) and in project settings.
- **The project's ⋯** (in the sidebar head, next to New task): Project settings… ⌘,, Add a repository…, Closed tasks; then Archive project (no confirm, Undo in a toast) and Delete project… (confirms what goes and what stays; the repositories on the machine are never touched). **Project settings** (`ProjectSettings`) is a `Sheet`: the project and its sections (General, Repositories, Tasks, Agents, Git) listed on the left, and every section in one scroll on the right, the face and name first. The list follows the scroll (its highlight glides to the section you're in) and a click scrolls there. Without room for the list (the sheet under 680px), the same scroll gets a sticky tab strip instead. A × closes it (Esc too): changes apply as you make them, so there's no Done or Save. Delete confirms with `DeleteProject`. The menu is `ProjectMenu`.
- **Git jobs.** Merging, syncing and pushing are jobs Elevenex runs itself, in three rungs:
  1. **Do it:** sync, rebase, regenerate lockfiles and generated files, run the project's checks, merge, clean up. No agent, no session. The git button shows the step (“Merging · 2 of 4”); its menu lists the steps with Cancel (`GitBar job`).
  2. **Start a session** when the job needs judgement (a real conflict, a check that breaks after syncing): one session for the job, where the work is (the sub-task), named for it, marked ⚡ (`SessionRow kind 'auto'`), on the project's light Git helper preset, opening on a `JobBrief` (what happened, what to do, when to stop). It's a normal session you can open and talk to, and it ends itself when the job's done. You aren't moved; a toast offers Open.
  3. **Ask you** only when that session can't decide: its row shows ◆, the task counts it, and the git button reads “Merge waiting on you”.
  - **Your sessions are yours.** Elevenex never posts in them, steers them or interrupts a turn, and no session speaks for a task. A merge changes the task's files only when it's safe: if a running session is editing the same files, the merge waits (a step in the menu).
  - **After a merge you stay where you were.** The sub-task's sessions now belong to the task (the header becomes the task's); messaging one carries on, on the task's branch. A toast says what merged, with Undo.
  - **Per project:** start helper sessions Automatically (default), Ask first (the toast has Start), or Never (the button opens the conflicts in Changes).
- Git is one button in the header (`GitBar`), the next step: **Commit 7** (files changed) while there are uncommitted changes, **Push 2** (commits waiting) once everything is committed, nothing but “Up to date” when there's nothing to do; the chevron holds the combinations (Commit and push, open a PR, sync). It never blocks a running agent.
- **Commit opens a panel** (`CommitPanel`): it grows out of the button, under it. The message comes first and is optional; an empty one is written after Commit (“Writing the message…”, then “Committing…”). Everything is committed by default, unstaged files too, with one checkbox for staged only. The files stay folded behind one line (count, lines, staged and unstaged). Opened, they show a filter, what needs a look, the 4 biggest changes and “Show the other N”; the rest scrolls in the same 6 rows, so the panel never grows. A file that may hold secrets is left out, with one inline Include it. Running sessions get one line, never a guess per file.
- Session actions (side chat, fork from here, copy) appear on hover or keyboard focus of a message, not as permanent chrome; with a message focused, S opens a side chat, F forks, C copies.
- Each agent reply is a `Turn` (see *The chat* below). The agent's moments sit inline in the chat, in the order they happen: thinking and messages between steps (inside the turn's thread), `ToolStep` rows (grouped when consecutive), `StreamText` for the reply, and the *Needs you* cards: `ApprovalCard` (run, edit, tool), `QuestionCard` (one question or several in a row; pick one, pick any, or write your own answer as the last option) and `PlanCard` (start coding). Answered cards collapse to one line. When the agent writes below what you're reading, `NewMessagesPill` offers the jump.
- Waiting is never blank: `Skeleton` after 150ms for lists and messages, `ProgressLine` for workspace setup and pushes, and optimistic rows for anything you just created.
- Confirmations that may need reversing are a `Toast` with Undo; everything else confirms in place (a check, a collapsed card).

### Leads

A lead lets you run a goal at the level you think about it (“make retries safe and drop legacy coupons”) while its agents do the work in tasks. You talk to the lead; the lead talks to its agents. With ten leads running, what reaches you is a short queue of decisions, each one explained, and a sidebar that says what every goal is doing in one line. Leads sit next to the tasks you drive yourself; neither replaces the other. The settled product model is `docs/leads-orchestration-plan.md` (it supersedes gallery v16). Production components live in `apps/renderer/src/app/leads`; the `/leads` preview route composes them as a study, and `/lead-components` exercises the sidebar, header, plan, Tasks view and WorkStart on their own.

**One way in, two ways to drive** (`WorkStart`)
- **New** is the sidebar head's one primary button; ⌘N opens it as a **Task**, ⌘L as a **Lead**, and it otherwise opens on the mode you used last. It opens in the main area, composer first: a small **Task · Lead** switch, the mode's mark, “What should we work on?” or “What's the goal?”, one line on what the mode means, then the **ordinary composer**. Where it runs sits in that composer's toolbar: the project (a menu in All projects), the repository (a menu when there are several), then in Task mode the branch named from your draft “from main ⌄”, which opens an anchored branch search, and the agent; in Lead mode the session agent picker labelled **Default worker** and the labelled **Autonomy: Auto ⌄** picker, whose menu gives each level's one-line meaning. Switching keeps the draft, and nothing moves but the words.
- **The primary button is the composer's Send**, named for what it does: its accessible name and tooltip say **Start task** or **Start lead** · ↵. A failed start keeps the draft and shows the reason with Retry.
- **Pick by who should steer, not by size.** A task is you and one agent on one branch, steered as it goes. A lead plans the goal, runs tasks side by side and comes back only with decisions. When a Task draft reads like several pieces of work, one quiet line offers “This reads like several tasks · Give it to a lead ⌘L”; it never switches for you.

**Where leads live**
- **In the sidebar, between Needs you and your Tasks** (`LeadOutline`, shown when the project has an open lead): a foldable **LEADS** heading with its count; its + shows on hover and focus. **A lead row is one line, 34px**: chevron, `LeadMark` (the hub icon on its project's color, so it reads as a lead by shape and as its project by color, in All projects too), the goal in 13.5 semibold (clipped, full title in its tooltip and accessible name), then one aggregate signal: ◆ N decisions → ✕ the lead stopped responding → ⟳ N agents working → • new reply → “N PRs” → ✓ goal done. Clicking the row opens the lead's chat; the chevron folds it.
- **An open lead** shows its caption as a second muted line under the title (“1 decision · 2 working · 1 ready for review”, “Planning the work”, “Paused · 3 updates waiting”), easing in with `Fold` and `EaseSwap`, then its tasks **in plan order**. Started tasks are the **standard `TaskGroup` rows** (34px, sessions under them as in your own tasks): the same task looks the same whoever drives it. Planned entries are light 28px rows: dashed ○, title, then “next”, “waits for *Idempotent retries*” or “queued · 6 of 6 running”. Every open task shows; merged, closed and cancelled tasks fold into “N done” at the end. Nothing reorders when a status changes. While you scroll through them, the open lead's row sticks under the LEADS heading, so you always know whose tasks you are reading.
- **Open by default** while the lead or one of its tasks is selected, folded otherwise; your explicit fold wins and persists. **Every open lead** shows in start order; further pages load as you near the end. A lead stays in place after completing its goal and moves to Closed when the user closes it. Folding LEADS keeps its combined signal (“◆ 2 · ⟳ 9”) on the heading.
- **A task has one owner, and its place says which.** A lead's tasks live under it and never again in your Tasks. Take over and Give to a lead move a task between the two places; nothing else in the sidebar moves.
- **The lead's conversation is the main area**: `LeadHeader` in the task header's place and 47px shape: `LeadMark` md, the goal, the repository chip naming where its tasks run, then `LeadProgress`, ⋯ and the panel toggle. When the header narrows, the progress label goes first, then the chip collapses to its icon, and the title shrinks last. ⋯ holds Rename · Autonomy ▸ · Task limit · Rules (N)… · Spend · Pause or Resume · Close lead…. Autonomy also sits in the composer's labelled `PermissionPicker`, reflecting the lead's stored level.
- **`LeadProgress`** is one pill per entry in plan order: `running`, `attention`, `danger`, `review` (ready for review), muted ink (done) and a dashed outline (planned), then “1 of 4 done · 2 ready” (a zero ready part is omitted). Tasks you took over leave the bar; its tooltip and accessible name list every state.
- **Goal completion** adds a quiet “Goal complete” badge beside the lead title. It can show the completion time or indicate follow-up work. When space is tight, the badge keeps its main label and can move under the title. The composer remains available for follow-ups.
- **Its tasks are a side view** (`LeadTasks`, the first `PanelTabs` tab for a lead or one of its tasks, “Tasks”): a one-line summary with count nouns (“4 tasks · 1 waiting on you · 1 working · 1 ready · 1 next”), then a card per entry **in plan order**, with no separate waiting strip. Each card: the agent's mark, the title and its state in words (“Working · 6m”, “Running `pnpm test` · 22m”, “Quiet · 14m · nothing running”, “Waiting on you · Decide →”, “Asked the lead”, “Ready for review · #1931”, “Failed · Retry?”, “Queued · 6 of 6 running”, “Up next · after 1 and 2”), then its live line (or the error's first line), then branch, diff and PR in `mono-meta`. Hover or focus replaces the state with Message, Take over and Stop; Message opens a field under the card whose draft survives a failed send, and its lead sees what you send. A stuck lead shows a banner above the cards, “*Checkout revamp* stopped responding · Retry”. It opens with the lead at 1280px and wider once the lead has a task (an empty plan keeps the chat's room); otherwise `LeadProgress` opens it.
- **Each thing is shown once, at its level.** The sidebar says where to look, the Tasks view says how each task is going, and the chat says what happened and why. Only the Needs you row is tinted; a lead or task row with ◆ is not. The plan card in the chat is a record, not a second live board.

**Talking to a lead**
- **The first reply is a plan** (`LeadPlan`, inside the reply): the tasks it will start, numbered, each with a one-line brief, and what comes after (“after 1 and 2”). In **Ask first** it waits on **Start N tasks** (and Change); otherwise the tasks start and appear in the sidebar. Once started the card is a **record** with no live status glyphs: a row opens its task, and a task you gave the lead appears as “Given by you: …”. Re-planning adds a new card in a later reply; history is never edited.
- **Silent updates collapse into one Activity line** (`LeadActivity`): consecutive turns that Elevenex started with an update and that produced nothing for you read “◌ 4 updates · Answered 2 · Started 1 · last 3m ago ›”. It opens in place onto each update's rows and the lead's one-line answers, its count rolls as more arrive, and the line itself never moves. A message from you or a notable turn closes it.
- **Notable updates render in full** (`LeadWake`, then the turn): a turn that creates a decision, a plan, a goal-done row, a milestone or a lead failure. The well holds one row per event: the agent's mark, the task, what happened (Reported, Asked, Failed, Went quiet, Long command, You wrote, You answered, Given to the lead, You took it over, Started) and its one-line summary; a row opens in place onto the full report and Open session. The backend marks which turns are notable; the interface never guesses from text.
- **The lead says what it did with verbs** in its thread: “Started *E2E checkout tests*”, “Answered *E2E checkout tests*”, “Messaged *Remove legacy coupon flow*”, “Wrote brief · Who still calls /v1/coupons”, “Merged *#1931, #1932, #1933*”.
- **While it waits, it says so**: under the last turn, “⟳ Watching 3 tasks · wakes when one reports or asks”, “Paused”, “Waiting for your decision”, or “Stopped responding at 14:02 · Retry”. A lead never polls; you never see it busy for nothing. When an open decision's card has scrolled away, the chat's pinned reminder says “1 decision waiting · Answer”.
- **When the goal is done, it says so once**: a calm row under its last turn, “✓ Goal done · 3 tasks · 3 PRs merged · 1 decision from you · 52 min”, with Keep it open and **Close lead**; while PRs still await your review it reads “Ready for your review · 3 PRs” instead. Closing keeps its chat, tasks and branches in Closed and offers Undo; a lead with open tasks asks first whether to stop them or make them yours.
- **Autonomy** (per lead, set in `WorkStart`, changeable from ⋯ or the composer; never window-global): **Ask first** shows you its plan before any task starts. **Auto** (default) starts tasks and answers its agents; it asks before anything is pushed or leaves this machine. **Full auto** also pushes and opens draft pull requests. Merging to the default branch, force-pushing and deleting a branch always ask, whatever the level.

**Decisions**
- **A decision is the one thing a lead asks you, and it is loud in one place only**: its Needs you row is tinted; the lead row and the task row carry an untinted ◆; the lead's chat holds the card; the plan card shows nothing.
- **`DecisionCard`** by kind. A *question*: ◆, the lead (a link), “via” the agent's task (a link to the turn that asked), its age and what waits on it; the question in one line; its `Brief`; the options as a radio group (five or fewer, each with its consequence, the lead's suggestion marked and never preselected, “Something else…” last); then ✎ Note, Next time let the lead decide these, Let the lead decide, and Send ↵ (“Pick one” until there is a choice). An *approval* names the exact action and target (“Merge #1931 into main · 3 files · checks passed”) with Decline and an action-named button (“Merge #1931”); a merge into the default branch needs that deliberate button, never ↵. A *plan* (Ask first) lists the tasks with Change and Start N tasks. A *stuck* question (the lead didn't answer within 10 minutes) adds “Tell *lead* to retry”.
- **An answer has a lifecycle you can see**: Saving… (the controls rest), then the card eases to one line that records exactly what you picked, “✓ You chose **Remove it now** · Sent to Checkout revamp”, which gains “· acted 2 min ago” once the lead has processed it. A failed save keeps your draft with an inline error and Retry. If another window answered first: “Answered in another window: Keep it behind a shim”, and nothing is recorded twice. A question that goes stale (its task changed hands, the agent answered itself) becomes “Withdrawn: …”. There is no Undo: **Add a note** opens the lead's composer with the decision quoted.
- **A brief is written for someone with no context.** `Brief`: what is going on and why it's yours (two or three sentences, numbers over adjectives), the evidence as chips you can open (a metric, a file, a session at its turn, a PR, a link, an artefact), and an optional excerpt of a few diff or log lines on demand. It says what it was written from and how long it takes to read (“From 2 sessions · 40 s read”). A helper writes it from bounded inputs so the lead's own context stays small; the brief is kept, versioned and linkable.
- **Needs you is one list for everything waiting on you** (`NeedsYouList`, at the top of the sidebar): a lead's decisions (◆ the question, then `LeadMark` · lead · task, plus “lead didn't answer” when Elevenex brought it), the questions of sessions you drive (the session, then project · task), and leads that stopped responding (✕ “Checkout revamp stopped responding”, then “3 updates waiting”), as two-line rows, oldest first, counted in `StatusSummary` and on the rail's tiles. Every item shows. Only these rows are tinted.
- **The queue walks all of it** (`DecisionQueue`, ⌘I or a click on a row): “◆ Needs you · 2 of 5” with K and J. A decision shows its card with Open *lead* · Open *session*; a question in your own session shows that session's card, or its question with Open session ↵; a stuck lead shows Retry and Open lead. After an answer settles (about a second) the next item comes up and is announced; the last leaves “Nothing waiting on you” with what is still running (“4 leads, 9 agents working”).
- **Answer anywhere, once.** The same decision shows in the lead's chat, in the queue and on the agent's own question card; an answer in any of them settles all three.
- **Let the lead decide** applies its suggestion (questions only). **Next time, let the lead decide these** adds a rule the lead keeps for this goal, shown in the settled line (“It decides these next time · coupon fallbacks in this goal”) and revocable from the lead's ⋯ → Rules; it's how the queue gets shorter over a day.

**Agents in a lead's tasks**
- **Their sessions are ordinary sessions**, with one difference: above the chat, a slim line says who owns the task. Led: “Led by *Checkout revamp*. It answers this agent and reports to you.” with **Take over**. Taken over: “Yours now. You took it over from *Checkout revamp*.” with **Give back**. The first message is the lead's `AgentAssignment` (what to do, **Done when**, what to **Report**).
- **When the agent asks, its lead answers first.** The question card stays in the session with its real options, muted but enabled, under “Checkout revamp is on it · you can still answer here”; the row shows ◇, not ◆: it isn't waiting on you. If the lead brings it to you, the card reads “Checkout revamp brought this to you · Open decision” and the row turns ◆. You can always answer right there; the lead is told.
- **You can talk to any agent.** What you send to a led task is shown to its lead (“Checkout revamp sees what you send here”), so the lead never works from a stale picture. To steer it yourself for good, take it over.
- **Tasks you drive are yours**: a lead never posts in them, steers them or interrupts them until you give one to it.

**What never happens**
- An agent that finishes without telling its lead: Elevenex reports every turn's end itself, with the agent's last answer, its facts (files, tests, PR) and whether it asked something.
- A lead that silently waits forever: an agent that goes quiet past its budget (no activity and nothing running), runs one command past its long budget, fails, or is stopped wakes its lead; a lead that stops responding, or whose updates can't reach it, shows ✕ on its row, “Stopped responding · Retry” as its caption and now line, a banner in its Tasks view, and a Needs you item with Retry and Open lead. Retry is safe to repeat.
- A pile of agents nobody watches: each lead has a limit on tasks running at once (6 by default), and closing a lead asks what to do with its open tasks.
- A task with two owners: a task belongs to you or to one lead; changing hands is explicit and undoable.
- The checkout changing under you: a lead delegates repository inspection and edits to tasks in their own workspaces.

### The chat: what we show, how, and why

It reads like the chats people already use: **your messages are bubbles on the right; the agent's replies are on the left, its mark in a narrow 28px gutter**. Everything the agent says starts at one left edge, so the gutter alone tells you who is speaking. A reply always has the same anatomy, top to bottom: **work line → (thread) → answer → what it changed**.

The answer is what people came for; the work is the evidence. So a finished turn is quiet: **“Worked 4m 12s”**, the answer in full, then the files it changed. The facts behind the work line (“Edited 3 files +92 −12 · 200/200 passed · Ran 1 command”) fade in one by one when you hover or focus the reply, and stay while its thread is open. Unresolved failures never wait for a hover. On touch screens, where there is no hover, the facts are always shown.

The agent also talks while it works: it thinks, and it writes short messages between steps (“Reproduced: 6 of 50 runs time out, always while the mock is booting”). Those are the story of the turn, so the thread is built around them: **what the agent said is prose in ink; the steps under it are small muted rows.** Read only the prose and you know what happened; read the rows to check how.

Three levels, always in this order of prominence:
1. **Glance**: the work line, then its facts on hover (at most four: unresolved failures first, then files edited, the test result, commands run, files read). Enough to know *whether* to look.
2. **Thread** (`WorkTimeline`): the agent's messages, and one row per meaningful step under them, look-around steps grouped. A line runs down the gutter beside it, under the agent's mark.
3. **Detail**: a step's output, an edit's hunk, a group's file list, a thought's reasoning; inside the row, on demand.

| What happened | While live | Once finished | Why |
| --- | --- | --- | --- |
| Messages between steps (`say`) | Prose stays in order; the latest reply remains visible when work folds | In the thread, folded with it | It's the agent narrating its work; the answer is the conclusion |
| Thinking | `NowLine` “Thinking · <title>” with the last lines of the reasoning streaming, fading at the top | A row “Thought · <title> 9s”; the reasoning on click | Shows where its head is without making you read it |
| Reads, searches, listings | Grouped: “Read 3 files, searched 1 time” | Folded; “Read N files” only if room | Evidence, not news |
| Edits | Row with file and diff; hunk on click | Fact (files, +/−) and `FileChip`s under the answer | Changes are the deliverable |
| Commands, tests | Stable chronological row while running and after its result; output on click | Test result as a fact; commands counted | Verification builds trust |
| A failure it got past | Shown as it happens | Struck through, tagged “passed later” or “fixed”; not a fact | Once fixed it's history; keeping it red cries wolf |
| A failure on purpose (reproducing a bug) | Neutral, tagged “reproduced” | Neutral; not a fact | It's the plan working, not a problem |
| A failure it didn't get past | Row in `danger` | First fact, in `danger`, always visible; the turn may end *Failed after…* with Retry | You must know |
| Approvals, questions | *Needs you* card | One line, kept in place: “Approved · pnpm prisma migrate deploy” | Decisions are history worth reading |
| The answer | Streams, words un-blur in | Always in full, in every turn | It's the point |

- **Live, the thread keeps the latest thing the agent said and the last four steps.** Everything earlier folds into “N earlier steps” (never for a single row: folding one row saves nothing). The work line counts steps, not messages, and holds Stop.
- **Fold the work, never the words.** Answers and your messages are always shown in full, in every turn; only the steps fold away. No “Show more”.
- **Remember what a reply answers.** When a long reply pushes your message out of view, `ChatScroll` pins it at the top of the chat: “You asked”, its first two lines, Back to your message (scrolls there and rings it once) and Hide (for that message). It follows the exchange you're reading and leaves when the next message comes up. The pin is the only shortened copy of a message, and it's a reminder, not the message.
- **Say it in verbs.** “Ran `pnpm test`”, “Edited `payments/retry.ts`”: never raw tool names, JSON, or internal ids. A thought gets a short title (“Backoff or a longer delay”), not its first sentence.
- **Numbers over adjectives**, durations only above a second, mono for paths and commands.
- **Live is calm.** One `NowLine`, one shimmer, one breathing ring (on the agent's mark).
- **The fold is the reward.** When a turn finishes, the thread folds into the work line in place, the answer completes, and the changed files appear. Nothing jumps elsewhere.
- **Actions stay out of the way.** Side chat, fork and copy appear at the end of the reply's footer on hover or focus, beside Review; your message's time appears under its bubble on hover.
- **Long sessions get a map.** From five turns up, `TurnNav` at the chat's edge marks turns that changed files (`review`), need you (`attention`) or are live (`running`).

### Rich replies: Markdown and what it embeds

The agent writes Markdown and `Markdown` renders all of it, in full. One convention does the rest: **an image line embeds, a link links.** `![caption](path)` shows the file itself (a picture, a recording, or an HTML page, by its type); `[text](path)` is a link (a file in the task opens in Code, a web link in your browser).

- **Text stays chat-sized.** Headings are 17, 15, then 14px; spacing is compact; code blocks are bare wells whose language and Copy appear in the corner on hover (always on touch screens).
- **Pictures are figures in the answer.** One is as wide as the reply (at most 380px tall) with its caption. Two sit side by side; three or more become a strip. *Before* and *after* shots of one screen become a single picture you wipe across. Clicking opens the viewer, which grows from the picture and shrinks back into it.
- **Recordings get a player in the answer.** Poster at its size, one play button, nothing plays by itself; the track carries marks from the test's steps.
- **Pages are live, sandboxed, and as tall as they are.** Up to 480px; a longer page shows its top with **Show the whole page**. The bar has Phone width, Reload and Open in the Browser view. No network, no access to your files or to Elevenex.
- **Nothing jumps.** Every embed has its final size before it loads (from the file's width and height, or the page's reported height, eased). While the reply streams, an embed appears once its line is complete.
- **Only what's near the view stays alive.** Pages far out of view unload and reload when they come back; their space is kept.

### Side views: Browser and Terminal

- **The Browser is shared, the driver is one.** The agent opens tabs and drives the ones it opened. Its tabs carry its mark, which breathes while it acts; its cursor glides to each target with a ring and a label; a bar says the step. Your click or keystroke takes over at once, and Hand back returns it. When it needs you (sign-in, 2FA, payment), it stops, says "Your turn", and never sees password, card or code fields. A site asking for a passkey or security key gets one sheet over the window (`PasskeyAsk`) that names the exact origin, waits for the key and explains a failure; a page's alert, confirm, prompt or leave prompt waits in a bar above the page and opens `SiteDialog`, which names the site from the tab URL and quotes its words apart from ours. The agent never sees any of it.
- **Point and ask** turns any element into a message with its source file and line: point (a thin indigo frame and one hint pill), pick (the ring locks in), ask (a small card comes out of the element and never covers it). It is yours, so it is `review` indigo, never the agent's teal. Errors in the page go to the agent with one click.
- **The Terminal is yours.** The agent's commands are tool calls in the chat and never show there. Tabs say what they're doing (running, serving on a port, failed, new output); + runs the project's scripts; a failed command is one click from Ask the agent.
- **Both belong to the task:** its workspace, branch and dev servers; they come back when you reopen it.

### The composer: every agent control, one row

One row of quiet controls under the input; everything else is one click deeper. Left: `ModeToggle` (Plan · Code), `AgentPicker` (shows the session's preset; adjusts model · thinking · fast; hidden on `SessionStart`, where the preset cards choose), `PermissionPicker` (hidden in Plan). Right: + `ToolsMenu` (attach files, mention, MCP servers), dictation, Stop while running, then Send (Queue while running).

| Do this | How |
| --- | --- |
| Send | ↵ (⇧↵ newline) |
| Queue while the agent runs | ↵; the message waits in `ComposerQueue` above the input |
| Steer (read now, no stop) | ⌥↵, or Steer on a queued message |
| Stop | ⌘. or the square button |
| Plan ↔ Code | ⇧Tab |
| Pick a preset (new session) | click a card, or ⌥1–⌥9 (⌘1–⌘9 stay for projects) |
| Adjust the agent | ⌘J |
| Mention a session, task or file | @ (opens `MentionMenu`) |
| Attach files | ⌘U, drop or paste |
| Dictate | ⌘D or the mic |

- Never add a button to the bar for a new capability; it goes into one of these menus.
- Icon controls carry no labels; tooltips give the name and shortcut.
- Chips that show a setting (agent, permission) are ghost buttons in `ink`; only the send button is filled.
- Fast mode adds a small `accent` bolt to the agent chip; there is no separate fast button. The chip also carries the `ContextMeter` ring, which turns `attention` at 75% and `danger` at 90%.

### Machines: where Elevenex runs

One machine per window. A window is always in one of three states, and they never mix:

- **Home**: no machine yet. New window (⇧⌘N) always opens here. Every machine is a card (`MachineHome`) in one stable grid: connected ones are drawn live in place with their status, not-connected ones are dimmed with what we knew last, dated. Cards never move when their connection changes. Home connects to nothing on its own.
- **Getting ready** happens on the machine's card on Home (`MachineCard`'s `busy`): connecting, installing, the engine downloading on first launch. The card says the step, a line along its foot fills, its dot breathes in `running`, and the island says it too. The machine opens only once it's ready, so the launch always opens onto the real app. Nothing from the machine shows before. **When it fails,** the card says so: amber (red only for safety, like a changed host key), one line on what failed, the bar stopped where it did, and Try again in the tag's place; the card is the action, and the island says it too. A download picks up where it stopped.
- **On a machine**: the app.

**Connections.** A server behind SSH is reached only when someone opens it. Every window on a machine shares one connection, and it lives only while a window uses it. One exception: a window that goes back to Home to change machine keeps its connection until you pick another, so changing your mind costs nothing. A paired computer opens without asking again; the computer that hosts shows who is connected, with Disconnect.

**Versions match.** The app only talks to an engine on its own version. When the app updates, the local engine updates at launch and a remote one the first time a window opens it, on its card like any getting ready. A window that's already on the machine has no card to wait on: it shows the update filling the window (`GettingReady`), and other windows keep working. If an engine is newer than the app (another computer's app updated it), the app asks to update itself.

**Connections heal themselves.** When the link to a machine drops, its sessions keep running there. The island turns amber and counts down to the next try (“dev-box · reconnecting in 3 s”), then says “Back online · nothing lost” and settles. The window stays readable meanwhile, and anything you type waits in the composer until it can send.

**The title island** (`TitleIsland`) names the window's machine at all times: its color dot, kind icon and name. It grows to tell machine news, one thing at a time (blocking states first: updating, connection lost; then events: someone connected; then the name), and shrinks back. Clicked, it opens the `MachinePanel`: the machine and Change on top, its connection and who else is on it, New window at the foot. Session news never goes there.

**On Home** (no machine yet, the first run included), the island keeps the same rule, one thing at a time, most urgent first, and a click always leads somewhere:
  - **Failed** (amber, “Couldn't reach dev-box”) or **getting ready** (“Getting ready 42%”, with its line): a click points at that card. Home scrolls to it, and the card springs a little and sends one ring in its state's color.
  - **“Back to dev-box”**, after Change while the window still holds that connection: a click opens it again, the launch running forward. It's Change's undo.
  - **“Machines”** at rest: a click opens Find (⌘O). On the first run, which has no Find, it points at This Mac, the card to open.
  - The first screen reads “Getting ready 42%” while This Mac's engine downloads, then “Machines”, or “Couldn't download the engine” if it fails; each click leads to This Mac's card.

**Opening a machine** launches it like an app on a phone (`MachineLaunch`): the card grows into the window while its face fades and the machine's view scales up inside; Home zooms in and blurs behind. A machine that isn't ready gets ready on its card first and tags itself “Will open”; once ready, its dot settles, its line says so, and it launches a moment later. The last machine you asked for wins; Home stays usable meanwhile. Changing machine runs it backwards to Home, then forwards into the new one. It's two steps on purpose: changing a window's machine is rare, opening another window is the common move.

**First run** is Home's first-run look (`MachineHome` `firstRun`), so the first screen is the one you'll come back to. The title asks “Where should your agents run?”. This Mac is the first card, its engine downloading on it; next to it, “A server” and “Another computer” are dashed cards that add one (`MachineAdd`). Open This Mac while it gets ready and it opens once ready; whatever you open launches the way every machine will, onto `NewProject`. It stays the first-run look until a machine has been opened.

**Editing and removing a machine** happen from its card on Home. Point at a card (or focus it): a ⋯ takes the tag's place, the tag stepping aside; a right-click does the same at the pointer. The menu (`MachineMenu`): Edit…, Open in a new window, Disconnect, Remove. Edit grows `EditMachine` out of the card: name and color, and for a server host, user, port and sign-in (changing where it is reconnects, on its card). Remove acts at once: the card collapses out, the others slide over, and a `Toast` offers Undo. Removing only forgets the machine (its card, its connection, the pinned host key); nothing on it is touched, so Undo is the safety net. A machine with a window open asks first, and its windows go back to Home. This Mac can be renamed, never removed; a paired computer is unpaired.

**Adding a machine** asks in a dialog over Home (`AddMachine` in a `ModalLayer` with `from`) that opens like a launch: its box grows out of the card or button you clicked, the card's face rides it and fades, the dialog scales up inside and Home recedes, on the launch's curve and time. Done, it runs backwards into the same place, where the new card now sits. A server reuses `~/.ssh/config` and the agent's keys (`HostField`), checks the host key once and pins it (`HostKeyCheck`), and installs into `~/.elevenex` without root. Pairing is a long text copied on one computer (`PairingText`) and pasted on the other (`PairPaste`), once. The dialog only asks: the new card gets ready on Home (other cards slide aside to make room, it grows in where it lands) and opens by itself once ready.

### States and motion

- Hover: `surface-sunken` under ghost items; selected: `surface-raised` + `shadow-raised`; pressed toggles: `accent` on `accent-soft`.
- Focus: `focus-ring` on every interactive element (2px surface gap, then 2px solid `accent`, 3:1 or more on every surface).
- Disabled: 45% opacity, no pointer events.
- Motion: see below.

### Motion

Motion explains change and never makes you wait. Timings and curves are tokens (`dur-instant` 80 · `dur-fast` 140 · `dur-base` 200 · `dur-slow` 280 · `dur-glide` 340 · `dur-deliberate` 420ms; `ease-out` to enter, `ease-in` to leave, `ease-glide` (a real spring, ≈4% overshoot) for anything that travels, `ease-spring` (≈12%) for small marks only). The springs are `linear()` curves sampled from a damped spring, so they settle naturally instead of snapping back. The `Motion` card shows each one live.

- **Never wait on motion.** Input is never blocked and every animation can be interrupted. Exits run at about two thirds of the entry time. Nothing a person waits on runs longer than `dur-slow`.
- **Small and close, a little playful.** Moves of 4–8px and a 0.94–0.97 scale; menus open from their anchor on the glide spring; presses go down instantly and spring back. Marks (counts, pips, checks, glyphs) may bounce; surfaces (cards, panels, dialogs) never do.
- **Alive while working.** The Running glyph rotates continuously at a constant speed. Chat pulses and the streaming caret settle after a brief cue. Reduced motion keeps the Running glyph still. A check draws itself once when work finishes.
- **Only what changed.** History and first paint never animate. Lists put `ex-live` on their container after first paint, so rows, glyphs and messages that arrive later reveal; expanding a task staggers its sessions 24ms apart (six at most).
- **Things glide instead of jumping.** Segmented thumbs, side-view tabs and the project rail indicator spring to the new choice; when a tab's label opens, the other tabs slide aside (FLIP) and the label un-blurs in; the rail bar stretches as it travels; the keyboard highlight in pickers glides from row to row (only when the selection moves: when the list itself changes size, as a step opens, the highlight stays fitted to its row); counts and diff numbers roll; the context ring and progress lines ease to their new value.
- **Changes of state are felt, once.** A status glyph plays its change: finishing bursts a ring and draws the check, needing you nudges, failing shakes. Something you just created flashes once in its list. Your sent message springs up from the composer. Newly streamed reasoning fades in.
- **Nothing pops, nothing jumps.** Content never appears or disappears in a single frame, and nothing below it is shoved. Four tools cover every case:
  - `Fold` for anything that opens and closes in place (a thread, a step's output, a thought's reasoning, a task's sessions, a new-task step, a turn's footer, the now line): height eases between 0 and auto, with the content kept mounted. Closing is quicker than opening (`dur-base` vs `dur-slow`): the content lifts 4px and fades on `ease-in` first, then the box closes, so you never watch text being sliced by the bottom edge. Opening, the content settles from −4px and fades in 40ms after the box starts. It clips only while moving or closed, so focus rings and hover fills spill out once it has settled, and closed content can't be tabbed into.
  - `MotionList` for lists that change while you watch (the live thread): new rows grow in (height first, then ink), removed rows fade then collapse; rows are keyed by their first step, so a read that becomes “Read 3 files” updates in place.
  - `AutoHeight` for boxes whose content swaps or grows (a reply streaming, an approval collapsing to “Approved”, the new-task card turning into “Created”): the box eases to its new height over `dur-base`, follows small steps as they come, and never delays the content.
  - `Presence` / `usePresence` for things that leave (menus, toasts, queued messages): kept for an exit animation, without taking input.
- **The sidebar moves like one surface.** Inside `FlipScope`, a task that changes stage travels to its new group, the selection highlight glides from row to row (across tasks too), a finished session slides out of the working list while the “N finished” count rolls, new tasks and sessions grow in, a closed task fades and its space closes while the Closed count ticks. Nothing reorders because a status changed.
- **Bridge the gaps.** When one action ends and the next hasn't started, the current tool becomes its result in the same row, so the next action does not collapse and reopen the activity region. When a turn finishes, the work line crossfades to “Worked …”, the mark's ring lets go, the thread folds, and the footer opens, all at once and all eased.
- **Motion never changes layout.** A wrapper added for motion (a fold, a height box, a list row) must lay out exactly like what it wraps: it carries its parent's gap and direction, sizes its column `minmax(0, 1fr)` so long rows still truncate, and adds no gap when closed. Checked with the layout diff, which compares every text, input, button, menu and row box of each preview before and after a change.
- **Checked by measurement.** The motion probe samples, after every frame, where the content below a component sits and flags any one-frame shift. A full live turn (thinking, messages, tool calls, finish) moves content at most 6px per frame; before this pass it jumped up to 117px at once. The sidebar, through the eleven moments of the `TaskList` card (needs you, answer, new session, finish, filter, clear, a task to Waiting, a close), moves no visible row more than 35px in a frame, and only while a task glides a long way back after the filter clears; nothing jumps.
- **A new project jumps home.** On Create, everything starts together and is done in about a second: the card dissolves, and a copy of the face travels along one bell-shaped arc, up over the title bar and down into its tile in the rail, never up again (`jumpHome`). One curve times the whole flight (`cubic-bezier(0.4, 0, 0.2, 1)`); the copy grows towards the top (about 1.2×) and shrinks back to the tile, like a cartoon jump, its shadow following the height. As it lands the tile squashes and springs back and one ring in its color goes out (`settleMark`). The name follows on a lower arc into the sidebar, and the window comes into focus around them.
- **The island grows, it never jumps.** `TitleIsland` measures its new content and springs its width and height to it (`dur-deliberate`, `ease-spring`); the new content blurs in 60ms later. One pill, one change at a time.
- **Opening a machine is a launch.** `MachineLaunch` grows the card into the window (560ms open, 500ms close, one curve for the box, the face and the view), with Home zooming in around the card and blurring behind. The longest motion in the system, and the only one past `dur-deliberate`: it carries a change of place, a few times a day. Every launch, whatever the machine, follows the same rules:
  - **It starts from the card, where you see it.** The card's place on screen is read before anything else moves, so a card that's about to change group or reflow still launches from where it was. It never starts from the middle.
  - **Home holds still.** While a machine is open or opening, nothing on Home moves; a card getting ready or about to open keeps its place. Home catches up when it shows again, and the card lands back where it now is.
  - **Only a ready machine launches.** Getting ready happens on the card; when it's done, the dot settles and the line says so, and the launch starts about 450ms later, from a card at rest.
- **A question comes out of what you picked.** In Point and ask the picked ring locks in with one ring going out, once; the question card grows from the element (0.96 and 4px towards it, `dur-base`, `ease-out`), under it or over it, and never covers it. A growing draft extends away from the element, so the edge beside it stays put. The hover ring snaps to the pointer instead of gliding (see the decision on pointer highlights).
- **A lead is calm unless it's thinking.** Its mark breathes one `running` ring only while the lead itself works; while it watches its tasks, the mark is still and the ⟳ count on its row says who works. Its caption eases to each new state (`EaseSwap`); the progress bar's segments ease to their new color and the done count rolls. An update arrives in the lead's chat as one well that rises 6px and fades in, then the turn follows. Answering a decision eases the card to its one line, folds the Needs you row out while the count rolls, and the next decision rises 14px into place (`dur-glide`, `ease-out`). Reduced motion: no ring, no rise; states apply at once. (Draft.)
- **The reminder slides, it doesn't pop.** `ChatScroll`'s pinned message slides down 8px and fades in, leaves on `ease-in`, and its text blurs in when the exchange changes; on first paint it's simply there.
- **A control that changes its label stays the same element and eases its width.** Git's one button (Commit 7 → Committing… → Push 2 → gone) is never swapped for another: its icon and label crossfade in place (`EaseSwap`) while its width eases on `ease-in-out` (sizes never spring). It only grows in or closes when there's a step to show or none: the empty pill grows out from the right and its label fades in once there's room (closing is the reverse), so text is never cut by a hard edge; right-aligned controls give way into the space beside them, so nothing else in the row moves.
- **Opening context never moves what you're reading.** In `DiffReview`, lines opened above a hunk grow upward while the scroll follows, so the hunk stays put; lines opened below grow under where you were. Switching Changes ↔ Full files keeps the change you were reading at the same height. Marking a long file Viewed from inside it moves to its start under the stuck header before folding, so nothing jumps. Lines that load late arrive the same way: in view the skeleton eases to the real height, and above the view the scroll absorbs the change.
- **The review takes over the chat, it doesn't cover the window.** Wider review eases the Changes panel over the chat's place while the chat recedes at its own width (no reflow): it steps back to 0.95 towards its left edge and fades to 70%, like the card behind a sheet, and its edge stays in view beside the panel, which casts `shadow-cover` onto it so the panel reads as on top. Pressing that edge brings the chat back: under the pointer the chat leans forward (0.96, a little more color) and its grabber bends into a chevron towards where the panel will go; a press settles it instantly. The rail and sidebar stay still. In and out are one motion: the review's file column and gutters open and close with the panel, never after it.
- **Modal surfaces recede the window.** A sheet or a confirm sits over the whole window, title bar included, and the window steps back: 98.5% scale, a 3px blur, a little less color, on the launch curve; it comes forward quicker on the way out (`ModalLayer`, `Sheet`, `useRecede`). Menus and popovers don't (they're anchored and light), and the machine launch and the lightbox keep their own motion.
- **Leaving is quicker than arriving.** Exits run on `ease-in` at about two thirds of the entry (`Presence` keeps an element mounted while it leaves, without taking input).
- **Optimistic first.** A created task, a sent message, an approval appear at once; skeletons only after 150ms, and replaced in place.
- **Change of place.** Switching session or project crossfades the main area with a 6px lift (View Transitions API); the side panel slides open and closed over `dur-slow`.
- **Cheap.** Animate transform and opacity only (plus the panel width); no layout-thrashing properties on hot paths.
- **Reduced motion means no movement.** Under `prefers-reduced-motion` all movement and loops stop and state changes apply at once; the shimmer becomes plain muted text.

### Motion decisions

The calls we made, and why, so the next person doesn't relitigate them.

- **Springs or easing curves for movement?** Springs. A cubic-bezier with overshoot (`back-out`) shoots past and snaps back in a fixed shape; a sampled spring decelerates into its overshoot and settles, which reads as physical rather than mechanical. Cost: `linear()` needs a recent engine; older ones fall back to plain ease, which is fine.
- **How bouncy?** Two levels only. ≈4% for things that travel (thumbs, indicators, menus) so it feels alive without wobbling; ≈12% for small marks so a count or a check has a little character. Zero for surfaces larger than a card: a bouncing panel feels like a toy and costs reading time.
- **Animate a tab's label by its width, or by moving the others?** Move the others (FLIP). Animating width re-lays out the row every frame and makes the thumb chase a moving target; with FLIP the layout changes once, everything slides from where it was, and the label un-blurs in 40ms later.
- **A highlight that follows the pointer across lists?** No, only the keyboard highlight glides. A pointer is faster than any animation, so a following highlight always lags; ↑↓ is where a glide helps you track the selection.
- **Celebrate when an agent finishes?** Only at the glyph: a ring burst and a drawn check, once. No confetti, no sound, no toast: finishing is frequent, and the sidebar already tells you.
- **Stream text letter by letter?** Text appears in chunks as it arrives, so readers can keep pace with the agent.
- **Animate history and first paint?** Never. Opening a session with 200 messages should be instant; motion is for what changes while you watch.
- **Animate height, or just fade?** Height, with `grid-template-rows` (0fr ↔ 1fr) for folds and lists and a measured height for swaps. A fade alone leaves the content below jumping when the space appears or goes, and a jump is what people notice. Cost: layout runs during the move, which is fine for the few elements that move at once.
- **Ease or spring for heights?** Ease (`ease-in-out` for folds, `ease-out` for content that grows). A surface that overshoots its height bounces the text below it.
- **How does a machine open?** Like an app on a phone: the card grows into the window on one curve (`cubic-bezier(0.32, 0.72, 0, 1)`, 560 ms open, 500 ms close), and the face, the box and the view are keyframed together so they never drift. A plain zoom or crossfade loses where the window came from; a non-uniform scale of the view stretches it. This is the one motion longer than `dur-deliberate`: it happens a few times a day and carries a change of place.
- **How does a new project arrive?** It jumps home: one bell-shaped arc into the rail, the size growing then shrinking, and a squash and a ring as it lands. We tried a curve with a lift then a swing (read as two steps), and a throw that landed on a spring (it went up, down and up again). One curve for the whole path, with the bounce only in the tile's landing, reads as one gesture and shows where projects live. The tile may bounce: it's a mark; the card never does.
- **Page transitions?** Only the main area crossfades with a 6px lift when you switch session or project; the rail and sidebar never move, so your bearings stay put.

### Keyboard

One meaning per shortcut, everywhere. Check this table before giving anything a new one.

| Keys | Does |
| --- | --- |
| ⌘0, ⌘1–⌘9 | All projects, then each project |
| ⌘N | New, as a task |
| ⌘L | New, as a lead |
| ⌘I | Needs you: go through everything waiting on you |
| J · K · 1–9 · ↵ · L | In Needs you, when no field has focus: next · previous · pick an option · send (never a merge approval) · let the lead decide. Single keys belong to the focused card. |
| ⌥⌘N | New session in the task you're in |
| ⇧⌘N | New window (opens on Home) |
| ⌘O | Find a machine (on Home) |
| ⌘K | Command palette |
| ⌘J | Adjust the agent (↑↓ through models, ↵ to choose, type to filter a long list) |
| ⌥1–⌥9 | Pick a preset on a new session |
| ⇧Tab | Plan ↔ Code |
| ⌘U · ⌘D · ⌘. | Attach · dictate · stop |
| ↵ · ⌘↵ | Confirm or next · do it now (create the task at any step; open a machine in a new window) |
| ⌥↵ | Steer (in the composer) · save as Planned (in New task) |
| S · F · C | With a message focused: side chat · fork · copy |
| E | With an editable user message focused: open its editor |
| ← → · Esc | In the picture viewer: previous · next · close |
| ⌘T · ⇧⌘C | In the Browser or Terminal (focused): new tab · point and ask (Browser; again, or Esc, to cancel) |
| ⇧⌘B | New sub-task from where you are |
| ⇧⌘R | Wider review: the Changes panel takes over the chat (again, or Esc, to go back) |
| ⌥↑ · ⌥↓ · V · F7 | In the Changes review: previous · next file · mark viewed · next change (⇧F7 previous) |

### Shadows

- `shadow-glass` for regions, `shadow-raised` for items on a surface, `shadow-pop` for anything floating. Dark mode leans on the 1px top highlight in each.
- `shadow-cover` for a surface that slides sideways over another, like the review taking over the chat: a short, soft fall-off leftward from the covering edge onto what stays in view, kept tight so the uncovered strip stays flat. In dark mode a 1px highlight marks the covering edge, like the top highlight.

## Iconography

- One line set on a 16px grid, 1.5px stroke, round caps and joins, `currentColor` (`Icon`). Use 16px in toolbars, 14–15px in rows and tabs, 13px for row-kind markers.
- Fixed meanings: `terminal`, `code`, `changes`, `actions`, `globe` (browser) for side views; `fork` and `side-chat` for branching a conversation; `branch`, `commit` and `push` for git; `close-task` (a ticked square) for closing a task, `archive` only for lists of closed things; `workspace` for workspaces; `expand` / `shrink` for Wider review; `expand-up`, `expand-down` and `unfold` for opening context around a hunk; `wrap` for line wrapping; `folder` in file lists.
- The bundled set is original and small. For icons it lacks, use Lucide at the same 1.5 stroke; flag any mismatch rather than mixing styles.
- No emoji (except a project face someone picked) and no filled icons; PRs and tickets show the `pr` / `merged` / `ticket` icons.
- `AgentMark` bundles the Antigravity, Claude Code, Codex, OpenCode and Pi logos
  for harness chips, menus, presets and reply gutters. Compact picker and preset
  controls use `currentColor`. Reply gutters use soft 28px tinted tiles. Claude uses
  terracotta on peach and Codex uses an app-inspired periwinkle gradient on a blue
  tint. Antigravity uses Google's full-color mark on a neutral tint. OpenCode and
  Pi use `ink` on a neutral tint. The theme-aware `harness-*` tokens define tile
  and identity colors independently of status and selection. Optical sizing
  balances the thin Claude rays against denser marks. Unknown harnesses use
  two-letter monograms on `accent-soft` in compact controls and neutral with
  `ink-muted` in replies. Reduced motion stops the live turn's teal breathing ring.
- Projects are the one place for outside imagery: each may carry its own logo (`ProjectMark`), shown as given, never recolored. Without one, the face is two letters, an emoji or an icon from the set, on the project's color. The sample logos in these previews are placeholders.
- The Elevenex logo is traced in the root `elevenex-logo.svg`. `pnpm desktop:icons`
  generates the pale-on-charcoal application tile and monochrome system-tray
  variants; see `apps/desktop/README.md`. Keep the name in Instrument Sans 600,
  `ink`, when it is used as text.

## Components

Foundations: `Motion`, `Sheet` (and `ModalLayer`, `useRecede`), `Presence` (and `usePresence`), `Fold`, `AutoHeight`, `EaseSwap`, `MotionList` (and `useHold`), `FlipScope`, `Icon`, `Kbd`, `Switch`, `Segmented`. Actions: `Button`, `IconButton`, `GitBar`. Status: `StatusGlyph`, `StatusBadge`, `StatusSummary`. Projects: `ProjectRail`, `ProjectMark`, `NewProject` (and `projectFace`, `jumpHome`, `settleMark`), `ProjectMenu`, `ProjectSettings` (and `DeleteProject`). Tasks: `TaskGroup`, `TaskHeader`, `TaskStage` (and `StageGlyph`), `LinkChip`, `NewTask`, `BranchPicker`, `BranchChip`, `WorkspacePicker`, `TaskLine`, `CloseTask`. Navigation: `TaskList`, `SessionRow`, `PanelTabs`. Side views: `BrowserView` (and `PasskeyAsk`, `SiteDialog`), `TerminalView` (and `ViewTabs`), plus `DiffReview` under Changes. Chat: `Turn` (and `TurnActs`), `Markdown`, `WorkTimeline`, `NowLine`, `OutcomeBar` (and `FileChip`), `TurnNav`, `ChatScroll`. Agent moments: `ApprovalCard`, `QuestionCard`, `PlanCard`, `JobBrief`, `ThinkingBlock`, `ToolStep`, `StreamText`. Feedback: `Toast`, `Tooltip`, `Skeleton`, `ContextMeter`, `NewMessagesPill`, `ProgressLine`. Conversation: `SessionStart`, `PresetPicker` (and `PresetCard`), `Composer`, `ModeToggle`, `AgentPicker`, `PermissionPicker`, `ToolsMenu`, `ComposerQueue`, `Mention`, `MentionMenu`, `ElementPin`, `Message`, `SideThread`. Changes: `DiffReview` (and `usePanelTakeover`), `ChangeList`. Machines: `MachineHome`, `MachineCard`, `MachineLaunch`, `GettingReady`, `TitleIsland` (and `TitleBar`, `IslandName`, `IslandEvent`), `MachinePanel`, `AddMachine` (and `MachineAdd`), `HostField`, `HostKeyCheck`, `PairingText`, `PairPaste`. Pages: `AppShell` shows them composed in the All projects view; `Chat` shows a conversation end to end, with a turn that runs and folds. Leads (draft, preview `/leads`): `WorkStart`, `LeadMark`, `LeadOutline`, `LeadHeader`, `LeadProgress`, `LeadTasks`, `LeadPlan`, `LeadWake`, `DecisionCard`, `Brief`, and the Needs you queue (`DecisionQueue`).

## Open questions and what isn't designed yet

Decisions still waiting on an answer. Until then, the system does what's in brackets.

1. Should *running* get its own color instead of sharing `accent` with buttons and selection? (It shares `accent`.)
2. In the branch step, when the typed name is new but close to an existing branch (“refund” vs `leo/refund-webhooks`), which goes on top? (**Create** stays on top.)
3. Should *Full auto* get a warning style in `PermissionPicker`? Is it right to have no read-only level because Plan covers it? (No warning; no read-only level.)
4. Should *In review* be a task stage of its own? (No: Waiting covers it.)
5. Does a pairing text expire, or work only once? (Not stated.)
6. On Home, ↵ on a machine already open in another window: bring that window forward, or open a second one? (↵ opens it here; ⌘↵ opens a new window.)
7. A machine's color: only the dot in the island, or also a light tint on the title bar? (Only the dot.)
8. Finished replies keep a footer row for their hover actions even when no files changed, which adds a little space under short replies. Keep it? (Kept.)
9. Shortcuts settled in the last audit to remove clashes: presets on a new session are ⌥1–⌥9 (⌘1–⌘9 are projects), New window is ⇧⌘N (⌘N is New task). Confirm.
10. Naming a task from its first message (an “Untitled task” that the agent names) was discussed and not built: New task names it up front.
11. Pictures from the web in a reply (`![…](https://…)`): load at once, or only after you allow that site, since loading tells the site you're reading? (`Markdown` shows whatever `resolve` returns; nothing asks yet.)
12. Short recordings (10s or less): loop silently like a moving screenshot, or always wait for Play? (They wait for Play.)
13. Resolved: the agent's mark in the chat gutter uses its harness logo, matching the agent menu and preset cards. Missing or unknown harness IDs retain the monogram.
14. Leads: is *Lead* the right word in the interface (shorter than *orchestrator*, reads well in “Led by”, “Give to a lead”)? (Lead; code and the API say orchestrator.)
15. Leads: one New button with a Task · Lead switch, or two buttons? (One: you type first and choose who steers with a switch that keeps the draft; ⌘N and ⌘L open it in either mode. Should Task mode also replace the `NewTask` card as the default way to start a task? The study assumes yes, with the card behind the branch chip.)
16. Leads: may a lead ever change the checkout it reads, for a one-line fix? (No: it starts a task; small tasks are cheap and reviewable, and each task has its own checkout.)
17. Leads: can a lead start another lead for a large sub-goal? (No: one level, so the sidebar stays two shapes deep. An agent can still use sub-tasks and its harness's own subagents.)
18. Leads: when a lead brings no answer back for a long time (busy, stuck), should the agent's question go straight to Needs you? (After 10 minutes, yes, with a brief written by Elevenex and the lead told.)
19. Leads: a dedicated Needs you place in the rail (an inbox tile above All projects) instead of the sidebar area? (Sidebar area plus ⌘I; revisit with real usage at 20+ leads.)
20. Leads: does a decision expire? Options like “proceed with the suggestion after 2 hours” trade safety for flow. (No expiry; Let the lead decide is one key.)

Not designed yet:
- Side views other than Changes, Browser and Terminal: Code, Actions.
- Browser features picked but not designed yet: compare with main or between forks, and the others from the views exploration (drawing on the page, responsive sweep, design overlay, record a flow into a test, open on your phone, visual changes in a turn, quick checks, emulation).
- In the Changes review: a side-by-side (split) view, asking about several lines at once, reverting a hunk, and whether the task header (title, branch, the git button) should stay visible during Wider review (for now it goes with the chat).
- The ⌘K command palette; Settings (presets, MCP servers, the workspace pool); Manage workspaces. (Project settings are designed: `ProjectSettings`.)
- PR beyond the `GitBar` menu: “behind main” and sync, merge conflicts.
- Context menus (right click, ⋯) and the “Fork to…” harness chooser.
- In the chat: charts and interactive visuals the agent makes on the fly (today only an embedded HTML page), and how images you attach show in your own message (thumbnail, viewer).
- Empty states (no tasks, empty Planned, empty Closed; a machine with no project opens on `NewProject`), offline, a workspace that fails to set up, and in-progress buttons (“Creating…”, “Pushing…”).
- Narrow windows: what collapses first.
- Search inside a conversation, and “what changed since you last looked”.
- Machines: a machines section in Settings. (Editing and removing a machine, and why getting ready failed, are designed: `MachineMenu`, `EditMachine`, `MachineCard`'s `error`.)
- Shipping the fonts instead of loading them from Google Fonts (the Angular renderer already bundles them locally).

How far things were checked: every card renders without errors and was looked at in light and dark. Motion was checked in the previews (layout diff, frame probe, frames paused mid-animation), never against a live agent's output.
