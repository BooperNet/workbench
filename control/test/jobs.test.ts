import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
  brief, gatherFacts, inert, loadJob, parseReview, ReleaseReview, verdict,
  type Facts, type FactsDeps, type JobDefinition, type ReviewDeps,
} from "../src/server/jobs.ts";
import type { AppPull, CheckOutput, ReleasePull, ReviewApi } from "../src/server/review-github.ts";

const sha = (c: string) => c.repeat(40);
const OLD = sha("1"), NEW = sha("2"), C1 = sha("a"), C2 = sha("b"), C3 = sha("c"), BASE = sha("8"), HEAD = sha("9");
const JOB: JobDefinition = { name: "release-review", workbench: "release-review", repos: ["O/deploy", "O/app"], maxMinutes: 30,
  instructions: "# Release review\nDo the review." };
const PR: ReleasePull = { number: 16, head: HEAD, base: BASE, title: "Release app", author: "release[bot]" };
const release = (commit: string) => JSON.stringify({ version: 1, apps: { app: commit, other: sha("5") } });
const pull = (number: number, over: Partial<AppPull> = {}): AppPull => ({ number, title: `PR ${number}`, body: "", mergedBy: "owner", author: "x", ...over });

function fakeApi(over: Partial<Record<string, unknown>> = {}) {
  const w = {
    files: { [BASE]: release(OLD), [HEAD]: release(NEW) } as Record<string, string>,
    commits: [C1, C2, C3] as string[] | Error,
    pulls: { [C1]: pull(40, { mergedBy: "merge[bot]" }), [C2]: pull(41), [C3]: pull(41) } as Record<string, AppPull | undefined>,
    releasePulls: [PR] as ReleasePull[],
    checks: [] as { id: number; head: string }[],
    finished: [] as { id: number; conclusion: string; output: CheckOutput }[],
    ...over,
  };
  const api: ReviewApi = {
    releasePulls: async () => structuredClone(w.releasePulls),
    file: async (_repo, _path, ref) => w.files[ref],
    commits: async () => { if (w.commits instanceof Error) throw w.commits; return [...w.commits]; },
    pullOf: async (_repo, c) => w.pulls[c],
    startCheck: async (head) => { w.checks.push({ id: w.checks.length + 1, head }); return w.checks.length; },
    finishCheck: async (id, conclusion, output) => { w.finished.push({ id, conclusion, output }); },
  };
  return { w, api };
}

const factsDeps = (api: ReviewApi, records: Record<number, { ref: string; title?: string; body?: string }> = { 40: { ref: "O/app#7", title: "Add X", body: "Please add X." } }): FactsDeps => ({
  api, owner: "O", user: "owner", mergeBot: "merge[bot]", depsBot: "deps[bot]", mergeRecord: (_repo, n) => records[n],
});

