import type { TaskTerminalAgent } from "@elevenex/shared";
import { invalidResponse } from "./transport";
import { generation, integer, object, text } from "./terminal-validation";

export function parseTerminalAgent(
  raw: unknown,
  processGeneration: unknown,
): TaskTerminalAgent {
  const agent = object(raw),
    state = agent["state"],
    control = agent["control"];
  const runId = generation(agent["runId"]);
  if (
    (agent["shared"] !== undefined && agent["shared"] !== true) ||
    (agent["shared"] !== true && runId !== processGeneration) ||
    !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(runId) ||
    (state !== "pending_approval" &&
      state !== "starting" &&
      state !== "running" &&
      state !== "exited" &&
      state !== "stopped" &&
      state !== "failed_to_start" &&
      state !== "outcome_unknown") ||
    (control !== "agent" && control !== "human" && control !== "command")
  )
    throw invalidResponse();
  const proposal =
    agent["proposal"] === undefined ? undefined : object(agent["proposal"]);
  if (
    (state === "pending_approval") !== !!proposal ||
    (proposal && typeof proposal["shell"] !== "boolean")
  )
    throw invalidResponse();
  return {
    ...(agent["shared"] === true ? { shared: true as const } : {}),
    runId,
    sessionId: integer(agent["sessionId"], 1),
    state,
    control,
    ...(agent["exitCode"] === undefined
      ? {}
      : {
          exitCode:
            agent["exitCode"] === null
              ? null
              : integer(agent["exitCode"], -2147483648, 4294967295),
        }),
    ...(proposal
      ? {
          proposal: {
            command: text(proposal["command"], 8192),
            cwd: text(proposal["cwd"], 8192),
            shell: proposal["shell"] === true,
          },
        }
      : {}),
    ...(agent["detail"] === undefined
      ? {}
      : { detail: text(agent["detail"], 512) }),
  };
}
