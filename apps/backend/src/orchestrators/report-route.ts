/** Same-task delegation owns its own handoffs. A task's current owner takes
 * precedence over a historical cross-task delegator. */
export function reportRoute(
  source: { taskId: number; delegatedBySessionId: number | null },
  delegatorTaskId: number | null,
  ownerSessionId: number | null,
): number | null {
  if (source.delegatedBySessionId && source.taskId === delegatorTaskId)
    return source.delegatedBySessionId;
  return ownerSessionId ?? source.delegatedBySessionId;
}
