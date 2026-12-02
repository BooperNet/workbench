import { describe, expect, it } from "vitest";
import type { IssueView, PlanView, StandaloneView, UsageView } from "../src/server/plan-ops.ts";
import { DEFAULT_QUOTA, quotaCheck as serverCheck, type Reading } from "../src/server/schedule.ts";
import { sameSpec } from "../src/web/grants";
import { toPlan, toStandalone, toUsage } from "../src/web/live";
import { specOf } from "../src/web/screens/PlanEdit";
import { approvalOf, quotaCheck, schedulable } from "../src/web/store";

const NOW = Date.parse("2026-11-29T12:00:00Z");
const issue = (ref: string, over: Partial<IssueView> = {}): IssueView => ({
  ref, repo: ref.split("#")[0]!, number: Number(ref.split("#")[1]), title: "T", body: "B", blockedBy: [], priority: "P1",
  state: "ready", approval: "approved", approved: { content: { title: "T", body: "B", blockedBy: [] }, at: "" },
  hash: "h", origin: { by: "you", at: "" }, ...over,
});
const plan = (issues: IssueView[], over: Partial<PlanView> = {}): PlanView => ({
  id: "pl-1", title: "P", body: "", parent: { repo: "O/r", number: 1 }, workbench: "wb", scheduler: "running", issues,
  setup: { grants: [], hosts: [], credentials: [] }, ...over,
});
const reading = (used: number, at = NOW - 60_000): Reading => {
  const w = { used, resetsAt: new Date(NOW + 3_600_000).toISOString(), status: "allowed" };
  return { at: new Date(at).toISOString(), status: "allowed", windows: { five_hour: w, seven_day: { ...w, used: 0.1 } } };
};

describe("live plans", () => {
  it("keeps the server's verdict instead of working it out again", () => {
    // The text is the same, but GitHub returned only part of the issue.
    const p = toPlan(plan([issue("O/r#1", { approval: "changed", state: "unapproved", why: "Only part." })]));
    expect(approvalOf(p.issues[0]!)).toBe("changed");
    expect(schedulable(p.issues[0]!)).toEqual({ ok: false, why: "Only part." });
    expect(p.issues[0]).toMatchObject({ hash: "h", approved: { by: "you" } });
  });

  it("keeps issues with the same number apart, and shows why a run failed", () => {
    const attempt = { at: "", outcome: "failed" as const, workbench: "wb", startedBy: "scheduler" as const, error: "no gateway", runId: "r", actual: 5 };
    const p = toPlan(plan([issue("O/r#1"), issue("O/other#1", { state: "failed", why: "Its run failed.", attempt })]));
    expect(p.issues.map((i) => i.ref)).toEqual(["O/r#1", "O/other#1"]);
    expect(p.issues[1]).toMatchObject({ why: "Its run failed. (no gateway)", runId: "r", actual: 5 });
  });

  it("says how a run in review ended, and doesn't guess for old attempts", () => {
    const attempt = (result?: "pr" | "done") => ({ at: "", outcome: "review" as const, workbench: "wb", startedBy: "user" as const, ...(result ? { result } : {}) });
    const p = toPlan(plan([
      issue("O/r#1", { state: "review", attempt: attempt("done") }), issue("O/r#2", { state: "review", attempt: attempt("pr") }),
      issue("O/r#3", { state: "review", attempt: attempt() }), issue("O/r#4", { state: "done", attempt: attempt("done") }),
    ]));
    expect(p.issues.map((i) => i.result)).toEqual(["done", "pr", undefined, undefined]);
    // Approvals saved with an estimate come through without it.
    const old = toPlan(plan([issue("O/r#1", { approved: { content: { title: "T", body: "B", blockedBy: [], estimate: 5 } as never, at: "" } })]));
    expect(old.issues[0]!.approved!.content).toEqual({ title: "T", body: "B", blockedBy: [] });
  });

  it("shows standalone issues, read or not yet", () => {
    const q: StandaloneView = { id: "si-01234567", workbench: "wb", scheduler: "running", repo: "O/r", number: 5, priority: "P0" };
    expect(toStandalone(q)).toEqual({ id: "si-01234567", repo: "O/r", number: 5, workbench: "wb", priority: "P0", scheduler: "running", note: undefined, error: undefined });
    expect(toStandalone({ ...q, issue: issue("O/r#5") }).issue).toMatchObject({ ref: "O/r#5", approved: { by: "you" } });
  });
});

describe("live usage", () => {
  const usage = (over: Partial<UsageView> = {}): UsageView => ({ settings: DEFAULT_QUOTA, running: 0, ...over });

  it("never shows a missing or old reading as fine", () => {
    for (const r of [undefined, reading(0, NOW - 11 * 60_000)]) {
      const u = toUsage(usage({ reading: r }), NOW);
      expect(u.source).toBe("unknown");
      expect(quotaCheck(u).ok).toBe(false);
    }
    expect(toUsage(usage(), NOW).windows).toEqual([]);
    expect(quotaCheck(toUsage(usage({ reading: reading(0.1), holding: "O/r#1: wait." }), NOW))).toEqual({ ok: false, reason: "O/r#1: wait" });
  });

  it("agrees with the scheduler about the reserve", () => {
    for (const used of [0.1, 0.69, 0.7, 0.71, 0.9]) {
      const u = toUsage(usage({ reading: reading(used) }), NOW);
      expect(quotaCheck(u).ok, String(used)).toBe(serverCheck(reading(used), DEFAULT_QUOTA, NOW).ok);
    }
  });

  it("says when as many runs as allowed are going", () => {
    const u = toUsage(usage({ reading: reading(0.1), running: 2 }), NOW);
    expect(u).toMatchObject({ running: 2, settings: { maxRuns: 2 } });
    expect(quotaCheck(u)).toEqual({ ok: false, reason: "2 of 2 runs are going. The next one starts when one ends" });
    expect(quotaCheck(toUsage(usage({ reading: reading(0.1), running: 1 }), NOW)).ok).toBe(true);
  });
});

describe("plan setups", () => {
  it("taken from a workbench leave out temporary access and keep variables", () => {
    expect(specOf({
      grants: [], logOnly: false, variables: [{ name: "REGION", value: "eu" }],
      allow: [{ host: "own.example.com", addedBy: "user" }, { host: "temp.example.com", addedBy: "request", expires: "2999-01-01T00:00:00Z" }],
      credentials: [{ name: "own", envVar: "OWN", addedBy: "plan" }, { name: "temp", envVar: "TEMP", addedBy: "request" }],
    })).toEqual({ grants: [], hosts: ["own.example.com"], credentials: [{ name: "own", envVar: "OWN" }],
      variables: [{ name: "REGION", value: "eu" }], logOnly: false });
  });

  it("notice a change to only the variables", () => {
    const s = { grants: [], hosts: [], credentials: [] };
    expect(sameSpec(s, { ...s, variables: [{ name: "A", value: "1" }] })).toBe(false);
    expect(sameSpec(s, { ...s, variables: [] })).toBe(true);
  });
});
