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
  estimate: number; // output tokens; 0 = none set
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

/** What the control plane keeps per issue. Never read from GitHub. */
export interface IssueRecord {
  approved?: { content: Content; at: string };
  /**
   * The newest attempt. Saved before the run starts, so a crash in between
   * can't start it twice. Only the user can start another attempt.
   */
  attempt?: { at: string; outcome: RunOutcome };
}

export function contentOf(i: QueueIssue): Content {
  return { title: i.title, body: i.body, blockedBy: i.blockedBy.map((d) => d.ref), estimate: i.estimate };
}

/**
 * Identifies one version of an issue. The UI sends back the hash of the
 * version it showed, so approving can't cover an edit made in the meantime.
 */
export function contentHash(c: Content): string {
  const blockedBy = [...new Set(c.blockedBy.map((r) => r.toLowerCase()))].sort();
  return createHash("sha256").update(JSON.stringify([c.title, c.body, blockedBy, c.estimate])).digest("hex");
}

export type Approval = "draft" | "approved" | "changed";

export function approvalOf(i: QueueIssue, r: IssueRecord | undefined): Approval {
  if (!r?.approved) return "draft";
  return i.complete && contentHash(r.approved.content) === contentHash(contentOf(i)) ? "approved" : "changed";
}

/**
 * Done means the user closed it as completed, directly or by merging its PR.
 * Agents can close issues, and GitHub also counts "not planned" as closed.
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
export function statusOf(i: QueueIssue, r: IssueRecord | undefined, userLogin: string): Status {
  if (isDone(i.closed, userLogin)) return { state: "done" };
  if (i.closed) return { state: "closed", why: closedWhy("It", i.closed) };
  switch (r?.attempt?.outcome) {
    case "starting": return { state: "failed", why: "Starting its run was interrupted. Check the workbench, then run it again." };
    case "running": return { state: "running" };
    case "blocked": return { state: "blocked", why: "Its run is waiting for you." };
    case "review": return { state: "review", why: "Its run has finished. Merge its PR or close the issue." };
    case "failed": return { state: "failed", why: "Its run failed. Run it again when you're ready." };
  }
  if (!i.complete) return { state: "unapproved", why: "GitHub returned only part of this issue." };
  const approval = approvalOf(i, r);
  if (approval !== "approved") {
    return { state: "unapproved", why: approval === "draft" ? "Not approved yet." : "Changed since you approved it." };
  }
  if (!(i.estimate > 0)) return { state: "unapproved", why: "It has no estimate." };
  const open = i.blockedBy.filter((d) => !d.closed).map((d) => d.ref);
  if (open.length) return { state: "waiting", why: `Waiting for ${open.join(", ")}.` };
  const odd = i.blockedBy.find((d) => !isDone(d.closed, userLogin));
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

// --- Usage --------------------------------------------------------------------

export const WINDOWS = ["five_hour", "seven_day"] as const;
export type WindowName = (typeof WINDOWS)[number];

/** usage.json, written by wb. `at` is the earliest the reading can be from. */
export interface Reading {
  at: string;
  status: string;
  windows: Record<WindowName, { used: number; resetsAt: string; status: string }>;
}

export interface QuotaSettings {
  /** Share of each window kept for the user, in percent. */
  reservePct: Record<WindowName, number>;
  /** Output tokens that use 1% of each window. Lower is more careful. */
  tokensPerPct: Record<WindowName, number>;
}

export const DEFAULT_QUOTA: QuotaSettings = {
  reservePct: { five_hour: 30, seven_day: 20 },
  // Deliberately low. Recorded runs of 1,600 to 5,200 tokens moved the 5-hour
  // reading by about 1%, rounded, including any other use at the time.
  tokensPerPct: { five_hour: 2_000, seven_day: 10_000 },
};

export const MAX_READING_AGE_MS = 10 * 60_000;
const CLOCK_SKEW_MS = 60_000;
const ALLOWED = new Set(["allowed", "allowed_warning"]);

/** Why a reading can't be used now, or undefined if it can. */
export function readingProblem(r: Reading | undefined, now: number): "missing" | "outdated" | "limited" | undefined {
  if (!r?.windows) return "missing";
  const at = Date.parse(r.at);
  if (!Number.isFinite(at) || at > now + CLOCK_SKEW_MS) return "missing";
  for (const name of WINDOWS) {
    const w = r.windows[name];
    if (!w || !Number.isFinite(w.used) || w.used < 0 || !Number.isFinite(Date.parse(w.resetsAt))) return "missing";
  }
  // Once any window has reset, its percentage is out of date.
  if (now - at > MAX_READING_AGE_MS || WINDOWS.some((n) => Date.parse(r.windows[n].resetsAt) <= now)) return "outdated";
  if (!ALLOWED.has(r.status) || WINDOWS.some((n) => !ALLOWED.has(r.windows[n].status))) return "limited";
  return undefined;
}

