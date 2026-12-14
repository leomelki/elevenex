# Leads in the desktop workspace

A lead coordinates a project goal. Its conversation runs in `leads/<lead-id>` under the engine data directory. This stable working directory lets the harness resume the conversation. Starting a lead needs no Git fetch, default branch or pool allocation. Research and implementation run in ordinary tasks with their own branches, worktrees and conversations. The workspace row owns the current lead ID and ownership version. Transferring a task retains its Git branch, task ID, sessions and running work.

## Starting and steering work

Enable **Project settings → Tasks → Show leads** on the connected desktop. The preference is device-local and requires an engine advertising `WorkspaceRevision.leads`. Use **New** to start a task or lead, **⌘/Ctrl+L** to start a lead, and **⌘/Ctrl+I** to open Needs you. A draft survives switching between Task and Lead. Ask first requires a plan decision. Auto starts accepted entries when a slot is available. Full auto also permits pushing the task branch and opening a draft pull request.

Codex, Claude Code, Pi, OpenCode and Antigravity can host a lead. Install and sign in to the chosen CLI on the engine machine. Antigravity Leads use the official `agy acp` connector with HTTP MCP support for the Lead tools. A lead that already owns a snapshot from an earlier engine keeps that checkout until it closes. Closing archives the conversation and releases an eligible legacy snapshot through the task lifecycle.

A lead can continue in a new conversation (`leadsNewConversation`), optionally on another harness. `OrchestratorConversations` creates the replacement session in the lead directory with the chosen host preset, then in one receipt-protected transaction points the lead at it, moves undelivered update notices to it and resets the `lead:<id>` launch with the hand-over prompt and `setup.continuedFrom`. The earlier session is archived, which stops any running turn, and the launch restarts through the ordinary startup, failure and Retry path. The prompt (`continuation-prompt.ts`) starts with a hand-over header, then the person's message and a mention of the earlier session with the standard snapshot and transcript export; if the export fails, the lead continues from `lead_board`. Binding that turn records a `leadContinuation` card (earlier session and message) only when the named session belongs to the same lead directory, so chat shows a divider and the message instead of the hand-over text. The replacement exists before the lead points at it, so task updates always have a recipient. A replacement left behind by a refused request is archived. `leadsGet` advertises support with `newConversation` and reports `continuing` while that launch starts.

`finish_goal` saves the walkthrough and first completion time and adds a goal completion card to the turn. The lead stays in the open list and can take follow-up messages and work until the user closes it. The saved completion time remains available during follow-up work. Upgrading restores leads previously marked done to the open list and reads their first completion from saved walkthrough receipts.

Leads give the person a chat handoff when a verified deliverable is ready to use or review, or when work reaches a blocker they cannot resolve. This can happen while tasks or decisions are still open. The lead's `notify_user` call saves a milestone brief and keeps its reply visible in chat when the turn was triggered by an automatic update. The reply explains what is ready, what was verified, where to find the work, and what remains. A completed goal also gets a final chat handoff.

Leads run with the native access of a full-access session. Their native tools can run commands and modify files wherever the engine account and CLI policies permit. The coordination prompt directs all repository work, including one-line changes, into ordinary task sessions. The autonomy picker governs Elevenex task launches and Git approvals.

## Messages, threads and activity

`leadsGet` includes an optional `latestPublicUpdate` with the latest public
Lead-authored post or reply, its creation time, message ID and optional thread
root. The excerpt is limited to 300 characters and can be null for a card.
Open an exact message with `leadMessages` using `view: 'main'`, the optional
root and the exclusive `before` cursor immediately after the message ID.
Check the returned identity before focusing. Supplying the public view also
prevents a stale or incorrect root from selecting a side conversation.

The optional `walkthrough` is the latest brief verified by a `finish_goal`
receipt for this Lead. It carries the brief ID, summary and creation time.
`goalCompletedAt` keeps the first completion time across later follow-ups.

