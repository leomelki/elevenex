/** Grants for the lead's runtime. Each call still passes the MCP authority gate. */
export const orchestratorToolNames = [
  'lead_board', 'set_plan', 'start_tasks', 'message_agent', 'answer_agent',
  'stop_agent', 'release_task', 'ask_user', 'read_report', 'draft_brief',
  'write_brief', 'read_brief', 'withdraw_decision', 'add_rule', 'finish_goal',
  'propose_git_action', 'read_session', 'read_session_range', 'find_branches',
  'await_session_event', 'notify_user',
] as const;
