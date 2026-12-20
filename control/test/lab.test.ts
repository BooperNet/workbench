import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Lab, parseCeiling, runStarted } from "../src/server/lab.ts";

const NOW = Date.parse("2026-12-11T12:00:00Z");
const RUN = "lab-run-20261211-114500";

function setup(status?: object, github?: object) {
  const home = mkdtempSync(join(tmpdir(), "lab-"));
  mkdirSync(join(home, "control"));
  mkdirSync(join(home, "lab", "runs"), { recursive: true });
  if (status) writeFileSync(join(home, "lab", "status.json"), JSON.stringify(status));
  if (github) writeFileSync(join(home, "lab", "github.json"), JSON.stringify(github));
  const audit: string[] = [];
  const lab = new Lab({ wbHome: home, dataDir: join(home, "control"), audit: (a) => audit.push(a), now: () => NOW });
  return { home, lab, audit };
}

const status = (extra: object = {}) => ({
  version: 1, vm: "Running", synced: "2026-12-11T11:59:30Z", stopped: false, gateway: "running", locked: false,
  at_ceiling_recently: false, ceiling: "five_hour=0.5,seven_day=0.75", max_runs: 2,
  usage: { ts: "2026-12-11T11:58:00Z", readable: true, windows: { five_hour: 0.3, seven_day: 0.2 } },
  runs: [{ name: RUN, state: "running" }, { name: "lab-run-20261211-100000", state: "finished",
    summary: { result: "did things", ok: true, duration_ms: 60000, turns: 9 } }],
  walls: [{ ts: "2026-12-11T11:00:00Z", host: "example.org", why: "host" }],
  services: [], ...extra,
});

