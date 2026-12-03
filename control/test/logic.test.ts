import { beforeEach, describe, expect, it } from "vitest";
import { narrowings, validHost, withinPattern, tokens, relTime } from "../src/web/format";
import { href, parse } from "../src/web/router";
import { applyDecision, getState, inboxCount, initialState, quotaCheck, resetState, workbenchActions } from "../src/web/store";

describe("host rules", () => {
  it("validates hosts", () => {
    expect(validHost("example.com")).toBe(true);
    expect(validHost("*.example.com")).toBe(true);
    expect(validHost("Example.com")).toBe(false);
    expect(validHost("example")).toBe(false);
    expect(validHost("http://x.com")).toBe(false);
  });

  it("only narrows, never widens", () => {
    expect(withinPattern("boopernet-auth.cloudflareaccess.com", "*.cloudflareaccess.com")).toBe(true);
    expect(withinPattern("cloudflareaccess.com", "*.cloudflareaccess.com")).toBe(false);
    expect(withinPattern("*.cloudflareaccess.com", "*.cloudflareaccess.com")).toBe(true);
    expect(withinPattern("*.a.cloudflareaccess.com", "*.cloudflareaccess.com")).toBe(true);
    expect(withinPattern("evilcloudflareaccess.com", "*.cloudflareaccess.com")).toBe(false);
    expect(withinPattern("*.com", "*.cloudflareaccess.com")).toBe(false);
    expect(withinPattern("other.com", "example.com")).toBe(false);
    expect(narrowings("*.a.com")).toEqual(["*.a.com", "www.a.com"]);
  });
});

describe("decisions", () => {
  beforeEach(() => resetState());

  it("approving egress adds the host to the workbench allowlist with an expiry", () => {
    const s = applyDecision(initialState(), "rq-3", { approve: true, narrowed: "boopernet-auth.cloudflareaccess.com", expiry: "1h" });
    const req = s.requests.find((r) => r.id === "rq-3")!;
    expect(req.state).toBe("approved");
    const cp = s.workbenches.find((w) => w.name === "cp")!;
    const entry = cp.allow.find((a) => a.host === "boopernet-auth.cloudflareaccess.com")!;
    expect(entry.addedBy).toBe("request");
    expect(entry.expires).toBeDefined();
    expect(cp.allow.some((a) => a.host === "*.cloudflareaccess.com")).toBe(false);
    expect(s.audit[0]).toMatchObject({ actor: "you", action: "approved with changes egress" });
  });

  it("denying changes nothing but the request and the audit log", () => {
    const before = initialState();
    const s = applyDecision(before, "rq-5", { approve: false, note: "infra is out of scope" });
    expect(s.requests.find((r) => r.id === "rq-5")!.state).toBe("denied");
    expect(s.workbenches).toEqual(before.workbenches);
    expect(s.audit[0]!.detail).toBe("infra is out of scope");
  });

  it("an answer changes no access", () => {
    const before = initialState();
    const s = applyDecision(before, "rq-7", { approve: true, option: 1 });
    expect(s.requests.find((r) => r.id === "rq-7")).toMatchObject({ state: "answered", decision: { answer: "Latest sample" } });
    expect(s.workbenches).toEqual(before.workbenches);
    expect(s.rules).toEqual(before.rules);
  });

  it("ignores decisions on requests that are already decided", () => {
    const s0 = initialState();
    expect(applyDecision(s0, "rq-1", { approve: false })).toBe(s0);
  });

  it("counts what is waiting on the user", () => {
    // 1 plan proposal, 5 pending requests, 1 blocked run, 3 PRs, 1 deployment, 1 changed issue, 1 finished without a PR, 3 unplanned
    expect(inboxCount(getState())).toBe(16);
  });
});

describe("quota", () => {
  it("waits once a window is into the reserve, or enough runs are going", () => {
    const u = initialState().usage;
    expect(quotaCheck(u).ok).toBe(true);
    const tight = { ...u, windows: u.windows.map((w) => ({ ...w, usedPct: 70 })) };
    const r = quotaCheck(tight);
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("5-hour window is 70% used");
    expect(quotaCheck({ ...u, running: 2 }).reason).toContain("2 of 2 runs");
  });
});

