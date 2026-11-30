# Repository orchestrators

## Implementation plan

1. Give each feature a named, durable orchestrator conversation on the repository's existing checkout. Reuse its default workspace and the normal coding harness. Keep branch allocation, task finishing and checkout release in the task service. Multiple orchestrators may share this checkout, so assign independent edits to separate tasks.
2. Record the orchestrator when creating a task. Link the initial worker and subsequent delegated conversations to their actual sender. Keep sidebar nesting local to the task. Arm the existing SQLite completion outbox before dispatch so a fast child, idle parent, reconnect or backend restart retains the handoff. Preserve prompt receipts and ambiguous-delivery handling.
3. Give the orchestrator a bounded inventory of its work. Use existing tools for task setup, child launch, steering, result inspection and cancellation. Workers send questions to their parent. The orchestrator answers from the brief when possible and asks the user about decisions that require their judgment.
4. Persist each user question alongside a reference to an immutable artefact revision. Accept a short inline brief or a worker's published revision. Return compact identifiers to the agent. Record the human answer against that specific question, and use the normal receipted chat path to deliver it to the orchestrator.
5. Add a repository-aware orchestrator list to the existing desktop workspace, with attention filtering, a focused chat and access to assigned work. Reuse the chat composer for steering and the artefact viewer for evidence. Only fetch the selected conversation and requested artefact contents.
6. Exercise creation, ownership, cross-checkout completion, blocked and failed workers, duplicate requests, stale selections, answer delivery and desktop interaction. Advertise the feature through an optional capability so older engines keep their existing navigation.

## Using the desktop

Open **Orchestrators** in the project sidebar. Choose **New orchestrator**, select the repository, give the feature a name and describe the outcome in chat. The configured default harness, model and reasoning settings apply. Claude Code, Codex, OpenCode and Pi can receive automatic worker returns. Antigravity currently needs a human desktop send to start a turn, so the creation form offers the other harnesses for this role.

**Chat** is the place to steer the feature. **Tasks** opens the worker responsible for an assignment. A subtask names its parent and gets its own checkout. **Decisions** shows the user's outstanding choices and their pinned context. Select **Needs you** to find features that need attention across the current project selection. **Show answered** retrieves saved answers and their delivery state.

## Runtime contract

- Repository orchestrators are durable sessions on the repository's default workspace. An orchestrator does not allocate or release that checkout. Its feature tasks use the normal worktree allocator. Repository Git settings and branch selection stay under the user's control.
- `create_task` records the orchestrator for ordinary and temporary tasks. An optional `parentTaskId` groups an isolated subtask under the same owner. A new subtask defaults to the parent's branch or snapshot commit unless the caller supplies another base. `open_task_session` selects an owned worker and `create_session` can add another. A stable launch or prompt request ID recovers the original receipt.
- `delegatedBySessionId` identifies the sender across checkouts. `parentSessionId` is local sidebar organization. A worker can message its delegator with `send_session_message(to:"parent")`. A follow-up assignment gets its own completion receipt. An orchestrator’s answer to its own worker also arms a return when the answer starts or steers another turn.
- The backend stores notices before dispatch, reconciles completions after restart, and batches bounded reply excerpts. When a worker delegates again, its upstream result waits for the nested work and the worker's subsequent synthesis. Explicit stops and plan mode retain their normal runtime behavior. If a provider's acceptance is uncertain, the desktop exposes that receipt under Tasks. The orchestrator can collect its saved outcome with `collect_orchestrator_result` without replaying the send.
- `ask_orchestrator_user` accepts a short Markdown brief or an exact artefact address from the orchestrator or one of its tasks. A forwarded question can retain the originating worker and pending provider request ID. The tool returns the question ID, artefact ID and revision. A human answer is saved before dispatch and sent to the original orchestrator with those references. An agent's message never grants a human approval.
- `get_orchestrator_work` reads bounded, independently paged task and decision windows. Use `get_pending_action` and `answer_worker_question` for structured worker questions. Provider permission requests retain their explicit approval path.

The production desktop capture scenario is `scripts/desktop-capture/scenarios/repository-orchestrators.mjs`, exercised against the connected Angular preview. It uses isolated test data.

## Design choices

Claude Code gives a lead and its teammates separate conversation histories and lets them exchange messages. Elevenex keeps that property across tasks and makes a worker's terminal result a runtime responsibility. [Claude Code agent teams](https://code.claude.com/docs/en/agent-teams)

Codex supports focused subagent assignments and collecting results in the parent thread. A short assignment and a bounded result excerpt leave room in the orchestrator conversation for the user's other decisions. [Codex subagents](https://developers.openai.com/codex/subagents/)

Antigravity lets users review structured artefacts while agents work across workspaces. In Elevenex a question identifies its feature, the choice and the revision that informed it, so a user returning from another feature can decide without reading the worker transcript. [Antigravity agent manager](https://antigravity.google/blog/introducing-google-antigravity) · [Artefact review](https://antigravity.google/docs/artifact-review)
