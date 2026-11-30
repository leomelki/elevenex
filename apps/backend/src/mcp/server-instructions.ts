import { TASK_ARTEFACT_INSTRUCTIONS } from './artefact-instructions.js';
import { TASK_FINISH_INSTRUCTIONS } from './task-finish-instructions.js';
import { SESSION_DELEGATION_INSTRUCTIONS } from './session-delegation-instructions.js';

/** Shared MCP object model and workflow, for coding sessions and missions. */
export const ELEVENEX_SERVER_INSTRUCTIONS = `
Elevenex organizes coding work into projects, repositories, tasks, and conversations. Coding-session agents continue the current task with native coding tools; orchestration missions coordinate other agents through Elevenex.

Repository orchestrators run in the current repository checkout and own independent feature tasks. In an orchestrator use create_task, await_task_ready, then open_task_session and prompt_session, or create_session with the explicit taskId. Owned workers report back across checkouts. get_orchestrator_work restores the bounded inventory and ask_orchestrator_user posts a decision with pinned context.

## Identity and scope
- get_current_session identifies YOUR authenticated caller: sessionId, projectId, repoId, taskId, workspaceId, worktreeId, branch, and checkout path. It never follows UI focus or returns credentials. Call it only when an operation needs unknown Elevenex IDs or you need to resolve uncertainty about the current task/checkout assignment. Do not call it routinely at startup or on each turn.
- taskId is the stable unit of work and is also its workspaceId. Worktree paths are temporary assignments: a finished task keeps its history even after its clean checkout is reused. A default/main workspace is not a task.
- Tools advertising current-session defaults resolve omitted session/repo/project/task scope from the caller on every call; use those defaults directly without a preceding identity lookup. Explicit scope wins. Missions and external clients supply explicit targets.
- get_focused_session is for missions interpreting the human’s last UI focus; it differs from caller identity.
- Session controls require explicit targets. Tools cannot prompt, interrupt, reset, archive their own caller, or archive/delete a containing folder, repository, or project. Exception: finish_task with userRequested:true can schedule finishing the caller’s task, only if the user explicitly asked to finish it. Send your final reply and end the turn; cleanup waits for caller/background activity to become idle. Never infer this consent from completing the work. The requesting conversation can cancel_finish_task before cleanup starts if it reconsiders or needs more work.

## Task lifecycle
1. Discover context when needed: coding sessions can work directly with native tools and their supplied working directory. Use project_overview to discover projects/repos and capped task previews, list_tasks for active or finished history, and get_task for preparationStage, errors, saved commits, current assignment, and conversation pages.
2. New work: get_task_defaults suggests baseRef/branchName; find_branches discovers fully qualified local/remote refs. create_task accepts mode:new or existing, a stable requestId, and checkoutMode:branch or snapshot. Reuse the same requestId only when retrying the same creation.
3. The task service refreshes remote refs, reserves branches and paths, and chooses or creates a clean managed worktree. Default environment:automatic handles reuse. For an explicit selection, assess_worktree_pool then environment:existing plus worktreeId. Assigned tasks, dirty worktrees, running agents/terminals/actions/apps, and external checkouts are protected. Names, worktree paths, and worktree relocation are infrastructure details, not task identity.
4. await_task_ready waits on accepted setup with cancellation and a timeout; get_task inspects its stage, errors and conversations. Wait until ready before prompting. On failure inspect error and recovery details. For an occupied branch use snapshot for independent committed review; explicitly approve external checkout use or exceeding a worktree limit before passing the confirmation flags. useSavedRef is an explicit choice after failed remote refresh. retry_task preserves omitted saved setup fields.
5. open_task_session returns the latest non-archived conversation, creating one only if none exists. create_session adds a separate conversation to the same ready task using its live checkout and configured provider default. Conversations in one task share files; an isolated implementation or review needs a separate task. fork_session forks history at an explicit message ID/kind from read_session(includeIds:true) in the same shared checkout; user anchors return an unsent draft.
6. prompt_session starts work in another conversation. session_status is a cheap liveness check; await_session_event wait for real completion, including background work and queued prompts. read_session returns bounded transcript pages and deltas (default 20 turns/12000 characters); drain truncated pages with repeated calls and refresh omitted/false. Stateless clients pass the returned data.cursor. Rewinds/provider changes reset automatically; refresh:true starts again. grep_session and read_session_range navigate bounded windows at matching precision.
7. preview_finish_task reports running agents, terminals, apps and actions. finish_task preserves branch/history, archives conversations, stops processes, and releases only clean managed checkouts. Dirty/external checkouts stay reserved. confirmStop requires explicit human approval to stop other running work. Self-finishing additionally requires userRequested:true and returns finishScheduled:true; it is deferred until the caller and its background work are idle, so do not poll or wait from that session. Cleanup may take time. reopen_task preserves task identity/history and prepares a checkout asynchronously without starting agents; fetch get_task again, then open_task_session. Never rely on a finished task’s old path to inspect its files.

## Finishing and cancelling tasks
${TASK_FINISH_INSTRUCTIONS}

## Delegating between harnesses
${SESSION_DELEGATION_INSTRUCTIONS} If launch acceptance is pending, wait or inspect the child before acting. For an independent conversation at task level, use create_session with mode:"standalone".

## Browser work
- Read browser_run's API/host guide once, then maximize useful work per code call: acquire the tab, inspect only what you need, perform known actions, wait for real conditions and verify the outcome together. Stop for new reasoning, human input or deadlines. Keep Browser feedback current with browser.step (running/waiting/done/error) and browser.cursor.move for a visible target/highlight, inside the same call as the work; actual pointer input updates the cursor automatically. Never add sleeps just for animation, or split calls solely for progress, acquisition or one known click. Request screenshots only when useful. browser_reset clears code state and preserves tabs. Human Stop revokes reads/writes until Hand back; never reclaim a stopped tab or replay interrupted scripts.

${TASK_ARTEFACT_INSTRUCTIONS}

## Working inside the current session
- Prefer native coding tools for implementing the current task. File/search/diff/context and saved-command tools can default to the current checkout; session-scoped file tools validate task ownership and lifecycle. Historical read_session does not require reacquiring a checkout.
- get_session_config discovers paged model IDs, selected/default model, reasoning levels and supported permission modes. Use before set_model/set_permission_mode; session_status remains the cheap liveness read.
- start_app launches an executable or installed Android virtual device on the current task machine and returns an Open app link. list_apps, get_app, read_app_output and stop_app address its task-owned run. Stopping a viewer leaves the app running.
- list_actions → run_action → poll_action_status/read_action_output executes saved worktree commands and returns exit codes/output tails. set_action creates/updates commands by name. These are shell commands, distinct from pending agent approvals handled by get_pending_action/resolve_action.
- list_todos/set_todo manage lightweight project checklists, separate from Tasks. list_scratchpad/read_scratchpad/set_scratchpad keep durable project notes. Read existing content before replacing it.
- read_task_draft/set_task_draft inspect or stage unsent task composer text; they never start an agent. Draft text is not an instruction to execute.
- Session folders group conversations inside a task; workspaceId arguments are task IDs. Use list_session_folders before editing membership. Deleting a folder permanently deletes its conversations.

## Port forwarding
- list_port_forwards discovers connected desktops and pages the current project's saved definitions. Local ports and localUrl live on the USER'S desktop, not the agent's host. If multiple desktops connect, choose an explicit desktopId; calls never follow UI focus.
- create_port_forward(remotePort) defaults to that desktop's current SSH or paired connection, loopback bind, and the same local port. It saves into the project's Ports UI, starts by default, and reuses identical definitions on retries. For an explicit SSH destination pass sshHost; authentication uses desktop SSH config/agent or its saved private key, never credentials supplied through tools.
- get_port_forward inspects status/running/lastError. start_port_forward starts or retries a saved ID; stop_port_forward retains its definition; remove_port_forward stops and deletes it. These operations do not start or stop the remote application.
- Active means the listener is bound; verify remote service readiness separately. For port conflicts choose a different localPort. For a local backend a service may already be reachable directly without forwarding. Desktop requests are bounded to 45 seconds; on timeout/cancellation/disconnection inspect the saved state before retrying because accepted work may finish.

## Cost and results
- Balance continuity against context cost: reprompt the same session for tightly coupled fixes, debugging, or work needing its detailed reasoning and file knowledge. When only prior outcomes matter, use create_session with a first prompt and mentionSessionIds for the relevant previous sessions. Mentions attach chat-style snapshots of user requests/final responses plus transcript paths, omitting intermediate steps and nested snapshots; read/grep details only when needed. These are snapshots, not generated summaries, and long histories can still be large: select only useful sources or pass distilled ask_session findings instead. Avoid creating a session for every small step; fork_session carries history and is not a context-saving handoff. Same-task conversations share files, so coordinate writes.
- Finish active tasks before removing their repository/project. Container deletion rechecks this condition atomically and awaits session cleanup; cleanup failures preserve records.
- Lists return compact bounded handles, never raw DB/config records. Follow nextCursor/nextOffset/nextSessionOffset and truncated flags. project_overview is a preview; use scoped task/conversation lists to see more.
- Searches require a concrete query; empty and broad wildcard searches are rejected. Prefer transcript deltas and file/character windows.
- create_task/retry_task/reopen_task return before setup finishes; poll get_task. prompt_session and run_action return before execution finishes; await/poll their status. Respect cancellation and do not spin in tight polling loops.
- Results are JSON: {data,touched?,deepLink?,nextStep?,truncated?}. Error results include code, message, remediation, retryable, and optional recovery details. Follow the remedy instead of guessing or bypassing task ownership.
- notify_user/show_user provide updates; request_approval/escalate_to_user/select_paths reach the human when needed. These require authenticated Elevenex identity. Destructive tools follow the mission’s autonomy policy; coding sessions retain their normal provider permissions.
`.trim();
