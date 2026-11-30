import { describe, expect, it } from "vitest";
import type { IssueView, PlanView, UsageView } from "../src/server/plan-ops.ts";
import { DEFAULT_QUOTA, quotaCheck as serverCheck, type Reading } from "../src/server/schedule.ts";
import { sameSpec } from "../src/web/grants";
import { toPlan, toUsage } from "../src/web/live";
import { specOf } from "../src/web/screens/PlanEdit";
import { approvalOf, quotaCheck, schedulable } from "../src/web/store";

const NOW = Date.parse("2026-11-29T12:00:00Z");
const issue = (ref: string, over: Partial<IssueView> = {}): IssueView => ({
  ref, repo: ref.split("#")[0]!, number: Number(ref.split("#")[1]), title: "T", body: "B", blockedBy: [], estimate: 10_000, priority: "P1",
  state: "ready", approval: "approved", approved: { content: { title: "T", body: "B", blockedBy: [], estimate: 10_000 }, at: "" },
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
    const attempt = { at: "", outcome: "failed" as const, workbench: "wb", estimate: 1, startedBy: "scheduler" as const, error: "no gateway", runId: "r", actual: 5 };
    const p = toPlan(plan([issue("O/r#1"), issue("O/other#1", { state: "failed", why: "Its run failed.", attempt })]));
    expect(p.issues.map((i) => i.ref)).toEqual(["O/r#1", "O/other#1"]);
    expect(p.issues[1]).toMatchObject({ why: "Its run failed. (no gateway)", runId: "r", actual: 5 });
  });
});

describe("live usage", () => {
  const usage = (over: Partial<UsageView> = {}): UsageView => ({ settings: DEFAULT_QUOTA, factor: 1, ...over });
  const plans = [toPlan(plan([issue("O/r#1")]))];

  it("never shows a missing or old reading as fine", () => {
    for (const r of [undefined, reading(0, NOW - 11 * 60_000)]) {
      const u = toUsage(usage({ reading: r }), plans, NOW);
      expect(u.source).toBe("unknown");
      expect(quotaCheck(u).ok).toBe(false);
    }
    expect(toUsage(usage(), plans, NOW).windows).toEqual([]);
    expect(quotaCheck(toUsage(usage({ reading: reading(0.1), holding: "O/r#1: wait." }), plans, NOW))).toEqual({ ok: false, reason: "O/r#1: wait" });
  });

  it("agrees with the scheduler about what fits", () => {
    for (const used of [0.1, 0.64, 0.65, 0.66, 0.9]) {
      const u = toUsage(usage({ reading: reading(used) }), plans, NOW);
      expect(quotaCheck(u).ok, String(used)).toBe(serverCheck(reading(used), 10_000, DEFAULT_QUOTA, 1, NOW).ok);
    }
    expect(toUsage(usage({ reading: reading(0.1), factor: 2 }), plans, NOW).windows[0]!.nextEstimatePct).toBe(10);
    const paused = [toPlan(plan([issue("O/r#1")], { scheduler: "paused" }))];
    expect(toUsage(usage({ reading: reading(0.1) }), paused, NOW).windows[0]!.nextEstimatePct).toBe(0);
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
