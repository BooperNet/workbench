import { beforeEach, describe, expect, it } from "vitest";
import { narrowings, validHost, withinPattern, tokens, relTime } from "../src/web/format";
import { href, parse } from "../src/web/router";
import { applyDecision, getState, inboxCount, initialState, quotaCheck, resetState } from "../src/web/store";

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