The desktop checks `leadsGet.threadedMessages` before using the guarded `leadMessages`, `leadSendMessage` and `leadMarkRead` operations. The Lead owns public history across host replacements. Main lists top-level posts. Threads lists public roots by recent reply. Opening a root retrieves its replies oldest first within the requested page. Side questions have an independent history and read position. Each page has a bounded item count and byte budget. Older engines keep the original session chat.

The initial goal is a single public post. A new message is saved with a request ID even while the host is busy or paused. `LeadDispatchService` submits one human message at a time when the active host is free. A private random receipt connects the claimed message to its native prompt. Ordinary answers go to main or the original thread. `LeadPublications` saves the final, cards, delivery state and exact wake acknowledgement together. Queued posts survive a conversation change. An already claimed prompt stays with its original host. Uncertain delivery never causes an automatic resend. Check the original conversation before deciding to start a new one.

An accepted message stays accepted while the engine synchronizes its final
reply. The optional `LeadMessage.progress` distinguishes acceptance, active
work, final synchronization and genuinely uncertain dispatch. Only a public
user message bound to its current host can show an explicitly addressed
checkpoint. It expires on settlement and cannot become the final reply.
Checking a message reads the existing public page without submitting a prompt.

For Codex, an identified native prompt, completed final assistant item and
successful completion of that same turn can publish directly. Otherwise
`LeadReplyRecovery` reads saved history once per outstanding request and
retains only the matching receipt and bounded reply. A slow or unreadable
history, an unrelated turn, or a partial response leaves the queue fenced.
On restart an exact saved turn binding also repairs a previously unconfirmed
acceptance. Primary reply recovery cancels a history read after 30 seconds,
discards late results and pauses automatic checks. A concurrent Activity
viewer can keep the shared file load alive. If a provider cannot cancel, it
must finish before another check starts. Empty or failed reads have up to
five automatic retries with backoff. An exact native receipt
or an explicit **Check status** can resume recovery without replaying the
message. Reopening or refreshing an ordinary message page never causes a
transcript read.
Explicit posts, cards and the original thread remain attached to that turn.

The Lead can use `read_lead_messages` for bounded public previews or a single message in character windows. `post_lead_message` targets main or a public thread and uses a stable request ID. An explicit post replaces automatic final publication for the turn. Decisions, plans, review links and goal cards stay attached. The human prompt includes the requested root, up to five recent replies and a digest of up to three other topics. Raw worker evidence is available separately with `read_report`.

The worker outbox batches up to 16 events per wake and waits for an idle host without queued human work. It checks again immediately before the provider writes the prompt. A public post arriving during setup takes priority and the unsent batch returns to the queue. Once the write begins, the host finishes that turn before handling new posts. Side questions do not delay the host.

Task starts remain inspectable without triggering another turn. Routine wake replies stay in execution history. Explicit posts, milestones, approval cards, handoffs and goal completion can appear in the public feed. An interruption leaves delivery uncertain for the affected batch. Human approval and native permission checks remain bound to the exact decision, source action and ownership version.

`SideDelivery` uses a separate, cancellable generator. It cannot wake, steer, or grant permissions to the host. Side messages are excluded from the Lead's tools and prompt builder. See [side question setup and supported providers](../../../../docs/lead-side-questions.md) for availability and provider-specific requirements.

## Public conversation scheduling

Send and Reply always save the message before processing it. Idle Leads
use their main session. While a Codex Lead in a Lead directory is busy,
additional public messages can start independently. A reply waits for
earlier messages on the same thread, including an answer that arrives after
the reply was written. Older desktops, other harnesses and legacy snapshot
checkouts keep the existing delivery order. Side questions stay separate.

`LeadParallelService` schedules work on message and board events.
`ParallelRouting` commits each route with its source message. The writer
transaction enforces one active request per root and shares the existing
Lead and machine limits with task launches. A request waiting for its own
worker releases its provider slot. User messages and answers link by
`response.sourceMessageId` and `response.resultMessageId`. Answers and
plan approvals appear in the same conversation as the originating message.

