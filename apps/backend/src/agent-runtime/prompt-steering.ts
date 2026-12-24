import type { AgentPromptOptions } from './agent-runtime.types.js';

/** Queued work reserves later turns. Agent updates can still join the current
 * turn, including assignments that don't carry the agentMessage marker. */
export function shouldAttemptSteering(
  options: AgentPromptOptions,
  state: { queuePaused?: boolean; pendingPrompts: readonly unknown[] } | undefined,
): boolean {
  if (options.queue || state?.queuePaused) return false;
  if (options.requireSteering) return true;
  return !!options.preferSteering && (!options.human || !state?.pendingPrompts.length);
}
