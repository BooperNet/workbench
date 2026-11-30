import { describe, expect, it } from "vitest";
import {
  approvalOf, contentHash, contentOf, DEFAULT_QUOTA, isDone, neverFits, overrunFactor, pickNext, queueOrder, quotaCheck,
  readingProblem, statusOf, type IssueRecord, type PlanQueue, type QueueIssue, type Reading, type RunOutcome,
} from "../src/server/schedule.ts";

const ME = "bjornarfl";
const BOT = "boopernet-workbench[bot]";
const NOW = Date.parse("2026-11-29T12:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
const byMe = { reason: "COMPLETED", by: ME };

const issue = (n: number, over: Partial<QueueIssue> = {}): QueueIssue => ({
  ref: `O/r#${n}`, title: `Issue ${n}`, body: "Do it.", blockedBy: [], estimate: 10_000,
  priority: "P1", position: n, complete: true, ...over,
});
const approve = (i: QueueIssue, outcome?: RunOutcome): IssueRecord => ({
  approved: { content: contentOf(i), at: iso(NOW) }, ...(outcome && { attempt: { at: iso(NOW), outcome } }),
});
const state = (i: QueueIssue, r: IssueRecord | undefined = approve(i)) => statusOf(i, r, ME).state;

describe("approval", () => {
  it("covers exactly one version", () => {
    const i = issue(1, { blockedBy: [{ ref: "O/r#2" }, { ref: "O/r#3" }] });
    const r = approve(i);
    expect(approvalOf(i, undefined)).toBe("draft");
    expect(approvalOf(i, r)).toBe("approved");
    for (const change of [{ title: "x" }, { body: "Do it. " }, { estimate: 1 }, { blockedBy: [{ ref: "O/r#2" }] }, { complete: false }]) {
      expect(approvalOf({ ...i, ...change }, r), JSON.stringify(change)).toBe("changed");
    }
  });

  it("ignores dependency order and what isn't content", () => {
    const i = issue(1, { blockedBy: [{ ref: "O/r#2" }, { ref: "O/r#3" }] });
    const r = approve(i);
    expect(approvalOf({ ...i, blockedBy: [{ ref: "o/R#3", closed: byMe }, { ref: "O/r#2" }], priority: "P0", position: 9 }, r)).toBe("approved");
  });

  it("can't be confused by text moving between fields", () => {
    const c = contentOf(issue(1));
    expect(contentHash({ ...c, title: "a", body: "b" })).not.toBe(contentHash({ ...c, title: 'a","b', body: "" }));
  });
});

describe("done", () => {
  it("only counts when the user closed it as completed", () => {
    expect(isDone(byMe, ME)).toBe(true);
    expect(isDone({ ...byMe, by: "BjornarFL" }, ME)).toBe(true);
    for (const c of [undefined, { reason: "COMPLETED", by: BOT }, { reason: "COMPLETED" },
      { reason: "NOT_PLANNED", by: ME }, { reason: "DUPLICATE", by: ME }, { reason: "", by: ME }]) {
      expect(isDone(c, ME), JSON.stringify(c)).toBe(false);
    }
    expect(isDone({ reason: "COMPLETED", by: "" }, "")).toBe(false);
  });
});

describe("status", () => {
  it("is ready only when approved, estimated and unblocked", () => {
    expect(state(issue(1))).toBe("ready");
    expect(statusOf(issue(1), undefined, ME).state).toBe("unapproved");
    expect(state(issue(1, { estimate: 0 }))).toBe("unapproved");
    expect(state(issue(1, { complete: false }))).toBe("unapproved");
    const edited = issue(1);
    expect(statusOf({ ...edited, body: "Something else" }, approve(edited), ME)).toMatchObject({ state: "unapproved", why: "Changed since you approved it." });
  });

  it("waits for dependencies to be done, not just closed", () => {
    const dep = (closed?: { reason: string; by?: string }) => issue(1, { blockedBy: [{ ref: "O/x#2", closed: byMe }, { ref: "O/r#2", closed }] });
    expect(state(dep(byMe))).toBe("ready");
    expect(statusOf(dep(), approve(dep()), ME)).toEqual({ state: "waiting", why: "Waiting for O/r#2." });
    const agent = dep({ reason: "COMPLETED", by: BOT });
    expect(statusOf(agent, approve(agent), ME).why).toContain(`closed by ${BOT}, not by you`);
    const dropped = dep({ reason: "NOT_PLANNED", by: ME });
    expect(statusOf(dropped, approve(dropped), ME).why).toContain("closed as not planned");
  });

  it("never starts an issue again by itself", () => {
    const want: Record<RunOutcome, string> = { starting: "failed", running: "running", blocked: "blocked", review: "review", failed: "failed" };
    for (const [outcome, expected] of Object.entries(want)) {
      expect(state(issue(1), approve(issue(1), outcome as RunOutcome)), outcome).toBe(expected);
    }
    // Not even if it was edited and approved again.
    const edited = issue(1, { body: "New text" });
    expect(state(edited, approve(edited, "review"))).toBe("review");
  });

  it("doesn't run closed issues, whoever closed them", () => {
    expect(state(issue(1, { closed: byMe }))).toBe("done");
    expect(state(issue(1, { closed: { reason: "COMPLETED", by: BOT } }))).toBe("closed");
    expect(state(issue(1, { closed: { reason: "NOT_PLANNED", by: ME } }))).toBe("closed");
  });
});

const reading = (five: number, seven: number, over: Partial<Reading> = {}): Reading => ({
  at: iso(NOW - 60_000), status: "allowed",
  windows: {
    five_hour: { used: five, resetsAt: iso(NOW + 3_600_000), status: "allowed" },
    seven_day: { used: seven, resetsAt: iso(NOW + 86_400_000), status: "allowed" },
  }, ...over,
});
const check = (r: Reading | undefined, estimate = 10_000, factor = 1) => quotaCheck(r, estimate, DEFAULT_QUOTA, factor, NOW);

describe("usage", () => {
  it("never starts anything without a usable reading", () => {
    const r = reading(0, 0);
    const w = r.windows;
    expect(readingProblem(r, NOW)).toBeUndefined();
    expect(readingProblem(undefined, NOW)).toBe("missing");
    expect(readingProblem({ ...r, at: "soon" }, NOW)).toBe("missing");
    expect(readingProblem({ ...r, at: iso(NOW + 120_000) }, NOW)).toBe("missing");
    expect(readingProblem({ ...r, windows: { five_hour: w.five_hour } } as Reading, NOW)).toBe("missing");
    expect(readingProblem(reading(Number.NaN, 0), NOW)).toBe("missing");
    expect(readingProblem({ ...r, at: iso(NOW - 600_001) }, NOW)).toBe("outdated");
    expect(readingProblem({ ...r, windows: { ...w, five_hour: { ...w.five_hour, resetsAt: iso(NOW) } } }, NOW)).toBe("outdated");
    expect(readingProblem({ ...r, status: "rejected" }, NOW)).toBe("limited");
    expect(readingProblem({ ...r, windows: { ...w, seven_day: { ...w.seven_day, status: "something new" } } }, NOW)).toBe("limited");
    for (const bad of [undefined, { ...r, at: iso(NOW - 600_001) }, { ...r, status: "rejected" }]) expect(check(bad).ok).toBe(false);
  });

  it("keeps the reserve free in both windows", () => {
    // 10,000 tokens: 5% of the 5-hour window and 1% of the weekly one.
    expect(check(reading(0.65, 0.79))).toEqual({ ok: true });
    expect(check(reading(0.66, 0))).toMatchObject({ ok: false, retryAt: NOW + 3_600_000 });
    expect(check(reading(0, 0.8))).toMatchObject({ ok: false, retryAt: NOW + 86_400_000 });
    expect(check(reading(0.9, 0.9)).retryAt).toBe(NOW + 86_400_000);
    expect(check(reading(1.2, 0)).why).toContain("0% is free");
  });

  it("says when an issue can never fit, instead of waiting for a reset", () => {
    const r = check(reading(0, 0), 150_000);
    expect(r.why).toContain("75% of the 5-hour window, more than the 70%");
    expect(r.retryAt).toBeUndefined();
  });

  it("refuses bad estimates and settings", () => {
    for (const bad of [0, -1, Number.NaN, Infinity]) expect(check(reading(0, 0), bad).ok).toBe(false);
    for (const factor of [0, 0.5, Number.NaN]) expect(check(reading(0, 0), 10_000, factor).ok).toBe(false);
    const tokensPerPct = { five_hour: 0, seven_day: 10_000 };
    expect(quotaCheck(reading(0, 0), 1, { ...DEFAULT_QUOTA, tokensPerPct }, 1, NOW).ok).toBe(false);
    const reservePct = { five_hour: -50, seven_day: 20 };
    expect(quotaCheck(reading(0, 0), 1, { ...DEFAULT_QUOTA, reservePct }, 1, NOW).ok).toBe(false);
  });

  it("counts low estimates for more, and high ones for no less", () => {
    const runs = (...ratios: number[]) => ratios.map((x) => ({ estimate: 1000, actual: x * 1000 }));
    expect(overrunFactor(runs(5, 5))).toBe(1); // too few to say
    expect(overrunFactor(runs(1, 2, 4))).toBe(2);
    expect(overrunFactor(runs(1, 2, 3, 4))).toBe(2.5);
    expect(overrunFactor(runs(0.1, 0.2, 0.3))).toBe(1);
    expect(overrunFactor([...runs(9, 9, 9), ...runs(...Array<number>(10).fill(1))])).toBe(1); // last ten only
    expect(check(reading(0.62, 0), 10_000, 2).ok).toBe(false);
  });
});

describe("choosing", () => {
  const plan = (id: string, issues: QueueIssue[], over: Partial<PlanQueue> = {}): PlanQueue => ({
    id, running: true, available: true, issues, records: Object.fromEntries(issues.map((i) => [i.ref, approve(i)])), ...over,
  });
  const pick = (...plans: PlanQueue[]) => { const p = pickNext(plans, ME); return p && `${p.plan}:${p.issue.ref}`; };

  it("goes by priority, then place in the Project", () => {
    const list = [issue(1, { position: 3 }), issue(2, { position: 1 }), issue(3, { priority: "P0", position: 9 }), issue(4, { priority: "P2", position: 0 })];
    expect(queueOrder(list).map((i) => i.ref)).toEqual(["O/r#3", "O/r#2", "O/r#1", "O/r#4"]);
    expect(pick(plan("a", list))).toBe("a:O/r#3");
    expect(pick(plan("a", [issue(1)]), plan("b", [issue(2, { priority: "P0" })]))).toBe("b:O/r#2");
    expect(pick(plan("a", [issue(5)]), plan("b", [issue(2)]))).toBe("a:O/r#5");
  });

  it("skips issues that aren't ready, and plans that are off or have no free workbench", () => {
    const first = issue(1, { blockedBy: [{ ref: "O/r#9" }] });
    expect(pick(plan("a", [first, issue(2)]))).toBe("a:O/r#2");
    expect(pick(plan("a", [issue(1)], { running: false }), plan("b", [issue(2)], { available: false }))).toBeUndefined();
    expect(pick(plan("a", [issue(1)], { records: {} }))).toBeUndefined();
  });

  it("allows one scheduled run at a time, counting paused plans too", () => {
    for (const outcome of ["starting", "running"] as const) {
      const busy = plan("a", [issue(1)], { running: false, records: { "O/r#1": approve(issue(1), outcome) } });
      expect(pick(busy, plan("b", [issue(2)])), outcome).toBeUndefined();
    }
    const blocked = plan("a", [issue(1)], { records: { "O/r#1": approve(issue(1), "blocked") } });
    expect(pick(blocked, plan("b", [issue(2)]))).toBe("b:O/r#2");
  });

  it("keeps issues with the same number in different repos apart", () => {
    const a = issue(1), b = issue(1, { ref: "O/other#1", position: 2 });
    expect(pick(plan("a", [a, b], { records: { "O/other#1": approve(b) } }))).toBe("a:O/other#1");
  });

  it("skips only issues that could never start", () => {
    const list = [issue(1, { estimate: 150_000 }), issue(2)];
    const tooBig = (i: QueueIssue) => !!neverFits(i.estimate, DEFAULT_QUOTA, 1);
    expect(pickNext([plan("a", list)], ME, tooBig)!.issue.ref).toBe("O/r#2");
    expect(neverFits(140_000, DEFAULT_QUOTA, 1)).toBeUndefined();
    expect(neverFits(140_000, DEFAULT_QUOTA, 1.1)).toContain("5-hour");
    expect(neverFits(10_000, { ...DEFAULT_QUOTA, reservePct: { five_hour: 0, seven_day: 100 } }, 1)).toContain("weekly");
  });

  it("starts nothing if it doesn't know who the user is", () => {
    expect(pickNext([plan("a", [issue(1)])], "")).toBeUndefined();
  });
});
