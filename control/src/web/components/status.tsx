import type { CheckState, PlanIssueState, PullRequest, RunStatus, WorkbenchState } from "../../shared/types";
import { useStore } from "../store";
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
/**
 * An issue in review whose run opened a PR: what the PR is waiting for.
 * "Your review" only while it still needs your review. Undefined when the PR
 * isn't open (merged, closed, or not read yet), and the plain label stays.
 */
export function prReviewLabel(pull: PullRequest | undefined, paused: boolean): [Tone, string, string?] | undefined {
  if (!pull) return undefined;
  if (pull.reviewState === "changes-requested") return ["warn", "Changes requested"];
  if (pull.reviewState !== "approved") return pull.automerge?.needsUser ? ["warn", "Your review", pull.automerge.why] : ["warn", "Your review"];
  if (paused) return ["neutral", "Approved · plan paused", "Pausing a plan also stops its merges. Resume it to merge."];
  if (!pull.automerge) return ["neutral", "Approved · not merged", "The merge bot doesn't handle this PR. Merge it yourself."];
  if (pull.automerge.needsUser) return ["warn", "Approved · needs you", pull.automerge.why];
  return ["info", "Approved · merging", pull.automerge.why];
}

/** Pairs a plan issue with its open PR, from the PR's URL. */
export function pullFor(pulls: PullRequest[], url: string | undefined): PullRequest | undefined {
  const m = url && /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(url);
  return m ? pulls.find((p) => p.repo.toLowerCase() === m[1]!.toLowerCase() && p.number === Number(m[2])) : undefined;
}

export function IssuePill({ state, pull, paused = false }: { state: PlanIssueState; pull?: PullRequest; paused?: boolean }) {
  const pr = state === "review" ? prReviewLabel(pull, paused) : undefined;
  const [tone, label, why] = pr ?? ISSUE[state];
  const pill = <Pill tone={tone} dot={state === "running"}>{label}</Pill>;
  return why ? <span title={why}>{pill}</span> : pill;
}

/** IssuePill for a plan issue, with its PR's state when it has one. */
export function PlanIssuePill({ issue, paused }: { issue: { state: PlanIssueState; result?: "pr" | "done"; pr?: string }; paused: boolean }) {
  const pull = useStore((s) => (issue.result === "done" ? undefined : pullFor(s.pulls, issue.pr)));
  return <IssuePill state={issue.state} pull={pull} paused={paused} />;
}
