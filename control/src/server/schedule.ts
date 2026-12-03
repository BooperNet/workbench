// The scheduler's rules. Pure functions: no GitHub, Podman, clock or files.
//
// They fail closed. Anything unknown (usage, who closed a dependency, whether
// a run started) means "don't start", never "probably fine".
import { createHash } from "node:crypto";

/** "owner/name#number". Issue numbers alone can clash: a plan can span repos. */
export type IssueRef = string;

/** What defines the work. Runs use the approved copy, never the current text. */
export interface Content {
  title: string;
  body: string;
  blockedBy: IssueRef[];
}

export interface Closed {
  reason: string; // GitHub's stateReason: COMPLETED, NOT_PLANNED, DUPLICATE, ...
  /** Who closed it. Merging a PR that closes an issue counts as the merger. */
  by?: string;
}

export interface Dependency {
  ref: IssueRef;
  closed?: Closed; // absent: open
}

export interface QueueIssue extends Omit<Content, "blockedBy"> {
  ref: IssueRef;
  blockedBy: Dependency[];
  closed?: Closed;
  priority: "P0" | "P1" | "P2";
  /** Place in the Project. Issues that aren't in it come last. */
  position: number;
  /** False if GitHub returned only part of it (e.g. too many dependencies). */
  complete: boolean;
}

export type RunOutcome = "starting" | "running" | "blocked" | "review" | "failed";
/** How a run in review ended: with a PR, or done without one (the user checks it and closes the issue). */
export type RunResult = "pr" | "done";

/** What the control plane keeps per issue. Never read from GitHub. */
export interface IssueRecord {
  approved?: { content: Content; at: string };
  /**
   * The newest attempt. Saved before the run starts, so a crash in between
   * can't start it twice. Only the user can start another attempt.
   */
  attempt?: { at: string; outcome: RunOutcome; result?: RunResult };
  /** Where its PR's automatic merge stands. */
  merge?: { why?: string };
}

/** Whether our own records say that an issue's PR was merged automatically. */
export type Merged = (ref: IssueRef) => boolean;

export function contentOf(i: QueueIssue): Content {
  return { title: i.title, body: i.body, blockedBy: i.blockedBy.map((d) => d.ref) };
}

/**
 * Identifies one version of an issue. The UI sends back the hash of the
 * version it showed, so approving can't cover an edit made in the meantime.
 */
export function contentHash(c: Content): string {
  const blockedBy = [...new Set(c.blockedBy.map((r) => r.toLowerCase()))].sort();
  return createHash("sha256").update(JSON.stringify([c.title, c.body, blockedBy])).digest("hex");
}

/**
 * The hashes an attempt may have saved for this approved version: runs
 * started before estimates were removed hashed the estimate too.
 */
export function attemptHashes(c: Content & { estimate?: number }): string[] {
  const blockedBy = [...new Set(c.blockedBy.map((r) => r.toLowerCase()))].sort();
  const old = typeof c.estimate === "number" ? [createHash("sha256").update(JSON.stringify([c.title, c.body, blockedBy, c.estimate])).digest("hex")] : [];
  return [contentHash(c), ...old];
}

export type Approval = "draft" | "approved" | "changed";

export function approvalOf(i: QueueIssue, r: IssueRecord | undefined): Approval {
  if (!r?.approved) return "draft";
  return i.complete && contentHash(r.approved.content) === contentHash(contentOf(i)) ? "approved" : "changed";
}

/**
 * Done means the user closed it as completed, directly or by merging its PR.
 * Agents can close issues, and GitHub also counts "not planned" as closed.
 * Automatic merges also count, but only from our own records (`Merged`): an
 * agent can write "Closes #n" for any issue, so being closed proves nothing.
 */
export function isDone(closed: Closed | undefined, userLogin: string): boolean {
  return !!closed && !!userLogin && closed.reason === "COMPLETED" && closed.by?.toLowerCase() === userLogin.toLowerCase();
}