`ParallelExecution` starts a temporary session using the selected Lead
configuration, the same private directory and bounded public context.
Native access is restricted. Elevenex tools can inspect the assignment,
post a checkpoint for this message, request one isolated task through the
shared plan and read its report. The normal approval rules and budget still
apply. The coordinator ends its turn after delegating. Only a ready answer,
blocked report or failure from its assigned worker resumes it. The wake
includes a short digest and a handle for additional evidence. No periodic
model turns or history reads run while waiting. The primary Lead retains
early questions and permissions and receives the report if delivery fails.
Successful outcomes stay on the board without prompting another reply.

Codex coordinators select a private named permission profile on thread
creation, resume and each turn. The profile denies filesystem and network
access. Project document discovery and native environments are disabled.
The backend verifies the active profile before sending a prompt. If Codex
cannot enforce it or explicitly rejects the start request, delivery fails
without retrying under broader permissions. A lost acknowledgement still
requires evidence from the original session.

Each request is bound to the current host, temporary session and native
prompt. Once accepted, a long turn waits for its completion event or an
explicit stop. If the event lacks an exact final, the engine makes up to
three bounded checks of the saved reply without resending the message.
Retirement removes the temporary session. An unconfirmed receipt keeps a
private reference to the original Codex thread for **Check status**, without
occupying a work slot or reducing future admission capacity. The check must
match the original host, public request and native prompt. It clears the
reference on success. Replacing the host invalidates active grants.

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
- `OrchestratorActivity` observes native turns, questions and commands. An agent's optional report enriches its automatic completion report. Same-task delegated children retain their existing parent route. Lead events use the existing session completion outbox. Stable event IDs and an ownership check at dispatch protect restart and transfer. A provider-reported turn failure shows its reason and Retry in the lead's conversation. Starting a new turn clears the prior turn error. An intentional stop clears pending questions for that worker. For a lead, the engine remembers the stop across restarts and ignores late runtime errors from the interrupted turn. Queued updates stay in the outbox until delivery and reconciliation. An unanswered native question escalates to Needs you after ten minutes with the actual question. Complex forms can still be answered in their source conversation.
- `OrchestratorDecisions` stores the brief, exact choices, answer, version and source relationship. Concurrent answers produce a winner and a conflict with the current decision. A remembered answer may create a revocable preference. Rules never grant execution permissions. The brief helper accepts bounded report IDs from the lead and falls back to their evidence if generation is unavailable.
- `OrchestratorGitJobs` binds an approval to an owned task, repository, branch, commit and operation. It verifies those identities again before dispatch. Merging, force-pushing and remote branch deletion require a human decision in every autonomy mode. GitHub mutations require a matching GitHub origin and the signed-in GitHub CLI. A remote operation of unknown outcome is never automatically repeated.
- `OrchestratorGitObserver` batches branch and pull-request observations by repository. An open PR is ready for review. Merged and closed are separate terminal outcomes. Spend and budget enforcement use costs reported by providers. A missing cost stays unknown.
- Hosts receive a role-specific Elevenex MCP catalog alongside normal native tools. Every Elevenex tool invocation is authorized against the current caller. The desktop's human-decision routes require its authenticated viewer transport. The lead prompt directs any operation requiring approval through those routes.

## Desktop contracts and recovery

`packages/shared/src/leads.ts` defines the named operations, input bounds and reply readers. Electron main resolves the endpoint from the verified sender's window lease. It validates transport data before returning it to Angular. Workspace revision waits carry a separate Leads revision and a bounded set of changed lead IDs. Stores reload open decision and closed-history pages only when those collections changed. A missed window of changes falls back to bounded reconciliation. Per-window stores refresh bounded lead and decision pages, reject stale replies and reconcile unknown writes. Provider prompt IDs connect saved plan snapshots, decisions and wake activity to the same turn in live, reopened and compact chat.

The supported surface is opt-in. Older engines and desktops continue to use ordinary tasks. Legacy mission clients can still request a mission during rollout. The engine provisions their workspace and warms a standby only when that workflow is used.

The Work Start catalog advertises the supported lead hosts. Older engines omit that field and accept Codex. The desktop requests host-aware detail with `leadHostVersion: 1`. Earlier desktops use the original Codex-shaped launch field and read the actual runtime identity from chat. Session launch, wake reconciliation and close use the lead's persisted provider.