describe("lab view", () => {
  it("tells you to set up the sync when there's nothing yet", () => {
    const v = setup().lab.view();
    expect(v.state).toBe("unknown");
    expect(v.errors[0]).toMatch(/bin\/lab sync --install/);
  });

  it("reads the state, usage and runs", () => {
    const v = setup(status()).lab.view();
    expect(v.state).toBe("running");
    expect(v.stale).toBe(false);
    expect(v.ceiling).toEqual({ five_hour: 0.5, seven_day: 0.75 });
    expect(v.usage).toMatchObject({ five_hour: 0.3, seven_day: 0.2, readable: true });
    expect(v.runs.map((r) => r.name)).toEqual([RUN, "lab-run-20261211-100000"]);
    expect(v.runs[0]!.started).toBe("2026-12-11T11:45:00Z");
    expect(v.runs[1]!.summary).toMatchObject({ result: "did things", ok: true, durationMs: 60000, turns: 9 });
    expect(v.walls[0]!.host).toBe("example.org");
  });

  it("states in order: VM, lock, stopped, ceiling", () => {
    expect(setup(status({ vm: "Stopped" })).lab.view().state).toBe("vm-down");
    expect(setup(status({ locked: true, stopped: true })).lab.view().state).toBe("locked");
    expect(setup(status({ stopped: true })).lab.view().state).toBe("stopped");
    expect(setup(status({ at_ceiling_recently: true })).lab.view().state).toBe("ceiling");
    expect(setup(status({ at_ceiling_recently: true, waiting: "pace" })).lab.view().state).toBe("ceiling");
    expect(setup(status({ waiting: "off-hours" })).lab.view().state).toBe("off-hours");
    expect(setup(status({ waiting: "pace" })).lab.view().state).toBe("pace");
    expect(setup(status({ waiting: "idle" })).lab.view().state).toBe("idle");
  });

  it("reads what the lab asks of the user, from its org only", () => {
    const gh = { org: "BooperLab", items: [], repos: [], asks: [
      { kind: "user-test", repo: "bike", number: 4, title: "Try it", updated: "2026-12-11T12:00:00Z", url: "https://github.com/BooperLab/bike/issues/4" },
      { kind: "user-blocker", repo: "bike", number: 5, title: "Elsewhere", url: "https://github.com/Other/bike/issues/5" },
      { kind: "something", repo: "bike", number: 6, title: "Odd", url: "https://github.com/BooperLab/bike/issues/6" },
    ] };
    const v = setup(status(), gh).lab.view();
    expect(v.asks).toEqual([{ kind: "user-test", repo: "bike", number: 4, title: "Try it", updated: "2026-12-11T12:00:00Z",
      url: "https://github.com/BooperLab/bike/issues/4" }]);
    expect(setup(status()).lab.view().asks).toEqual([]);
  });

  it("reads the pace and the night limit", () => {
    const v = setup(status({ night: true, ceiling: "five_hour=1,seven_day=0.95",
      pace: { active: true, share: 0.75, used: 0.1, allowed: 0.3, week_resets: 1797458400 } })).lab.view();
    expect(v.night).toBe(true);
    expect(v.ceiling).toEqual({ five_hour: 1, seven_day: 0.95 });
    expect(v.pace).toEqual({ active: true, share: 0.75, used: 0.1, allowed: 0.3, weekResets: "2026-12-16T22:00:00.000Z" });
    expect(setup(status({ pace: null })).lab.view().pace).toBeUndefined();
    expect(setup(status({ pace: { used: "x" } })).lab.view().pace).toBeUndefined();
  });

  it("reads the limits you can change", () => {
    const v = setup(status({ limits: { weekly_share: 0.75, five_hour: 0.5, seven_day: 0.95, night_five_hour: 1, night_hours: "23:00-07:00" } })).lab.view();
    expect(v.limits).toEqual({ weeklyShare: 0.75, fiveHour: 0.5, sevenDay: 0.95, nightFiveHour: 1, nightHours: "23:00-07:00" });
    const plain = setup(status({ limits: { weekly_share: null, five_hour: 0.5, seven_day: 0.95, night_five_hour: null, night_hours: null } })).lab.view();
    expect(plain.limits).toEqual({ weeklyShare: undefined, fiveHour: 0.5, sevenDay: 0.95, nightFiveHour: undefined, nightHours: undefined });
    expect(setup(status({ limits: { five_hour: "x" } })).lab.view().limits).toBeUndefined();
  });

  it("warns when the sync stopped", () => {
    const v = setup(status({ synced: "2026-12-11T11:50:00Z" })).lab.view();
    expect(v.stale).toBe(true);
    expect(v.errors.join()).toMatch(/out of date/);
  });

  it("drops what the agents could use to mislead: bad run names and outside links", () => {
    const v = setup(status({
      runs: [{ name: "../../etc/passwd", state: "running" }, { name: "lab-run-x", state: "running" }],
      services: [
        { name: "good", url: "https://lab-bike.boopernet.dev" },
        { name: "evil", url: "https://evil.example/" },
        { name: "js", url: "javascript:alert(1)" },
        { name: "nested", url: "https://lab-bike.boopernet.dev.evil.example" },
        { name: "path", url: "https://lab-bike.boopernet.dev/x" },
        { name: "creds", url: "https://user@lab-bike.boopernet.dev" },
        { name: "upper", url: "https://LAB-bike.boopernet.dev" },
      ],
    }), {
      org: "BooperLab",
      items: [
        { kind: "pr", repo: "a", number: 1, title: "ok", state: "open", updated: "2026-12-11T11:00:00Z", url: "https://github.com/BooperLab/a/pull/1" },
        { kind: "pr", repo: "a", number: 2, title: "elsewhere", state: "open", updated: "2026-12-11T11:00:00Z", url: "https://github.com/BooperNet/workbench/pull/2" },
        { kind: "issue", repo: "a", number: 3, title: "x", state: "open", updated: "2026-12-11T11:00:00Z", url: "javascript:alert(1)" },
      ],
      repos: [{ name: "a", url: "https://github.com/BooperLab/a" }, { name: "b", url: "https://evil.example/b" }],
    }).lab.view();
    expect(v.runs).toEqual([]);
    expect(v.services.map((s) => [s.name, s.url])).toEqual([
      ["good", "https://lab-bike.boopernet.dev"], ["evil", undefined], ["js", undefined], ["nested", undefined],
      ["path", undefined], ["creds", undefined], ["upper", undefined]]);
    expect(v.activity.map((a) => a.number)).toEqual([1]);
    expect(v.repos.map((r) => r.name)).toEqual(["a"]);
  });

  it("reads each run's model and tier, the tiers and the hand-off, linking only into the org", () => {
    const v = setup(status({
      runs: [{ name: "lab-run-20261220-172114", state: "finished", tier: "light", model: "haiku",
        issue: "https://github.com/BooperLab/tabletop/issues/20" },
      { name: "lab-run-20261220-182114", state: "finished", tier: "Bad Tier", issue: "https://evil.example/x",
        summary: { model: "claude-sonnet-5-5" } }],
      model: "sonnet", tiers: { light: "haiku", heavy: "opus", "Bad Tier": "x", standard: 3 },
      next: { tier: "heavy", issue: "https://github.com/BooperLab/tabletop/issues/13", from: "lab-run-20261220-172114" },
    }), { org: "BooperLab" }).lab.view();
    expect(v.runs.find((r) => r.name.endsWith("172114"))).toMatchObject(
      { tier: "light", model: "haiku", issue: "https://github.com/BooperLab/tabletop/issues/20" });
    expect(v.runs.find((r) => r.name.endsWith("182114"))).toMatchObject(
      { tier: undefined, model: "claude-sonnet-5-5", issue: undefined });
    expect(v.models).toEqual({ default: "sonnet", tiers: { light: "haiku", heavy: "opus" } });
    expect(v.next).toEqual({ tier: "heavy", issue: "https://github.com/BooperLab/tabletop/issues/13", from: "lab-run-20261220-172114" });
    const off = setup(status({ next: { tier: "heavy", issue: "https://evil.example/x" } }), { org: "BooperLab" }).lab.view();
    expect(off).toMatchObject({ next: undefined, models: undefined });
  });

  it("reads the library and the leak scanner's findings, linking only into the org", () => {
    const v = setup(status({
      library: [{ name: "phb.pdf", title: "PHB", license: "own copy", open: false, bytes: 1000 }, { title: "no name" }],
      leaks: { enabled: true, last: "2026-12-11T11:00:00Z", errors: ["tabletop: fetch failed"], hits: [
        { where: "commit", repo: "tabletop", ref: "abc", path: "x.json", matches: 4, url: "https://github.com/BooperLab/tabletop/commit/abc" },
        { where: "issue or PR", repo: "tabletop", ref: "7", matches: 5, url: "https://evil.example/x" }] },
      scan_error: "gh failed",
    }), { org: "BooperLab" }).lab.view();
    expect(v.library).toEqual([{ name: "phb.pdf", title: "PHB", license: "own copy", open: false, bytes: 1000 }]);
    expect(v.leaks?.enabled).toBe(true);
    expect(v.leaks?.hits.map((h) => [h.ref, h.path])).toEqual([["abc", "x.json"]]);
    expect(v.errors).toEqual(expect.arrayContaining(["Leak scanner: gh failed", "Leak scanner: tabletop: fetch failed"]));
    expect(setup(status()).lab.view()).toMatchObject({ library: [], leaks: undefined });
  });

  it("trims long agent text", () => {
    const v = setup(status({ runs: [{ name: RUN, state: "finished", summary: { result: "x".repeat(5000) } }] })).lab.view();
    expect(v.runs[0]!.summary!.result!.length).toBe(4000);
  });

  it("marks runs stopped by the usage ceiling, and when it resets", () => {
    const v = setup(status({ ceiling_until: "2026-12-11T18:15:00+00:00",
      runs: [{ name: RUN, state: "finished", summary: { result: "refused", ok: false, quota: true } }] })).lab.view();
    expect(v.runs[0]!.summary!.quota).toBe(true);
    expect(v.ceilingUntil).toBe("2026-12-11T18:15:00+00:00");
  });
});

