# Inbox

Open **Inbox** in the connected workspace and choose **New goal**. Select a project and repository, describe the result and any limits, then send. A goal can include a request for independent work in parallel. Each new user goal has its own checkout. For a change to an existing deliverable, open the result and choose **Request change**.

The first goal in a project establishes its lead. The project heading reaches that lead. **Ask** sends a question, **Steer** changes an instruction, and a decision can be answered with a choice or free text. Check the recipient and scope before sending. A project change can affect several goals. An answer to a product question grants no permission to ship.

Inbox appears above **Search tasks and tools** when the selected machine reports support. If an SSH server is still on an older version, leave the update dialog open. The desktop updates and connects automatically as soon as the server is free. **Connect for now** lets you finish existing work on a compatible older version. Reconnect afterwards to update. See [server updates](../apps/desktop/REMOTE_DEVELOPMENT.md#which-engine-runs).

**Main** is a private, read-only contact on this machine. It can summarize recent project results and suggest a destination. Its input includes up to 40 project and top-level goal summaries, current result references, reported gaps and the presence of open decisions. It does not get peer messages, private questions or full project transcripts. Main needs a ready task to host its session and uses none of that task's files. Choose a destination explicitly to start or change work. A result link from Main uses the corresponding result in the current Inbox pages.

## What counts as a result

**Ready** means there is a specific candidate to try. The engine records its Git tree and base commit. The agent reports supporting checks and outstanding gaps. A direct answer to a single goal can carry a snapshot automatically when the checkout changed and there is no delegation or open decision. An ordinary reply alone cannot settle other assignments. The host has no independent pass/fail signal for tests run inside a model turn.

Use **Activity** for the source history, interrupted attempts, private coordination and earlier results. **View current changes** opens the live checkout. An artefact link with a revision opens that version in the existing desktop viewer. Accepting a result verifies the selected version, owner, idle state, decisions and current tree. Acceptance records feedback. It does not commit, push, publish or release anything.

**Pause** halts new sessions for that goal and its delegated work and requests interruption of the current attempt. A separate pause survives resuming a larger scope. **Stop** ends the obligation and revokes its grants. Files and effects that already happened remain. After interruption, inspect the latest files, conversation and outstanding decisions. **Resume** requests reconciliation from the checkpoint. A fresh owner gets the existing workspace, brief, amendments, observations and open decisions with a new generation.

## Execution and authority

Managed work currently requires an authenticated Codex installation that can confirm the requested model, effort, isolated environment, approval policy and MCP configuration. The engine uses the machine's Codex selection. An unsupported profile stops in recovery. Ordinary conversations retain their own harness and permission settings.

Writers use the provider's workspace-write sandbox with a single task root. Network access, permission upgrades, inherited MCP tools, hooks and native helpers are disabled. The sandbox can limit local tooling such as a toolchain installed outside the workspace. Main has no execution environment or agent tools. No unattended external-effect executor is enabled. A workspace sandbox relies on the host and provider and should not be used as a separate security principal for untrusted repositories or secrets.

Managed checkout creation uses a locally available commit and requires Git 2.37 or newer. A delegate starts at the parent's committed HEAD. Use a finding or an immutable candidate to share changes outside that commit. See [Git compatibility](git-compatibility.md#inbox-checkouts) for isolation restrictions, the eight-candidate retention window and pack limits.

## Engine boundaries

- `store/schema/3-inbox.sql` keeps outcomes, membership generations, events, dependencies, decisions, watches, operations and deliveries. Original goals and user amendments stay separate from the editable brief.
- `session/src/inbox` owns user commands, tool actions, context, bounded projections and dispatch. The ordinary session actor remains the only provider writer. It rechecks the owner and delivery before starting. The engine checks them again after slow work and before committing an effect.
- `work` owns allocation and candidate retention. A separate operation key protects checkout creation across lost responses. A crash during setup leaves an interrupted allocation for inspection. Stopping a goal preserves the user's task and its files.
- `server/src/routes/inbox.rs` accepts only workspace requests. Agent actions pass through `mcp/src/tools/inbox` with the authenticated session identity. Detached review credentials have no Inbox access. User commands, decisions and agent permissions are separate.
- A transaction saves each accepted command, its source and any delivery together. A repeated operation key with identical input returns the receipt. Different input conflicts. Before retrying an uncertain request, look up its receipt. Restart moves unresolved deliveries into recovery instead of replaying them.
- Dispatch wakes on committed work or an explicit checkpoint. It limits managed turns to eight, with two slots reserved for user input, resume and handoff. One session runs at most one attempt. Waiting notices coalesce. A worker return already included in the caller's result can be consumed without another turn. Unattended capacity also depends on the project's checkout limit.

## Agent choices

Owners can work alone or organize their work as needed. Each tool is optional. A direct question and its reply use a durable return address. A delegated outcome gets an isolated writer and returns to its caller. The caller chooses how to integrate the result.

| Tool | Purpose |
| --- | --- |
| `context` | Read the current brief, owners, decisions, amendments and visible sources. Use `#N` for one event. Follow `before` even through an empty filtered page. |
| `record` | Share a finding, link observed dependencies with `dependsOn`, or explicitly update the owner's brief. |
| `send` | Inform without a turn, ask a peer a question, or answer a question once. |
| `delegate` | Assign independent work in this project with its own address and return path. |
| `resume_when` | Register or cancel a one-shot subscription to another outcome, optionally with a deadline. |
| `ask` | Describe a material user decision, recommendation, affected work and choices. Other work can continue. |
| `save_task_artefact` | Save a versioned preview within the current task. |
| `present` | Return an output, observations, gaps and source IDs in `basedOn`. The host captures the checkout. |
| `inspect_candidate` | Inspect a permitted result's frozen change set before integration. |
| `handoff` | Leave a checkpoint and request a replacement after this turn closes. |

A correction or changed input invalidates linked evidence and can wake the affected owners. Dependency coverage depends on the links agents discover. An owner should still inspect the actual consumers and test the finished journey.

See the [renderer guide](../apps/renderer/src/app/inbox/README.md) for composition, keyboard controls, preview and capture instructions.