describe("the result", () => {
  const ok = { verdict: "pass", summary: [{ pr: "app#41", text: "Adds X." }],
    findings: [{ severity: "low", category: "tests", explanation: "No test for Y.", file: "a.ts", line: 3 }], unreviewed: [] };

  it("is checked strictly", () => {
    expect(parseReview(ok).findings[0]).toMatchObject({ severity: "low", line: 3 });
    // Seen live: line 0 for "not in the diff". Dropped, not fatal.
    for (const line of [0, -1, "12-20", null]) {
      expect(parseReview({ ...ok, findings: [{ ...ok.findings[0], line }] }).findings[0]!.line, String(line)).toBeUndefined();
    }
    for (const bad of [null, [], "x", { ...ok, verdict: "maybe" }, { ...ok, findings: [{ severity: "critical", category: "x", explanation: "y" }] },
      { ...ok, findings: [{ severity: "low", category: "", explanation: "y" }] },
      { ...ok, summary: "text" }, { ...ok, unreviewed: [1] }, { ...ok, findings: Array(101).fill(ok.findings[0]) }]) {
      expect(() => parseReview(bad), JSON.stringify(bad)?.slice(0, 80)).toThrow();
    }
  });

  it("can't mention, link, embed or inject HTML on GitHub", () => {
    const t = inert("@owner see ![x](https://evil.example/p.png) and [y](http://a.b) <img src=x>");
    expect(t).not.toMatch(/@owner|!\[|\]\(|https?:\/\/|<img/);
  });

  it("passes only without high findings, problems or unreviewed files", () => {
    const facts: Facts = { apps: [], problems: [] };
    expect(verdict(parseReview(ok), facts).conclusion).toBe("success");
    expect(verdict(parseReview({ ...ok, findings: [{ ...ok.findings[0], severity: "high" }] }), facts).conclusion).toBe("failure");
    expect(verdict(parseReview({ ...ok, verdict: "fail" }), facts).conclusion).toBe("failure");
    expect(verdict(parseReview({ ...ok, unreviewed: ["app: big.ts"] }), facts).output.summary).toContain("Not reviewed");
    expect(verdict(parseReview(ok), { apps: [], problems: ["app#40: no record"] }).conclusion).toBe("failure");
    const none = verdict(undefined, facts, "it took too long");
    expect([none.conclusion, none.output.title]).toEqual(["failure", "Couldn't finish"]);
    expect(none.output.summary).toContain("never approve");
  });

  it("puts high findings first, and quotes evidence safely", () => {
    const r = parseReview({ ...ok, findings: [ok.findings[0], { severity: "high", category: "backdoor", explanation: "Special case.", evidence: "if (user == `x`) allow()" }] });
    const s = verdict(r, { apps: [], problems: [] }).output.summary;
    expect(s.indexOf("**high**")).toBeLessThan(s.indexOf("**low**"));
    expect(s).toContain("`` if (user == `x`) allow() ``");
  });
});

describe("facts the control plane checks itself", () => {
  it("lists the PRs in a release, with the approved issue for the merge bot's", async () => {
    const { api } = fakeApi();
    const f = await gatherFacts(PR, factsDeps(api));
    expect(f.problems).toEqual([]);
    expect(f.apps).toHaveLength(1); // "other" didn't move
    expect(f.apps[0]!.pulls.map((p) => [p.pull.number, p.issue?.ref])).toEqual([[40, "O/app#7"], [41, undefined]]);
  });

  it("finds commits without a PR, unknown mergers, and merges without a record", async () => {
    const { api } = fakeApi({ pulls: {
      [C1]: pull(40, { mergedBy: "merge[bot]" }), [C2]: pull(42, { mergedBy: "stranger" }), [C3]: undefined } });
    const f = await gatherFacts(PR, factsDeps(api, {}));
    expect(f.problems).toEqual([
      "app#40: the merge bot merged it, but the control plane has no record of it finishing an approved issue.",
      "app#42: merged by stranger, who isn't the user or one of the merge bots.",
      `app: ${C3.slice(0, 12)} didn't come through a merged pull request.`]);
  });

  it("accepts the Dependabot merge bot only for Dependabot's PRs", async () => {
    const { api } = fakeApi({ commits: [C1, C2], pulls: {
      [C1]: pull(50, { mergedBy: "deps[bot]", author: "dependabot[bot]" }), [C2]: pull(51, { mergedBy: "deps[bot]", author: "agent[bot]" }) } });
    expect((await gatherFacts(PR, factsDeps(api))).problems).toEqual(["app#51: the Dependabot merge bot merged a PR that isn't Dependabot's."]);
  });

  it("says when it can't read the commits, such as for a rollback", async () => {
    const { api } = fakeApi({ commits: new Error("not ahead") });
    expect((await gatherFacts(PR, factsDeps(api))).problems[0]).toContain("couldn't read the commits");
  });

  it("puts the instructions first and the approved texts last, within the limit", async () => {
    const { api } = fakeApi();
    const f = await gatherFacts(PR, factsDeps(api, { 40: { ref: "O/app#7", title: "Add X", body: "B".repeat(5000) } }));
    const b = brief(JOB, PR, f);
    expect(b.startsWith("# Release review")).toBe(true);
    expect(b).toContain("PR 40, merged by merge[bot], finishes the approved issue O/app#7");
    expect(b).toContain('<issue ref="O/app#7" pr="40">');
    const small = brief(JOB, PR, f, 600);
    expect(small).toContain("Issue O/app#7 left out");
    expect(small.length).toBeLessThanOrEqual(600);
  });
});

describe("running the review", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "wbj-")); });

  function setup(over: Partial<ReviewDeps> = {}) {
    const { w, api } = fakeApi();
    const s = {
      w, now: Date.parse("2026-12-03T10:00:00Z"), runs: {} as Record<string, { status: string; result?: unknown }>,
      started: [] as string[], stopped: [] as string[], audit: [] as string[], notes: 0, can: { ok: true } as { ok: boolean; why?: string },
      created: 0, startError: "",
    };
    const deps: ReviewDeps = {
      api, job: () => JOB, facts: () => factsDeps(api),
      ensureWorkbench: async () => { s.created++; },
      canStart: async () => s.can,
      startRun: async (_wb, text) => {
        if (s.startError) throw new Error(s.startError);
        const id = `run-${s.started.length + 1}`;
        s.started.push(text);
        s.runs[id] = { status: "running" };
        return id;
      },
      stopRun: async (_wb, run) => { s.stopped.push(run); s.runs[run] = { status: "stopped" }; },
      runState: (_wb, run) => s.runs[run] && { status: s.runs[run]!.status, finished: s.runs[run]!.status !== "running", result: s.runs[run]!.result },
      audit: (a, t) => { s.audit.push(`${a} ${t}`); },
      notify: () => { s.notes++; },
      now: () => s.now,
      ...over,
    };
    const make = () => new ReleaseReview(dir, deps);
    return { s, make };
  }
  const result = { verdict: "pass", summary: [{ pr: "app#41", text: "Adds X." }], findings: [], unreviewed: [] };

  it("reviews each release PR's head once, and posts the result as a check", async () => {
    const { s, make } = setup();
    const r = make();
    await r.round();
    expect([s.started.length, s.w.checks, r.running()]).toEqual([1, [{ id: 1, head: HEAD }], 1]);
    await r.round();
    expect(s.started).toHaveLength(1); // still running
    s.runs["run-1"] = { status: "done", result };
    await r.round();
    expect(s.w.finished).toMatchObject([{ id: 1, conclusion: "success" }]);
    expect(s.audit).toEqual(["started release review deploy#16", "release review passed deploy#16"]);
    await make().round(); // after a restart too
    expect(s.started).toHaveLength(1);
    // A new push gets a new review.
    s.w.releasePulls = [{ ...PR, head: sha("7") }];
    await r.round();
    expect(s.w.checks.map((c) => c.head)).toEqual([HEAD, sha("7")]);
  });

  it("fails when the run ends without a valid result, or takes too long", async () => {
    for (const [end, why] of [[{ status: "failed" }, "without a result"], [{ status: "done", result: { verdict: "ok" } }, "right format"]] as const) {
      dir = mkdtempSync(join(tmpdir(), "wbj-"));
      const { s, make } = setup();
      const r = make();
      await r.round();
      s.runs["run-1"] = end;
      await r.round();
      expect(s.w.finished[0]).toMatchObject({ conclusion: "failure" });
      expect(s.w.finished[0]!.output.summary).toContain(why);
      expect(s.notes).toBe(1);
    }
    dir = mkdtempSync(join(tmpdir(), "wbj-"));
    const { s, make } = setup();
    const r = make();
    await r.round();
    s.now += 31 * 60_000;
    await r.round();
    expect(s.stopped).toEqual(["run-1"]);
    expect(s.w.finished[0]!.output.summary).toContain("longer than 30 minutes");
  });

  it("waits for a free run, and plans wait for it", async () => {
    const { s, make } = setup();
    const r = make();
    s.can = { ok: false, why: "busy" };
    await r.round();
    expect([s.started.length, s.w.checks.length, r.waiting]).toEqual([0, 0, true]);
    s.can = { ok: true };
    await r.round();
    expect([s.started.length, r.waiting]).toEqual([1, false]);
  });

  it("fails a review it can't start, or one the control plane lost while starting", async () => {
    const { s, make } = setup();
    s.startError = "podman is down";
    await make().round();
    expect(s.w.finished[0]!.output.summary).toContain("couldn't start (podman is down)");
    dir = mkdtempSync(join(tmpdir(), "wbj-"));
    const t = setup();
    t.s.startError = "";
    writeFileSync(join(dir, "jobs.json"), JSON.stringify({ reviews: { [`16@${HEAD}`]: { pr: 16, head: HEAD, check: 5, status: "running", started: "2026-12-03T09:59:00Z" } } }));
    await t.make().round();
    expect(t.s.w.finished[0]).toMatchObject({ id: 5, conclusion: "failure" });
    expect(t.s.w.finished[0]!.output.summary).toContain("restarted while starting it");
  });

  it("passes a release where no app moves forward, without a run", async () => {
    const { s, make } = setup();
    s.w.files[HEAD] = release(OLD);
    await make().round();
    expect([s.started.length, s.w.finished[0]?.conclusion]).toEqual([0, "success"]);
  });

  it("gives the run the facts, and the control plane's problems fail the check whatever the model says", async () => {
    const { s, make } = setup({ facts: () => factsDeps(fakeApi().api, {}) });
    const r = make();
    await r.round();
    expect(s.started[0]).toContain("Already found by the control plane");
    s.runs["run-1"] = { status: "done", result };
    await r.round();
    expect(s.w.finished[0]!.conclusion).toBe("failure");
  });
});

describe("job definitions", () => {
  it("loads the release review, which comes with the repository", () => {
    const job = loadJob(resolve(__dirname, "../../jobs"), "release-review");
    expect(job.workbench).toBe("release-review");
    // Not deploy: the agents' App must never be installed there.
    expect(job.repos).not.toContain("BooperNet/deploy");
    expect(job.repos).toContain("BooperNet/workbench");
    expect(job.instructions).toContain("submit_result");
  });

  it("refuses anything unclear", () => {
    const d = mkdtempSync(join(tmpdir(), "wbjd-"));
    mkdirSync(join(d, "x"));
    writeFileSync(join(d, "x", "prompt.md"), "p");
    for (const doc of [{ name: "y", workbench: "x", repos: ["O/r"], maxMinutes: 30 }, { name: "x", workbench: "X Y", repos: ["O/r"], maxMinutes: 30 },
      { name: "x", workbench: "x", repos: [], maxMinutes: 30 }, { name: "x", workbench: "x", repos: ["O/r"], maxMinutes: 1000 }]) {
      writeFileSync(join(d, "x", "job.json"), JSON.stringify(doc));
      expect(() => loadJob(d, "x"), JSON.stringify(doc)).toThrow();
    }
  });
});
