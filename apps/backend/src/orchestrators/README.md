# Leads in the desktop workspace

A lead coordinates a project goal. Its conversation runs in `leads/<lead-id>` under the engine data directory. This stable working directory lets the harness resume the conversation. Starting a lead needs no Git fetch, default branch or pool allocation. Research and implementation run in ordinary tasks with their own branches, worktrees and conversations. The workspace row owns the current lead ID and ownership version. Transferring a task retains its Git branch, task ID, sessions and running work.

## Starting and steering work

Enable **Project settings → Tasks → Show leads** on the connected desktop. The preference is device-local and requires an engine advertising `WorkspaceRevision.leads`. Use **New** to start a task or lead, **⌘/Ctrl+L** to start a lead, and **⌘/Ctrl+I** to open Needs you. A draft survives switching between Task and Lead. Ask first requires a plan decision. Auto starts accepted entries when a slot is available. Full auto also permits pushing the task branch and opening a draft pull request.

Codex, Claude Code, Pi, OpenCode and Antigravity can host a lead. Install and sign in to the chosen CLI on the engine machine. Antigravity Leads use the official `agy acp` connector with HTTP MCP support for the Lead tools. A lead that already owns a snapshot from an earlier engine keeps that checkout until it closes. Closing archives the conversation and releases an eligible legacy snapshot through the task lifecycle.

`finish_goal` saves the walkthrough and first completion time and adds a goal completion card to the turn. The lead stays in the open list and can take follow-up messages and work until the user closes it. The saved completion time remains available during follow-up work. Upgrading restores leads previously marked done to the open list and reads their first completion from saved walkthrough receipts.

Leads give the person a chat handoff when a verified deliverable is ready to use or review, or when work reaches a blocker they cannot resolve. This can happen while tasks or decisions are still open. The lead's `notify_user` call saves a milestone brief and keeps its reply visible in chat when the turn was triggered by an automatic update. The reply explains what is ready, what was verified, where to find the work, and what remains. A completed goal also gets a final chat handoff.

Leads run with the native access of a full-access session. Their native tools can run commands and modify files wherever the engine account and CLI policies permit. The coordination prompt directs all repository work, including one-line changes, into ordinary task sessions. The autonomy picker governs Elevenex task launches and Git approvals.

## Tasks, sessions and checkouts

A plan entry is one task: a branch with one managed checkout. Sessions are conversations inside a task and share its checkout. The lead prompt treats checkouts as a scarce resource:

- `set_plan`/`start_tasks` allocate a task only for work that needs its own branch or isolated edits.
- `start_session` opens another conversation in an owned, ready task without allocating a worktree, for parallel exploration, reviews or a separate inquiry on the same branch. A task holds at most five live conversations. Only the assignment conversation (`agentSessionId`) moves the entry stage, so an extra session's report never releases dependents or frees a running slot. Its completions and failures still arrive as lead updates. `message_agent` and `stop_agent` accept an optional `sessionId` for these conversations; `lead_board` with `entryKey` lists them.
- `close_task` finishes an owned task once its outcome is recorded. It refuses running work and uncommitted changes, so it never stops agents or discards edits. It records the outcome on the entry (`closed`, or `merged` if already merged) and releases a clean checkout to the pool. The branch, task and conversations remain.
- `reopen_task` prepares a checkout on a closed entry's branch again, restores its conversations and returns the entry to `reported`. Merged work is followed up through a new entry from the default branch.
- `lead_board` reports `openCheckouts` and each entry's `checkout` state and conversation count.

Closing and reopening are reversible and do not need approval in any autonomy mode. `release_task` remains the handoff to the person and leaves the checkout open.

## Engine boundaries

- `OrchestratorLaunches` persists the intent before Git allocation and the dispatch claim before native prompt acceptance. Recovery continues preparation using the original task request ID. Unknown provider acceptance stays visible and requires reconciliation. An accepted mutation is never automatically replayed.
- `OrchestratorPlan` validates the dependency graph and explicit dependent bases. A new lead is named from the first sentence of its goal, capped at 60 characters. The lead's `set_plan` may supply a short goal title while the lead still has that automatic name; a person's rename is never replaced. A stacked entry uses one dependency's branch. After-merge waits for all dependency outcomes. Assignment reservation checks the lead and machine limits in one SQLite transaction. The per-lead default is six. The machine setting `leadsMaxRunningAgents` defaults to twelve and accepts 1–100.
- `OrchestratorOwnership` changes the workspace owner and plan entry together. A move withdraws source decisions and undispatched messages. Messages already accepted by a provider and work underway continue. Old versions cannot steer a transferred task.
- `OrchestratorActivity` observes native turns, questions and commands. An agent's optional report enriches its automatic completion report. Same-task delegated children retain their existing parent route. Lead events use the existing session completion outbox. Stable event IDs and an ownership check at dispatch protect restart and transfer. An unanswered native question escalates after ten minutes. Complex forms can still be answered in their source conversation.
- `OrchestratorDecisions` stores the brief, exact choices, answer, version and source relationship. Concurrent answers produce a winner and a conflict with the current decision. A remembered answer may create a revocable preference. Rules never grant execution permissions. The brief helper accepts bounded report IDs from the lead and falls back to their evidence if generation is unavailable.
- `OrchestratorGitJobs` binds an approval to an owned task, repository, branch, commit and operation. It verifies those identities again before dispatch. Merging, force-pushing and remote branch deletion require a human decision in every autonomy mode. GitHub mutations require a matching GitHub origin and the signed-in GitHub CLI. A remote operation of unknown outcome is never automatically repeated.
- `OrchestratorGitObserver` batches branch and pull-request observations by repository. An open PR is ready for review. Merged and closed are separate terminal outcomes. Spend and budget enforcement use costs reported by providers. A missing cost stays unknown.
- Hosts receive a role-specific Elevenex MCP catalog alongside normal native tools. Every Elevenex tool invocation is authorized against the current caller. The desktop's human-decision routes require its authenticated viewer transport. The lead prompt directs any operation requiring approval through those routes.

## Desktop contracts and recovery

`packages/shared/src/leads.ts` defines the named operations, input bounds and reply readers. Electron main resolves the endpoint from the verified sender's window lease. It validates transport data before returning it to Angular. Workspace revision waits carry a separate Leads revision and a bounded set of changed lead IDs. Stores reload open decision and closed-history pages only when those collections changed. A missed window of changes falls back to bounded reconciliation. Per-window stores refresh bounded lead and decision pages, reject stale replies and reconcile unknown writes. Provider prompt IDs connect saved plan snapshots, decisions and wake activity to the same turn in live, reopened and compact chat.

The supported surface is opt-in. Older engines and desktops continue to use ordinary tasks. Legacy mission clients can still request a mission during rollout. The engine provisions their workspace and warms a standby only when that workflow is used.

The Work Start catalog advertises the supported lead hosts. Older engines omit that field and accept Codex. The desktop requests host-aware detail with `leadHostVersion: 1`. Earlier desktops use the original Codex-shaped launch field and read the actual runtime identity from chat. Session launch, wake reconciliation and close use the lead's persisted provider.