describe("router", () => {
  it("round-trips routes", () => {
    for (const r of [
      { name: "inbox" }, { name: "workbenches" }, { name: "new-workbench" },
      { name: "workbench", wb: "cp", tab: "settings" }, { name: "workbench", wb: "cp", tab: "overview" },
      { name: "access", tab: "network" }, { name: "access", tab: "credentials" }, { name: "credential", id: "sentry" },
      { name: "run", id: "r-104" }, { name: "plan", id: "pl-1" }, { name: "issue", plan: "pl-1", ref: "BooperNet/hello.js#14" }, { name: "activity", tab: "egress" },
      { name: "console", wb: "pair" },
    ] as const) {
      expect(parse(href(r))).toEqual(r);
    }
    expect(parse("#/plans/pl-1/issues/14")).toEqual({ name: "plan", id: "pl-1" });
    expect(parse("#/nonsense")).toEqual({ name: "inbox" });
    expect(parse("#/workbenches/cp/network")).toEqual({ name: "workbench", wb: "cp", tab: "settings" });
  });
});

describe("format", () => {
  it("formats tokens and times", () => {
    expect(tokens(52_300)).toBe("52k");
    expect(tokens(1_200_000)).toBe("1.2M");
    const now = Date.parse("2026-01-01T12:00:00Z");
    expect(relTime("2026-01-01T11:30:00Z", now)).toBe("30 min ago");
    expect(relTime("2026-01-01T14:00:00Z", now)).toBe("in 2 h");
  });
});

describe("workbench actions feed", () => {
  it("lists every pending request of the workbench, blocked or not", () => {
    const a = workbenchActions(getState(), "remote");
    expect(a.pending.map((r) => r.id).sort()).toEqual(["rq-5", "rq-7"]);
    expect(a.blocked).toEqual([]);
    expect(workbenchActions(getState(), "cp").blocked.map((r) => r.id)).toEqual(["r-103"]);
    expect(a.count).toBe(a.pending.length + a.blocked.length + a.pulls.length + a.finished.length);
    expect(workbenchActions(getState(), "cp").pending).toHaveLength(3);
  });

  it("keeps other workbenches out and shows history newest first", () => {
    const s = getState();
    expect(workbenchActions(s, "scratch").pending).toEqual([]);
    expect(workbenchActions(s, "scratch").decided.map((r) => r.id)).toEqual(["rq-2"]);
    expect(workbenchActions(s, "remote").decided.map((r) => r.id)).toEqual(["rq-1"]);
    expect(workbenchActions(s, "nope").count).toBe(0);
  });

  it("moves a request from pending to history when decided", () => {
    const s1 = applyDecision(initialState(), "rq-3", { approve: false });
    const a = workbenchActions(s1, "cp");
    expect(a.pending.map((r) => r.id)).not.toContain("rq-3");
    expect(a.decided[0]?.id).toBe("rq-3");
  });

  it("counts PRs of the workbench's runs", () => {
    expect(workbenchActions(getState(), "cp").pulls.every((p) => p.workbench === "cp")).toBe(true);
  });

  it("routes the actions tab", () => {
    expect(parse("#/workbenches/cp/actions")).toEqual({ name: "workbench", wb: "cp", tab: "actions" });
    expect(parse(href({ name: "workbench", wb: "cp", tab: "actions" }))).toEqual({ name: "workbench", wb: "cp", tab: "actions" });
  });
});

describe("pull requests to review", () => {
  it("leaves out PRs that were reviewed on this commit, or whose run is still going", async () => {
    const { pullsToReview } = await import("../src/web/store");
    resetState();
    const s = getState();
    const pr = s.pulls.find((p) => p.runId && p.reviewState === "review-needed")!;
    expect(pullsToReview(s)).toContain(pr);
    const running = { ...s, runs: s.runs.map((r) => (r.id === pr.runId && r.workbench === pr.workbench ? { ...r, status: "running" as const } : r)) };
    expect(pullsToReview(running)).not.toContain(pr);
    const reviewed = { ...s, pulls: s.pulls.map((p) => (p === pr ? { ...p, reviewState: "changes-requested" as const } : p)) };
    expect(pullsToReview(reviewed).map((p) => p.number)).not.toContain(pr.number);
  });
});
