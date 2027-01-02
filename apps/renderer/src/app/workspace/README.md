# Connected workspace

Projects, tasks and conversations of the connected machine: the rail, the sidebar, the task
header, their dialogs, and the state behind them. What the engine sends and when is described in
[the client architecture](../../../../../docs/backend-client-architecture.md#what-a-window-reads-and-what-it-is-told).

## Who owns what

| | |
| --- | --- |
| `WorkspaceStore` | Selection, what is shown, dialogs, and every change a person makes. One per connected machine |
| `WorkspaceReads` | Which sidebar request owns loading and error feedback, pending refreshes and retries |
| `WorkspaceOutline` | The rows: a page of tasks and what is known of their conversations |
| `WorkspaceFollower` | The stream of changes, while the window can be seen |
| `TaskOutlines` | View models for the sidebar. A task that did not change keeps its own |
| `WorkspaceTaskGitService` | Commit, push, pull and rename for the shown task, and the files of the next commit |
| `WorkspacePanelNavigation` | Which task and tool the side panel shows |
| `WorkspaceToolAccess` | Binds a request of a tool to the scope, task and conversation it came from |
| `WorkspaceResume` | Saves the layout through main and gives it back |
| `ImportNoticeComponent` | Says once per machine what came over from the earlier version. Goes with the engine's `import` crate |
| `WorkspaceSessionCreation`, `WorkspaceTaskOutbox`, `WorkspaceSessionOutbox`, `WorkspaceWritingJournal` | What was asked for and is not certain yet |

`MachineWorkspaceComponent` provides one store for its machine and calls
`connect(machine, active || preparing)`. Preparing allows reads behind Home, nothing else.

Compose `WorkspaceProjectRailComponent` in `shellRail`, `WorkspaceNavigationComponent` in
`shellSidebar`, `WorkspaceTaskHeaderComponent` above the conversation and
`WorkspaceDialogsComponent` beside the shell. Work begins in the [start chat](../start/README.md),
also before there is a project. Until something was started the sidebar says only that.

`selected()` is `{scopeId, taskId, sessionId}` and names saved conversations only.
`selectedCreation()` is one that is being created, `taskSelection()` the task of either.
`selectedTask()`, `selectedSession()` and `selectedProject()` are the rows.

## Desk, leads and linked tasks

**New** opens the [start chat](../start/README.md). What is written there goes to a lead, which
plans it, starts agents and works across the repositories of the machine. **New task on a branch**
and **New project** are in the menu beside it.
**Give to a lead** reuses an existing idle conversation on a clean private branch.
The lead chooses an agent for each task. **Goal actions → Agents and limits** pins a preset for a
role. Leave either limit blank to run without that budget.
The integration switch permits combining work locally on the goal branch.

The Desk spans the current machine. It puts open decisions and provider
requests first, followed by interrupted leads, unfinished closes and idle
goals with failed or outdated checks. A retry in progress stays under
**Under way** until it needs help or is ready for review. A question stays
selected as others arrive. **Not now** keeps it under For later. The field below
a question asks the lead without choosing. Text can also go with an option as
a condition, or be the answer itself. After an answer the next question follows
at once and a receipt offers **Undo**. Undo restores the previous briefs while
the affected tasks are still available. It leaves files alone.

Use the lead composer for questions, new work or a change in direction.
The lead names the tasks it creates. A pending message shows its activity
and elapsed time. The answer stays on the Desk until acknowledged, answered
or read in the conversation. Use the reply count above a long queue to jump
to the next reply. A lead's oldest unread answer stays in place while you
write. Following up carries that exchange to the lead and acknowledges
only that answer. A paused queue can be resumed from its conversation.
The window remembers which lead tab you chose and keeps drafts
with their original destination. The Desk retains two older pages when the
first page refreshes. **Latest** returns to the newest window.

A goal opens on its conversation. Once there is a plan, one line above it says how far it is and
opens the full result. A question or a finished result waits right over the composer: the workspace
projects `LeadDockComponent` into the `[aboveComposer]` slot of the session chat.

An answer names its question, accepting names the candidate. If an agent reported in the same moment,
so that the plan has another revision, `LeadStore` reads it and sends the command again as long as it
still is about the same thing. Everything else says that the plan changed.

Result counts verified outcomes on the current candidate. Expand a row to
read how it was checked, compare measurements or open the exact image in
Artefacts. **Check it** and **Fix it** send the visible open point to the lead.
**Changes** shows local edits when present and the branch comparison otherwise.
In a goal with several repositories each has changes of its own.
A new check replaces the earlier failure in the total. The timeline keeps
the history. Earlier results are labelled when the candidate changes.

Progress opens as a tool in the one side panel, by itself once there is a plan. It follows the
panel target, including when pinned, and shares the normal sizing, keyboard and compact
takeover behavior. An explicit panel choice wins over automatic opening.
Pointing at an option or picking a different one previews the affected
briefs. **Take over** waits for dispatch to stop. Hand back with a note
to resume the existing worker.

**Accept** records a local decision. **Push and close** asks once and lists every repository with
its commit and remote branch. **Close without pushing** keeps them local. Close waits for idle work and closes linked tasks before the goal.
**Recently closed → Undo** reopens the tasks closed with that goal and leaves
any push in place.

| Key | Where | What it does |
| --- | --- | --- |
| `N` | Everywhere | Write something new. `Esc` goes back and keeps the text |
| `↵`, `↑` `↓` | Desk overview | Open the first action, walk the rows |
| `←` `→` | Desk question | The question before or after |
| `1`–`4`, `E` | Question | Pick an option, unfold the evidence |
| `↵`, `L`, `Y` | Question | Take the picked option, not now, let the lead decide |
| `/`, `O` | Desk question | Write to the lead, open the whole goal |
| `Q` `R` `C` | Lead | Unfold the question, open or close the result, back to the conversation |
| `H` | Task of a goal | Take over, then write the note for handing back |
| `Esc` | Everywhere | Up: result, task, lead, question, overview |
| `Alt` + `←` `→` | Everywhere | Retrace places across projects |

`MachineWorkspaceComponent.leadKey` passes plain keys on through
`LeadStore.keys` only when no field, menu, dialog, terminal or tool owns them.
Enter and Space always press a focused control, except the link to the page that
is already shown. A page whose way in has disappeared takes the focus at its
title (`h1[exArrive]`). A control that did its work can be gone as well: `keepFocus` in `leads/kept-focus.ts`
follows the focused control of a page, gives the focus back to one that was only closed while its work
ran, and otherwise moves it to what took its place, such as the next step, the next question, or the
conversation. Use it for every new place with such actions instead of moving the focus after each of them.

The `leads` folder owns the page components and one `LeadStore` per connected
workspace. `goal-view.ts` and `lead-view.ts` hold the rules for checks, phases, marks and labels as pure
functions, so the sidebar, the Desk and Progress cannot disagree about a task. A task that is `blocked`
without a decision to wait for has an agent that stopped. It is marked `stopped`, under **Now**, and its
note says why in Progress, in the tooltip of its row and over its conversation.
`WorkspaceStore` owns selection and per-project session memory. `LeadTravel`
remembers where a goal's name stood on the Desk, so that it can move to the title
of its page. The connected preview and
`scripts/desktop-capture/scenarios/desk-leads.mjs` exercise these components with
the preview-only workspace adapter.

## Rows and changes

- Opening reads projects and tasks once. After that rows arrive by themselves; **do not poll and do
  not read a list again after a change.** Make a request that answers with rows through
  `WorkspaceOutline.during`, so that news which overtook the answer is not lost.
- `WorkspaceReads` shares simultaneous refreshes. A new navigation takes priority over an old
  read. A stream `reset` or project change refreshes the lists quietly. Changes that arrive
  during a read need only one follow-up when it finishes. Background work waits for a visible
  window. Unchanged rows keep their objects and expanded lists stay visible during the read.
- Refresh keeps the selected conversation or, on an older page without a selection, the first
  visible task. **Newest tasks** explicitly returns to the start.
- A page has 20 tasks, each with its latest 20 conversations at the top level and everything that
  is running, waiting, failed or unseen, wherever it is nested. Older, nested and archived ones are
  read when they are opened, 20 at a time.
- A row that belongs before or after the page is left out. One that leaves the list disappears.
- The rail shows the engine's activity counts, which cover tasks outside the page. The counters above
  the list are of the conversations that are shown, and the filter goes by them.
- The conversation that is shown stays selected until it is deleted or its task leaves the list. Who
  archives or deletes it moves on to its neighbour.

## The sidebar

One region scrolls: waiting work, leads and the tasks. The Desk row above it counts
what waits for a person. **Needs you** shortcuts appear only where no `LeadStore` is
provided. The region supplies the metrics
`--outline-heading-gap`, `--outline-heading-height`, `--outline-sticky-top` and
`--outline-sticky-surface` to the headings that stick in it. Refresh is in the footer.

When the project changes, tasks that belong to both views stay mounted while the other list is
read. Rows fold in and out; the empty state is for lists that have been read.

A task whose first message waits for its workspace is a lead for whoever looks at it
(`LeadStore.beginning`), so its row and its page do not change when the lead is there.

The number of conversations shown per task is a preference of the device
(`SidebarPreferencesService`). What somebody revealed beyond it is kept per task, for at most 200
tasks, until **Show fewer** or another scope.

Closed tasks are a list of their own. A closed task whose files were kept, because they exist
nowhere else, says where they are and why (`keptWorkspace`), with a button to copy the path.

Conversations nest one level. Moving one appends it to its new parent and changes nothing else.
Archiving a parent archives what is below it and asks first when that stops work. Deleting is
offered only for a conversation that was never used (`canDelete`).

## Tools beside a conversation

**Find a task or tool** selects another task without leaving the conversation. **Pin panel to
task** and **Unpin panel and follow chat** are in the same palette. The heading of a tool names its
task only when that is not the one of the conversation.

Whether the panel is open belongs to the task, and up to 1,000 are remembered. New tasks start
closed. A link in a conversation opens its panel. A task outside the sidebar's page is read once
and then kept current by the stream; after a gap it is read again. An agent that opens a terminal
brings it to the front only while somebody is looking at that conversation.

| Keyboard | Action |
| --- | --- |
| Ctrl/⌘ K | Find a task or tool |
| Ctrl/⌘ Tab | Recent places |
| Ctrl/⌘ \\ | Show or hide tools |
| Alt 1–7 | Open the corresponding visible rail tool |
| Alt ↑ / ↓ | Switch task in the current tool |
| Alt ← / → | Back or forward through workspace places |

## Git

`shownGit` in the store is the checkout of the shown task as the engine tells it, at once and after
every change. `WorkspaceTaskGitService` adds the actions, one at a time. An action answers with a
new summary; if news came in before the answer, it asks once more. After an unknown outcome,
writing is blocked until the state has been read. Errors show the engine's words.

`prepareCommit()` reads the files of a commit when the pointer or the focus reaches the actions
(`gitActionIntent`). They are kept while `changesRevision` is the same. The panel begins with
them, and the engine checks the revision once more when it commits. An empty message lets an agent
write one; `commitPhase` says how far that is.

**Pull** appears when the upstream has commits the branch does not have, and only fast-forwards.
**Close task** is suggested when everything is committed and pushed and nothing is running.

## Creating

A new conversation opens at once on a local welcome screen. `WorkspaceSessionCreation` keeps up to
ten of them. When the engine confirms one, its writing moves over and the row keeps the element it
was mounted with. A refusal offers another try; an unknown outcome offers to look, never to repeat.

A new task shows its preparation from the row's `setupStep` and `setupIssue`, which arrive like any
other change. `workspace-task-progress.ts` presents them; it never guesses a step from the time that
has passed. New tasks open their first conversation. After reviewing setup from a conversation,
the window returns to it if it is still available. `WorkspaceTaskSetupComponent` shows the choices
offered in `setupIssue` for the same task. Set `disabled` while offline or refreshing and `busy`
while submitting a choice. Only a plain retry sends an empty request. A committed revision opens
a separate, detached checkout. Local edits in an external or interrupted checkout stay there,
and locked workspaces keep their Git registration.

Branches and folders are searched on the engine, 160 ms after the last key and at most 50 at a
time. Closing the dialog or typing on cancels the search. A folder picker takes a path, a folder
without Git, or the URL of a repository to clone.

Dialogs stay mounted while they close. `dialogFrom` is the element they came from and return to.

## Changes and their outcome

Every change remembers the scope it was made in. A refusal shows the engine's message. An unknown
outcome (`mutationUncertain`) blocks further changes until a refresh has shown what is saved.
Nothing is repeated because a connection came back. Archiving and closing offer Undo in the same
scope.

## A machine that is away

What is loaded stays and can be browsed, leads and their plans included. `offline()` and `asOf` mark the snapshot.
Use `canRead()` for refresh and paging controls because the retained scope may be offline.
After reconnect, the current project and task pages establish the new stream position before
waiting work resumes. Picking a different project during recovery finishes that process on
the new project. If opening is interrupted, the sidebar releases the loading indicator, shows
the error and retries up to twice at five-second intervals. Refresh is available between
attempts. Another machine under the same name clears everything.

Up to ten tasks and ten conversations can wait to be created. Each is written down as being sent
before it is, and is sent once. A task is looked up by its `requestId` when its outcome is unknown.
`WorkspaceWritingJournal` saves waiting writing through main, at most 1 MiB per window and
machine; when that fails it says so, and nothing waiting is sent.

The layout (project, task, conversation, filter, folded tasks, panel) is saved per window and
machine. A new window starts in the open tasks. A selection that does not exist any more is
dropped; an archived conversation can be read.

## Trying it

`/connected-workspace` in the preview runs the real components on an engine in memory:
`preview/workspace-rows-fixture.ts` answers and pushes as the engine does.