export type QueueState = "done" | "closed" | "running" | "blocked" | "review" | "failed" | "waiting" | "unapproved" | "ready";

export interface Status {
  state: QueueState;
  why?: string;
}

/** Where an issue stands, before looking at usage. Only "ready" can start. */
export function statusOf(i: QueueIssue, r: IssueRecord | undefined, userLogin: string, merged: Merged = () => false): Status {
  if (merged(i.ref) || isDone(i.closed, userLogin)) return { state: "done" };
  if (i.closed) return { state: "closed", why: closedWhy("It", i.closed) };
  switch (r?.attempt?.outcome) {
    case "starting": return { state: "failed", why: "Starting its run was interrupted. Check the workbench, then run it again." };
    case "running": return { state: "running" };
    case "blocked": return { state: "blocked", why: "Its run is waiting for you." };
    case "review": return {
      state: "review",
      why: r.merge?.why ?? (r.attempt.result === "done"
        ? "Finished without a PR. Check the result, then mark it as done."
        : "Its run opened a pull request. Merge it (all of them, if there are several), and the issue is done."),
    };
    case "failed": return { state: "failed", why: "Its run failed. Run it again when you're ready." };
  }
  if (!i.complete) return { state: "unapproved", why: "GitHub returned only part of this issue." };
  const approval = approvalOf(i, r);
  if (approval !== "approved") {
    return { state: "unapproved", why: approval === "draft" ? "Not approved yet." : "Changed since you approved it." };
  }
  const open = i.blockedBy.filter((d) => !d.closed && !merged(d.ref)).map((d) => d.ref);
  if (open.length) return { state: "waiting", why: `Waiting for ${open.join(", ")}.` };
  const odd = i.blockedBy.find((d) => !merged(d.ref) && !isDone(d.closed, userLogin));
  if (odd) return { state: "waiting", why: `${closedWhy(odd.ref, odd.closed!)} Close it as completed yourself, or remove the dependency.` };
  return { state: "ready" };
}

function closedWhy(what: string, c: Closed): string {
  return c.reason === "COMPLETED"
    ? `${what} was closed by ${c.by ?? "someone unknown"}, not by you.`
    : `${what} was closed as ${c.reason.toLowerCase().replaceAll("_", " ") || "unknown"}.`;
}

/** Priority, then place in the Project. The ref only breaks ties. */
export function queueOrder<T extends Pick<QueueIssue, "priority" | "position" | "ref">>(issues: T[]): T[] {
  return [...issues].sort((a, b) =>
    a.priority.localeCompare(b.priority) || a.position - b.position || a.ref.localeCompare(b.ref));
}

export * from "./schedule-usage.ts";

// --- Choosing -----------------------------------------------------------------

export interface PlanQueue {
  id: string;
  running: boolean; // the scheduler is on for this plan
  /** The linked headless workbench can take a run now. */
  available: boolean;
  issues: QueueIssue[];
  records: Record<IssueRef, IssueRecord>;
}

/**
 * The issue to start next, or undefined: the first ready one, by priority,
 * then queue order, then place. Queues are plans and standalone issues. How
 * many runs may be going at once is checked by the caller.
 */
export function pickNext(plans: PlanQueue[], userLogin: string, merged: Merged = () => false): { plan: string; issue: QueueIssue } | undefined {
  if (!userLogin) return undefined;
  const ready = plans.flatMap((p, order) => (!p.running || !p.available ? [] : p.issues
    .filter((i) => statusOf(i, p.records[i.ref], userLogin, merged).state === "ready")
    .map((issue) => ({ plan: p.id, order, issue }))));
  ready.sort((a, b) => a.issue.priority.localeCompare(b.issue.priority) || a.order - b.order
    || a.issue.position - b.issue.position || a.issue.ref.localeCompare(b.issue.ref));
  return ready[0] && { plan: ready[0].plan, issue: ready[0].issue };
}
