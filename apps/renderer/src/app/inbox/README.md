# Inbox

Open Inbox from the task sidebar on a connected machine. The first open selects a pending decision or interruption, then a result to review, then Main. **New goal** starts separate work in the selected project and repository. The first goal supplies the project lead. A project header addresses its lead, a goal addresses its current owner, and the recipient picker can address that owner directly. **Ask** leaves the brief alone. **Steer** requests a change. From a result, **Request change** refers to the displayed version.

**Message Main** asks for a summary across projects. Main’s **To** menu offers New goal, project leads and available owners from the current page of work. Selecting a contact opens that destination with its own draft. Text typed in Main stays there. Use the project filter or **More goals** to reach work outside the current page.

The reader presents open decisions and results first. A decision supports listed choices and a written answer. Older results, checks, remaining gaps, sources, controls and interruptions are available in Activity. Reported checks come from the agent. Long checks open on demand and remaining gaps stay visible. **Snapshot** shows the Git tree ID of the submitted candidate. **View current changes** opens the task’s live Changes view, whose files may have moved on. Accepting a result grants no release permission. **Open session** returns to the ordinary task workspace and its history.

The regular project onboarding form opens on machines without a project. Main needs a ready task to host its private session. Until one is available, the composer keeps writing editable and disables Send. Use **New goal** to start with a separate task or **New project** to add a project through the workspace flow. The Inbox page supplies `mainReady`. For an older runtime that omits it, the client can infer missing hosts only from a complete, unfiltered task list.

Keyboard shortcuts apply while Inbox has focus outside a text field. J and K move between items for review, N starts a goal, / focuses the composer and Escape leaves Activity or returns to tasks. Enter sends text and Shift+Enter inserts a line.

## Ownership

- `InboxStore` belongs to the machine workspace. A project-list capability enables the entry. A single lightweight count read serves the closed view. While open, separate pages of recent and actionable work keep older decisions reachable. The reader retains the current goal and one optional older event page. Workspace invalidations coalesce, and a change arriving during a read schedules a follow-up. Opening or refreshing never sends a prompt.
- `InboxActions` binds commands to the displayed generation and revision. It uses the same private draft storage and pending-delivery mechanism as chat. A lost response can be checked by request ID. Reconnecting and restoring drafts never replay commands.
- `InboxComponent` owns the current disclosure, decision and pinned result. `InboxComposerComponent` keeps separate drafts for each destination, intent and referenced decision or result. A handoff or a superseded decision keeps existing writing unavailable for submission until the user chooses a valid destination.
- `MachineWorkspaceComponent` owns task navigation. The previous workspace stays hidden and inert while Inbox is open. Closing Inbox restores focus to its entry and keeps the selected session and panel. Explicit session, file, artefact, terminal and app requests use the same scoped operations as chat.

The standalone `/inbox` component preview exercises the production workspace with controlled replies and device-local drafts in memory. Run `pnpm desktop:preview`, then `pnpm desktop:capture scripts/desktop-capture/scenarios/inbox.mjs --url http://127.0.0.1:4310` for the native regression scenario.