/**
 * How far over their estimates recent runs went (median, never below 1), so
 * low estimates count for more. Runs under their estimate don't earn extra.
 */
export function overrunFactor(history: { estimate: number; actual: number }[]): number {
  const ratios = history.filter((h) => h.estimate > 0 && h.actual > 0).slice(-10).map((h) => h.actual / h.estimate).sort((a, b) => a - b);
  if (ratios.length < 3) return 1;
  const mid = Math.floor(ratios.length / 2);
  return Math.max(1, ratios.length % 2 ? ratios[mid]! : (ratios[mid - 1]! + ratios[mid]!) / 2);
}

export interface QuotaResult {
  ok: boolean;
  why?: string;
  /** When it's worth checking again, if usage is what's in the way. */
  retryAt?: number;
}

/** Whether a run with this estimate fits above the reserve in both windows. */
export function quotaCheck(r: Reading | undefined, estimate: number, s: QuotaSettings, factor: number, now: number): QuotaResult {
  const problem = readingProblem(r, now);
  if (problem === "limited") return { ok: false, why: "Claude's usage limit is reached.", retryAt: nextReset(r!, now) };
  if (problem) return { ok: false, why: `The usage reading is ${problem}.` };
  if (!(estimate > 0) || !Number.isFinite(estimate) || !(factor >= 1)) return { ok: false, why: "It has no usable estimate." };
  const tight: { why: string; resetsAt: number; never: boolean }[] = [];
  for (const name of WINDOWS) {
    const perPct = s.tokensPerPct[name];
    const reserve = s.reservePct[name];
    if (!(perPct > 0) || !(reserve >= 0 && reserve <= 100)) return { ok: false, why: "The usage settings aren't valid." };
    const w = r!.windows[name];
    const need = (estimate * factor) / perPct;
    const free = 100 - reserve - w.used * 100;
    if (need > free) {
      const label = name === "five_hour" ? "5-hour" : "weekly";
      const never = need > 100 - reserve;
      tight.push({
        never, resetsAt: Date.parse(w.resetsAt),
        why: never
          ? `It needs about ${Math.ceil(need)}% of the ${label} window, more than the ${100 - reserve}% above your reserve. Split it or change the usage settings.`
          : `It needs about ${Math.ceil(need)}% of the ${label} window, and ${Math.max(0, Math.floor(free))}% is free above your reserve.`,
      });
    }
  }
  if (!tight.length) return { ok: true };
  const never = tight.find((t) => t.never);
  if (never) return { ok: false, why: never.why };
  // Every window that's too full has to reset first.
  const last = tight.reduce((a, b) => (b.resetsAt > a.resetsAt ? b : a));
  return { ok: false, why: last.why, retryAt: last.resetsAt };
}

function nextReset(r: Reading, now: number): number {
  const limited = WINDOWS.filter((n) => !ALLOWED.has(r.windows[n].status)).map((n) => Date.parse(r.windows[n].resetsAt));
  const times = limited.length ? [Math.max(...limited)] : WINDOWS.map((n) => Date.parse(r.windows[n].resetsAt));
  return Math.min(...times.filter((t) => t > now));
}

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
 * The one issue to start next, or undefined. There is one scheduled run at a
 * time across all plans. Whether it fits is checked afterwards; if it doesn't,
 * nothing else starts instead, or small issues could hold up a big one forever.
 */
export function pickNext(plans: PlanQueue[], userLogin: string): { plan: string; issue: QueueIssue } | undefined {
  const active = plans.some((p) => Object.values(p.records).some((r) => r.attempt?.outcome === "starting" || r.attempt?.outcome === "running"));
  if (active || !userLogin) return undefined;
  const ready = plans.flatMap((p, order) => (!p.running || !p.available ? [] : p.issues
    .filter((i) => statusOf(i, p.records[i.ref], userLogin).state === "ready")
    .map((issue) => ({ plan: p.id, order, issue }))));
  ready.sort((a, b) => a.issue.priority.localeCompare(b.issue.priority) || a.order - b.order
    || a.issue.position - b.issue.position || a.issue.ref.localeCompare(b.issue.ref));
  return ready[0] && { plan: ready[0].plan, issue: ready[0].issue };
}
