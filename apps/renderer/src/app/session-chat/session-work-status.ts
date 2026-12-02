import type { SessionChatWorkStatus } from "@elevenex/shared";
import type { Status } from "../ui";

const states: Readonly<
  Record<SessionChatWorkStatus, { label: string; tone: Status }>
> = {
  pending: { label: "Starting", tone: "queued" },
  running: { label: "Running", tone: "running" },
  waiting: { label: "Needs input", tone: "attention" },
  paused: { label: "Paused", tone: "queued" },
  completed: { label: "Finished", tone: "done" },
  interrupted: { label: "Interrupted", tone: "queued" },
  stopped: { label: "Stopped", tone: "queued" },
  error: { label: "Failed", tone: "failed" },
  closed: { label: "Closed", tone: "done" },
  unavailable: { label: "Status unavailable", tone: "queued" },
};
export const sessionWorkStatus = (status: SessionChatWorkStatus = "running") =>
  states[status];