describe("lab runs", () => {
  it("parses a copied log", () => {
    const { home, lab } = setup(status());
    writeFileSync(join(home, "lab", "runs", `${RUN}.jsonl`), [
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Looking at issues" }] } }),
      JSON.stringify({ type: "result", subtype: "success", result: "DONE: ok" }),
    ].join("\n"));
    const r = lab.runEvents(RUN);
    expect(r.state).toBe("running");
    expect(r.events.map((e) => e.type)).toEqual(["text", "result"]);
  });

  it("refuses names that aren't runs", () => {
    const { lab } = setup(status());
    expect(() => lab.runEvents("../status")).toThrow(/no such run/);
    expect(() => lab.runEvents("lab-run-20261211-000000")).toThrow(/no such run/);
  });
});

describe("lab start and stop", () => {
  it("leaves a request for the Mac and records it", () => {
    const { home, lab, audit } = setup(status());
    const { id } = lab.request("stop");
    const files = readdirSync(join(home, "lab", "requests"));
    expect(files).toEqual([`${id}.json`]);
    expect(JSON.parse(readFileSync(join(home, "lab", "requests", files[0]!), "utf8"))).toEqual({ action: "stop" });
    expect(audit).toEqual(["asked to stop the lab"]);
    expect(lab.requests()[0]).toMatchObject({ id, action: "stop", pending: true });
    expect(() => lab.request("stop")).toThrow(/already asked/);
  });

  it("asks for new limits, in the sync's names, and records it", () => {
    const { home, lab, audit } = setup(status());
    const { id } = lab.setLimits({ fiveHour: 0.4, nightFiveHour: 0.857, weeklyShare: undefined });
    expect(JSON.parse(readFileSync(join(home, "lab", "requests", `${id}.json`), "utf8")))
      .toEqual({ action: "limits", limits: { five_hour: 0.4, night_five_hour: 0.86 } });
    expect(audit).toEqual(["asked to change the lab's usage limits"]);
    expect(lab.requests()[0]).toMatchObject({ id, action: "limits", pending: true });
    expect(() => lab.setLimits({ sevenDay: 0.9 })).toThrow(/already asked/);
    // Power requests aren't held up by it.
    expect(() => lab.request("stop")).not.toThrow();
  });

  it("refuses limits out of range", () => {
    const { lab } = setup(status());
    for (const bad of [{}, { fiveHour: 0 }, { fiveHour: 1.2 }, { fiveHour: Number.NaN }, { other: 0.5 } as object]) {
      expect(() => lab.setLimits(bad)).toThrow();
    }
    expect(lab.requests()).toEqual([]);
  });

  it("shows the Mac's answer", () => {
    const { home, lab } = setup(status());
    const { id } = lab.request("start");
    mkdirSync(join(home, "lab", "results"));
    writeFileSync(join(home, "lab", "results", `${id}.json`), JSON.stringify({ id, ok: false, message: "VM down", at: "2026-12-11T12:00:30Z" }));
    // The Mac removes the request once it's handled.
    for (const f of readdirSync(join(home, "lab", "requests"))) writeFileSync(join(home, "lab", "requests", f), "");
    const r = lab.requests()[0]!;
    expect(r.result).toEqual({ ok: false, message: "VM down", at: "2026-12-11T12:00:30Z" });
    expect(r.pending).toBe(false);
  });
});

describe("helpers", () => {
  it("ceiling and run times", () => {
    expect(parseCeiling("five_hour=0.5, seven_day=0.75")).toEqual({ five_hour: 0.5, seven_day: 0.75 });
    expect(parseCeiling("nonsense")).toBeUndefined();
    expect(runStarted("lab-probe-20261211-010203")).toBe("2026-12-11T01:02:03Z");
    expect(runStarted("nope")).toBeUndefined();
  });
});
