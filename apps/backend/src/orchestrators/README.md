# Leads in the desktop workspace

A lead coordinates a project goal. Its conversation runs on a private, detached worktree. Started entries are ordinary tasks with their own branches, worktrees and conversations. The workspace row owns the current lead ID and ownership version. Transferring a task retains its Git branch, task ID, sessions and running work.

## Starting and steering work

Enable **Project settings → Tasks → Show leads** on the connected desktop. The preference is device-local and requires an engine advertising `WorkspaceRevision.leads`. Use **New** to start a task or lead, **⌘/Ctrl+L** to start a lead, and **⌘/Ctrl+I** to open Needs you. A draft survives switching between Task and Lead. Ask first requires a plan decision. Auto starts accepted entries when a slot is available. Full auto also permits pushing the task branch and opening a draft pull request.

Codex is the enabled lead host. The machine needs a signed-in Codex CLI supporting its app-server, per-tool MCP approval settings and a working read-only sandbox. Claude Code, Codex, Pi and OpenCode can run assignments. The host refreshes the default branch through the task Git coordinator, preserves the private checkout path and refuses to discard local changes. Existing task sessions keep their own harness and permission settings.

## Engine boundaries

- `OrchestratorLaunches` persists the intent before Git allocation and the dispatch claim before native prompt acceptance. Recovery continues preparation using the original task request ID. Unknown provider acceptance stays visible and requires reconciliation. An accepted mutation is never automatically replayed.
- `OrchestratorPlan` validates the dependency graph and explicit dependent bases. A stacked entry uses one dependency's branch. After-merge waits for all dependency outcomes. Assignment reservation checks the lead and machine limits in one SQLite transaction. The per-lead default is six. The machine setting `leadsMaxRunningAgents` defaults to twelve and accepts 1–100.
- `OrchestratorOwnership` changes the workspace owner and plan entry together. A move withdraws source decisions and undispatched messages. Messages already accepted by a provider and work underway continue. Old versions cannot steer a transferred task.
- `OrchestratorActivity` observes native turns, questions and commands. An agent's optional report enriches its automatic completion report. Same-task delegated children retain their existing parent route. Lead events use the existing session completion outbox. Stable event IDs and an ownership check at dispatch protect restart and transfer. An unanswered native question escalates after ten minutes. Complex forms can still be answered in their source conversation.
- `OrchestratorDecisions` stores the brief, exact choices, answer, version and source relationship. Concurrent answers produce a winner and a conflict with the current decision. A remembered answer may create a revocable preference. Rules never grant execution permissions. The brief helper accepts bounded report IDs from the lead and falls back to their evidence if generation is unavailable.
- `OrchestratorGitJobs` binds an approval to an owned task, repository, branch, commit and operation. It verifies those identities again before dispatch. Merging, force-pushing and remote branch deletion require a human decision in every autonomy mode. GitHub mutations require a matching GitHub origin and the signed-in GitHub CLI. A remote operation of unknown outcome is never automatically repeated.
- `OrchestratorGitObserver` batches branch and pull-request observations by repository. An open PR is ready for review. Merged and closed are separate terminal outcomes. Spend and budget enforcement use costs reported by providers. A missing cost stays unknown.
- The Codex host receives a role-specific MCP catalog. Every invocation is authorized again against the current caller. Its named tools still reach the Elevenex authority gate under a read-only shell policy. The desktop's human-decision routes require its authenticated viewer transport. [Codex configuration schema](https://developers.openai.com/codex/config-schema.json)

## Desktop contracts and recovery

`packages/shared/src/leads.ts` defines the named operations, input bounds and reply readers. Electron main resolves the endpoint from the verified sender's window lease. It validates transport data before returning it to Angular. Workspace revision waits carry a separate Leads revision and a bounded set of changed lead IDs. Stores reload open decision and closed-history pages only when those collections changed. A missed window of changes falls back to bounded reconciliation. Per-window stores refresh bounded lead and decision pages, reject stale replies and reconcile unknown writes. Provider prompt IDs connect saved plan snapshots, decisions and wake activity to the same turn in live, reopened and compact chat.

The supported surface is opt-in. Older engines and desktops continue to use ordinary tasks. Legacy mission clients can still request a mission during rollout. The engine provisions their workspace and warms a standby only when that workflow is used.
