import type { CheckState, PlanIssueState, RunStatus, WorkbenchState } from "../../shared/types";
import { Pill, type Tone } from "./ui";

const RUN: Record<RunStatus, [Tone, string]> = {
  queued: ["neutral", "Queued"], running: ["info", "Running"], "pr-opened": ["ok", "PR opened, waiting"],
  blocked: ["warn", "Blocked"], failed: ["danger", "Failed"], done: ["neutral", "Done"], stopped: ["neutral", "Stopped"],
};
export const runLabel = (s: RunStatus): string => RUN[s][1];

export function RunPill({ status }: { status: RunStatus }) {
  const [tone, label] = RUN[status];
  return <Pill tone={tone} dot={status === "running"}>{label}</Pill>;
}

const WB: Record<WorkbenchState, [Tone, string]> = {
  starting: ["info", "Starting"], idle: ["neutral", "Idle"], running: ["info", "Running"],
  blocked: ["warn", "Waiting on you"], stopped: ["neutral", "Stopped"], error: ["danger", "Error"],
};
export function WorkbenchPill({ state }: { state: WorkbenchState }) {
  const [tone, label] = WB[state];
  return <Pill tone={tone} dot={state === "running" || state === "starting"}>{label}</Pill>;
}

const CHECK: Record<CheckState, [Tone, string]> = {
  success: ["ok", "Checks pass"], failure: ["danger", "Checks fail"], pending: ["info", "Checks running"], none: ["neutral", "No checks"],
};
export function ChecksPill({ state, summary }: { state: CheckState; summary?: string }) {
  const [tone, label] = CHECK[state];
  return <Pill tone={tone} dot={state === "pending"}>{summary ?? label}</Pill>;
}

const ISSUE: Record<PlanIssueState, [Tone, string]> = {
  done: ["ok", "Done"], running: ["info", "Running"], ready: ["accent", "Ready"], waiting: ["neutral", "Waiting"],
  closed: ["warn", "Closed, not done"], unapproved: ["neutral", "Not ready"], review: ["warn", "Your review"],
  deferred: ["neutral", "Deferred"], blocked: ["warn", "Blocked"], failed: ["danger", "Failed"],
};
export function IssuePill({ state }: { state: PlanIssueState }) {
  const [tone, label] = ISSUE[state];
  return <Pill tone={tone} dot={state === "running"}>{label}</Pill>;
}
