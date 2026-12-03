import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseAutomerge } from "../src/server/config.ts";
import { CommandError } from "../src/server/exec.ts";
import { GitHub } from "../src/server/github.ts";
import { ACTIONS_APP_ID, checkResult, DEPS_PERMISSIONS, MergeGitHub, type CheckResult, type MergeCommit, type MergePull, type PullCommit, type PullFile } from "../src/server/merge-github.ts";
import { DEPENDABOT, DependabotMerger, dependabotUpdates, MAX_UNRELEASED, Merger, updateProblem, type DepsConfig, type MergeConfig } from "../src/server/merger.ts";
import type { PlanData, PlanIssueData } from "../src/server/plan-github.ts";
import { Plans, type PlanDeps, type RunInfo } from "../src/server/plans.ts";
import { attemptHashes, contentHash, contentOf, statusOf, type Closed } from "../src/server/schedule.ts";

const T0 = Date.parse("2026-12-01T12:00:00Z");
const ME = "bjornarfl", BOT = "merge[bot]", AGENT = "agent[bot]", A = "O/r#1", B = "O/r#2";
const sha = (c: string) => c.repeat(40);
const HEAD = sha("a"), MAIN = sha("b"), UPDATED = sha("c"), EVIL = sha("e"), DONE = sha("d"), RELEASED = sha("9");

const issue = (n: number, over: Partial<PlanIssueData> = {}): PlanIssueData => ({
  ref: `O/r#${n}`, id: `I_${n}`, databaseId: n, repo: "O/r", number: n, title: `T${n}`, body: "B", blockedBy: [], complete: true,
  priority: "P1", position: n, author: ME, created: "", ...over,
});

function world() {
  const w = {
    dir: mkdtempSync(join(tmpdir(), "wbm-")), now: T0, issues: [issue(1), issue(2, { blockedBy: [{ ref: A }] })], runs: [] as RunInfo[], available: true,
    pulls: {} as Record<number, MergePull>, checks: { [HEAD]: "success", [MAIN]: "success", [UPDATED]: "success", [DONE]: "success" } as Record<string, CheckResult>,
    main: MAIN, behind: 0, unreleased: 0, releaseBehind: 0, released: RELEASED as string | undefined, parentAhead: 0,
    commits: {} as Record<string, MergeCommit>, updates: [] as string[], merges: [] as string[], sent: [] as string[], notes: 0,
    audit: [] as string[], mergeError: undefined as Error | undefined, updateError: undefined as Error | undefined, sendError: "",
    reviews: [] as { id: number; head: string }[], approvalReads: 0, approvalError: false,
    onCheckMain: undefined as (() => void) | undefined, mergedAnyway: false,
    config: { login: BOT, agent: AGENT, repos: { "o/r": "ci / result" } } as MergeConfig | undefined,
  };
  const win = { used: 0.1, resetsAt: new Date(T0 + 9e7).toISOString(), status: "allowed" };
  const deps: PlanDeps = {
    // Copies, as from disk: what was read earlier doesn't change later.
    userLogin: ME, runs: () => structuredClone(w.runs), available: async () => w.available, checkUsage: async () => undefined, now: () => w.now,
    audit: () => undefined, reading: () => ({ at: new Date(w.now).toISOString(), status: "allowed", windows: { five_hour: win, seven_day: win } }),
    github: { readPlan: async (id): Promise<PlanData> => structuredClone({
      parent: { id, repo: "O/r", number: 100, title: "Plan", body: "", open: true }, project: { id: "P", number: 1, title: "", url: "" }, issues: w.issues, itemOrder: [],
    }), readIssue: async () => { throw new Error("no standalone issues here"); } },
    start: async (i) => {
      const id = `run-${w.runs.length + 1}`;
      w.runs.push({ id, plan: i.plan, repo: i.repo, issue: i.number, started: new Date(w.now).toISOString(), status: "running", outputTokens: 0, rounds: 1 });
      return { id };
    },
  };
  const merged = (n: number, by = BOT) => Object.assign(w.pulls[n]!, { merged: true, state: "closed", mergedBy: by, mergeSha: DONE });
  const make = () => {
    const plans = new Plans(w.dir, deps);
    const merger = new Merger({
      plans, user: ME, config: () => w.config, available: async () => w.available, now: () => w.now, notify: () => { w.notes++; },
      audit: (a, t, _d, actor) => { w.audit.push(`${actor}: ${a} ${t}`); },
      sendBack: async (_wb, run, message) => { w.sent.push(message); if (w.sendError) throw new Error(w.sendError); Object.assign(w.runs.find((r) => r.id === run)!, { status: "running" }); w.runs.find((r) => r.id === run)!.rounds++; },
      github: {
        pull: async (_r, n) => { if (!w.pulls[n]) throw new CommandError("GitHub 404", 404); return structuredClone(w.pulls[n]); },
        check: async (_r, s) => { if (s === w.main) w.onCheckMain?.(); return w.checks[s] ?? "missing"; },
        main: async () => w.main,
        compare: async (_r, base, head) => (base === RELEASED ? { ahead: w.unreleased, behind: w.releaseBehind }
          : head === sha("7") || (base === w.main && head === MAIN) ? { ahead: w.parentAhead, behind: 0 } : { ahead: 1, behind: w.behind }),
        commit: async (_r, s) => w.commits[s]!,
        released: async () => w.released,
        approval: async (_r, _n, h) => {
          w.approvalReads++;
          if (w.approvalError) throw new Error("down");
          return w.reviews.filter((r) => r.head === h).pop()?.id;
        },
        updateBranch: async (_r, n, h) => { w.updates.push(`${n} ${h}`); if (w.updateError) throw w.updateError; },
        merge: async (_r, n, h) => {
          w.merges.push(`${n} ${h}`);
          if (w.mergedAnyway) merged(n);
          if (w.mergeError) throw w.mergeError;
          merged(n);
          return DONE;
        },
      },
    });
    return { plans, merger };
  };
  return { w, make, merged };
}

const pull = (number: number, over: Partial<MergePull> = {}): MergePull => ({
  number, state: "open", draft: false, merged: false, author: AGENT, created: new Date(T0 + 60_000).toISOString(),
  base: "main", branch: "wb/issue-1", headRepo: "O/r", head: HEAD, mergeable: true, ...over,
});

/** Issue 1 has run and named PR 7. Issue 2 waits for it. */
async function review() {
  const { w, make, merged } = world();
  let { plans, merger } = make();
  const id = plans.add({
    parent: { id: "I_100", repo: "O/r", number: 100 }, projectId: "P", workbench: "wb", setup: { grants: [], hosts: [], credentials: [] },
    fields: { priority: { id: "p", options: { P0: "a", P1: "b", P2: "c" } } },
  }).id;
  for (const i of w.issues) await plans.approve(id, i.ref, contentHash(contentOf(i)));
  plans.setScheduler(id, "running");
  await plans.schedule();
  const end = (n = 7) => { Object.assign(w.runs[0]!, { status: "pr-opened", outputTokens: 1000, pr: `https://github.com/O/r/pull/${n}` }); };
  end();
  w.pulls[7] = pull(7);
  w.now += 120_000;
  plans.sync();
  return {
    w, id, end, merged,
    get plans() { return plans; },
    round: () => merger.round(),
    handling: (repo: string, n: number) => merger.handling(repo, n),
    restart: () => { ({ plans, merger } = make()); },
    state: () => plans.get(id).records[A]!.merge,
    status: (n = 1) => statusOf(w.issues[n - 1]!, plans.get(id).records[`O/r#${n}`], ME, (r) => plans.isMerged(r)),
  };
}

beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => undefined); });
afterEach(() => { vi.restoreAllMocks(); });

describe("merging", () => {
  it("merges the tested commit, records it, and lets the next issue start", async () => {
    const s = await review();
    expect(s.status(2).state).toBe("waiting");
    await s.round();
    expect(s.w.merges).toEqual([`7 ${HEAD}`]);
    expect(s.status().state).toBe("done");
    expect(s.status(2).state).toBe("ready");
    expect(s.w.audit).toEqual([`merge bot: merged PR automatically ${A} · #7`]);
    await s.round();
    expect(s.w.merges).toHaveLength(1);
    s.restart();
    expect(s.status().state).toBe("done"); // from disk
    await s.plans.schedule();
    expect(s.w.runs.map((r) => r.issue)).toEqual([1, 2]);
  });

  it("merges every PR of a run, and the issue is done only with the last", async () => {
    const s = await review();
    Object.assign(s.w.runs[0]!, { prs: ["https://github.com/O/r/pull/7", "https://github.com/O/r/pull/8"] });
    s.w.pulls[8] = pull(8, { branch: "wb/issue-1-b" });
    expect(s.handling("O/r", 8)).toEqual({ why: undefined, needsUser: false }); // any PR of the run
    await s.round();
    expect(s.w.merges).toEqual([`7 ${HEAD}`]);
    expect(s.status().state).toBe("review"); // its run is not finished with this
    expect(s.status(2).state).toBe("waiting");
    expect(s.plans.prTaken("O/r", 7, B)).toBe(true);
    expect(s.plans.mergeRecord("O/r", 7)).toMatchObject({ ref: A });
    s.restart();
    await s.round();
    expect(s.w.merges).toEqual([`7 ${HEAD}`, `8 ${HEAD}`]);
    expect(s.status().state).toBe("done");
    expect(s.status(2).state).toBe("ready");
    await s.round();
    expect(s.w.merges).toHaveLength(2);
  });

  it("skips the PRs of an earlier round that are merged, and finishes with the new one", async () => {
    const s = await review();
    Object.assign(s.w.runs[0]!, { prs: ["https://github.com/O/r/pull/7", "https://github.com/O/r/pull/8"] });
    s.w.pulls[8] = pull(8, { branch: "wb/issue-1-b" });
    await s.round();
    expect(s.status().state).toBe("review");
    // Resumed and ended again, naming only a new PR.
    Object.assign(s.w.runs[0]!, { prs: ["https://github.com/O/r/pull/9"], pr: "https://github.com/O/r/pull/9", rounds: 2 });
    s.w.pulls[9] = pull(9, { branch: "wb/issue-1-c" });
    await s.round();
    expect(s.w.merges).toEqual([`7 ${HEAD}`, `9 ${HEAD}`]);
    expect(s.status().state).toBe("done");
  });

  it("shows what it does for each of a run's PRs, and refuses one that isn't in the repository", async () => {
    const s = await review();
    Object.assign(s.w.runs[0]!, { prs: ["https://github.com/O/r/pull/7", "https://github.com/O/r/pull/8"] });
    s.w.pulls[7]!.draft = true; // so nothing is merged yet
    await s.round();
    expect(s.handling("O/r", 8)).toMatchObject({ needsUser: true });
    expect(s.handling("O/r", 9)).toBeUndefined();
    Object.assign(s.w.runs[0]!, { prs: ["https://github.com/O/r/pull/7", "https://github.com/O/other/pull/8"] });
    await s.round();
    expect(s.w.merges).toEqual([]);
    expect(s.state()?.needsUser).toBe(true);
  });

  it("is off without config, for other repositories and for paused plans", async () => {
    const s = await review();
    const configs: (MergeConfig | undefined)[] = [undefined, { login: BOT, agent: AGENT, repos: {} }, { login: BOT, agent: AGENT, repos: { "o/other": "ci / result" } }];
    for (const config of configs) {
      s.w.config = config;
      await s.round();
    }
    s.w.config = { login: BOT, agent: AGENT, repos: { "o/r": "ci / result" } };
    s.plans.setScheduler(s.id, "paused");
    await s.round();
    expect(s.w.merges).toEqual([]);
    expect(s.state()).toBeUndefined();
  });

  it("stops at the last moment if it's turned off, paused or run again", async () => {
    for (const stop of [
      (s: Awaited<ReturnType<typeof review>>) => { s.w.config = undefined; },
      (s: Awaited<ReturnType<typeof review>>) => { s.plans.setScheduler(s.id, "paused"); },
      (s: Awaited<ReturnType<typeof review>>) => { s.w.runs[0]!.rounds++; },
    ]) {
      for (const behind of [0, 1]) {
        const s = await review();
        s.w.behind = behind;
        s.w.onCheckMain = () => stop(s);
        await s.round();
        expect(s.w.merges).toEqual([]);
        if (!s.w.config || s.plans.get(s.id).scheduler === "paused") expect(s.w.updates).toEqual([]);
      }
    }
  });

  it("never merges a PR that isn't this run's", async () => {
    for (const over of [
      { headRepo: "stranger/r" }, { headRepo: undefined }, { author: "stranger" }, { author: "agent" }, { author: ME }, { author: BOT },
      { branch: "feature" }, { branch: "main" }, { base: "release" }, { draft: true }, { state: "closed" as const },
      { created: new Date(T0 - 60_000).toISOString() }, { created: "not a date" },
    ]) {
      const s = await review();
      s.w.pulls[7] = pull(7, over);
      await s.round();
      expect([s.w.merges, s.w.updates, s.w.sent], JSON.stringify(over)).toEqual([[], [], []]);
      expect(s.state()).toMatchObject({ needsUser: true });
      expect(s.w.notes).toBe(1);
    }
  });

  it("never follows a link to another repository, or a run without a PR", async () => {
    for (const over of [{ pr: "https://github.com/O/other/pull/7" }, { pr: "https://github.com/O/r/pull/7/files" }, { pr: "https://evil.example/O/r/pull/7" },
      { pr: undefined }, { status: "done" as const, pr: "https://github.com/O/other/pull/7" }]) {
      const s = await review();
      Object.assign(s.w.runs[0]!, over);
      await s.round();
      expect(s.w.merges, JSON.stringify(over)).toEqual([]);
      expect(s.state()?.needsUser).toBe(true);
    }
  });

  it("finishes the issue when its run says DONE without a PR", async () => {
    const s = await review();
    Object.assign(s.w.runs[0]!, { status: "done", pr: undefined, prs: undefined });
    await s.round();
    expect(s.w.merges).toEqual([]);
    expect(s.status().state).toBe("done");
    expect(s.status(2).state).toBe("ready");
    expect(s.w.audit).toEqual([`merge bot: finished issue ${A}`]);
    s.restart();
    expect(s.status().state).toBe("done"); // from disk
  });

  it("doesn't finish a DONE run when the issue changed, the plan is paused, or the repo isn't merged automatically", async () => {
    for (const change of ["issue", "paused", "repo"] as const) {
      const s = await review();
      Object.assign(s.w.runs[0]!, { status: "done", pr: undefined, prs: undefined });
      if (change === "issue") s.w.issues[0]!.body = "changed";
      if (change === "paused") s.plans.setScheduler(s.id, "paused");
      if (change === "repo") s.w.config = { ...s.w.config!, repos: {} };
      await s.plans.readQueue(s.id);
      await s.round();
      expect(s.plans.isMerged(A), change).toBe(false);
    }
  });

  it("merges the PRs of a run that ended with DONE, and finishes with the last", async () => {
    const s = await review();
    Object.assign(s.w.runs[0]!, { status: "done", prs: ["https://github.com/O/r/pull/7", "https://github.com/O/r/pull/8"] });
    s.w.pulls[8] = pull(8, { branch: "wb/issue-1-b" });
    await s.round();
    expect(s.status().state).not.toBe("done");
    await s.round();
    expect(s.w.merges).toEqual([`7 ${HEAD}`, `8 ${HEAD}`]);
    expect(s.status().state).toBe("done");
  });

  it("finishes a DONE run whose PRs were all merged in earlier rounds", async () => {
    const s = await review();
    Object.assign(s.w.runs[0]!, { prs: ["https://github.com/O/r/pull/7", "https://github.com/O/r/pull/8"] });
    s.w.pulls[8] = pull(8, { branch: "wb/issue-1-b" });
    await s.round(); // 7 merged, 8 left
    Object.assign(s.w.runs[0]!, { prs: ["https://github.com/O/r/pull/7"], pr: "https://github.com/O/r/pull/7", status: "done" });
    await s.round();
    expect(s.w.merges).toEqual([`7 ${HEAD}`]);
    expect(s.status().state).toBe("done");
    expect(s.w.audit.at(-1)).toBe(`merge bot: finished issue ${A}`);
  });

  it("starts over when an issue finished by DONE is run again", async () => {
    const s = await review();
    Object.assign(s.w.runs[0]!, { status: "done", pr: undefined, prs: undefined });
    await s.round();
    expect(s.plans.isMerged(A)).toBe(true);
    await s.plans.runNow(s.id, A);
    expect(s.plans.isMerged(A)).toBe(false);
  });

  it("uses one PR for one issue only", async () => {
    const s = await review();
    await s.round();
    await s.plans.schedule();
    Object.assign(s.w.runs[1]!, { status: "pr-opened", pr: "https://github.com/O/r/pull/7", outputTokens: 1 });
    await s.round();
    expect(s.plans.get(s.id).records[B]!.merge?.why).toContain("already belongs to another issue");
    expect(s.plans.isMerged(B)).toBe(false);
    expect(s.plans.prTaken("O/r", 7, A)).toBe(false); // the issue's own, in any plan
  });
});

describe("the pinned commit", () => {
  it("doesn't accept a push after the run, even if the issue is approved again", async () => {
    const s = await review();
    s.w.checks[HEAD] = "pending";
    await s.round();
    s.w.pulls[7]!.head = EVIL;
    s.w.checks[EVIL] = "success";
    await s.round();
    expect(s.state()).toMatchObject({ head: HEAD, needsUser: true });
    await s.plans.approve(s.id, A, contentHash(contentOf(s.w.issues[0]!)));
    s.restart();
    await s.round();
    expect(s.state()!.head).toBe(HEAD);
    expect(s.w.merges).toEqual([]);
    expect(s.w.notes).toBe(1);
  });

  it("updates with main, and only accepts GitHub's own update commit", async () => {
    const good: MergeCommit = { parents: [HEAD, MAIN], author: BOT, committer: "web-flow", verified: true };
    for (const [commit, ahead, ok] of [
      [good, 0, true], [{ ...good, verified: false }, 0, false], [{ ...good, author: AGENT }, 0, false], [{ ...good, author: undefined }, 0, false],
      [{ ...good, committer: BOT }, 0, false], [{ ...good, parents: [HEAD] }, 0, false], [{ ...good, parents: [MAIN, HEAD] }, 0, false],
      [{ ...good, parents: [EVIL, MAIN] }, 0, false], [{ ...good, parents: [HEAD, MAIN, EVIL] }, 0, false], [good, 1, false],
    ] as [MergeCommit, number, boolean][]) {
      const s = await review();
      s.w.behind = 1;
      await s.round();
      expect(s.w.updates).toEqual([`7 ${HEAD}`]);
      await s.round(); // still updating
      expect(s.w.updates).toHaveLength(1);
      Object.assign(s.w, { behind: 0, parentAhead: ahead, commits: { [UPDATED]: commit } });
      s.w.pulls[7]!.head = UPDATED;
      s.restart();
      await s.round();
      expect(s.w.merges, JSON.stringify(commit)).toEqual(ok ? [`7 ${UPDATED}`] : []);
      if (!ok) expect(s.state()).toMatchObject({ head: HEAD, needsUser: true });
    }
  });

  it("tries an update again if it never arrives", async () => {
    const s = await review();
    s.w.behind = 1;
    await s.round();
    s.w.now += 11 * 60_000;
    await s.round();
    expect(s.w.updates).toHaveLength(2);
  });
});

describe("checks", () => {
  it("waits for pending and missing checks, and for GitHub's conflict check", async () => {
    const s = await review();
    for (const c of ["pending", "missing"] as const) {
      s.w.checks[HEAD] = c;
      await s.round();
      expect(s.status()).toMatchObject({ state: "review", why: expect.stringContaining("Waiting for ci / result") });
    }
    s.w.checks[HEAD] = "success";
    s.w.pulls[7]!.mergeable = undefined;
    await s.round();
    expect([s.w.merges, s.w.sent, s.w.notes]).toEqual([[], [], 0]);
    s.w.pulls[7]!.mergeable = true;
    await s.round();
    expect(s.w.merges).toHaveLength(1);
  });

  it("needs the approved version that was run, and an open issue", async () => {
    const s = await review();
    const ok = structuredClone(s.w.issues);
    const closed: Closed = { reason: "COMPLETED", by: AGENT };
    for (const issues of [[issue(1, { body: "Edited" })], [issue(1, { closed })], [issue(1, { complete: false })], []]) {
      s.w.issues = issues;
      await s.round();
      expect(s.state()?.needsUser).toBe(true);
    }
    s.w.issues = [issue(1, { body: "Edited" })]; // approved now, but not what was run
    await s.plans.approve(s.id, A, contentHash(contentOf(s.w.issues[0]!)));
    await s.round();
    expect(s.state()?.why).toContain("another version");
    expect(s.w.merges).toEqual([]);
    s.w.issues = ok;
  });

  it("stops while main is broken, unreleased work piles up, or nothing is released", async () => {
    for (const [over, why] of [
      [{ checks: { [HEAD]: "success", [MAIN]: "failure" } }, "fails on"], [{ checks: { [HEAD]: "success", [MAIN]: "pending" } }, "on main"],
      [{ checks: { [HEAD]: "success" } }, "on main"], [{ released: undefined }, "no approved release"],
      [{ unreleased: MAX_UNRELEASED }, "waiting for a release"], [{ releaseBehind: 1 }, "isn't on its main"],
    ] as [object, string][]) {
      for (const behind of [0, 1]) {
        const s = await review();
        Object.assign(s.w, over, { behind });
        await s.round();
        expect([s.w.merges, s.w.updates]).toEqual([[], []]);
        expect(s.state()?.why).toContain(why);
      }
    }
    const s = await review();
    s.w.unreleased = MAX_UNRELEASED - 1;
    await s.round();
    expect(s.w.merges).toHaveLength(1);
  });

  it("only counts finished successes from GitHub Actions", () => {
    const run = (over: object = {}) => ({ name: "ci / result", status: "completed", conclusion: "success", app: { id: ACTIONS_APP_ID }, ...over });
    const result = (...runs: object[]) => checkResult(runs as never, "ci / result");
    expect(result(run())).toBe("success");
    for (const fake of [{ app: { id: 1 } }, { app: null }, { name: "result" }]) expect(result(run(fake))).toBe("missing");
    expect(result(run({ status: "in_progress", conclusion: null }))).toBe("pending");
    for (const conclusion of ["failure", "skipped", "neutral", "cancelled", null]) expect(result(run({ conclusion }))).toBe("failure");
    expect(result(run(), run({ conclusion: "failure" }))).toBe("failure");
  });
});

describe("sending back", () => {
  it("sends failures and conflicts back twice, then asks the user", async () => {
    const s = await review();
    s.w.checks[HEAD] = "failure";
    s.w.available = false;
    await s.round();
    expect(s.w.sent).toEqual([]);
    s.w.available = true;
    await s.round();
    await s.round(); // it's running
    expect(s.w.sent).toHaveLength(1);
    expect(s.w.sent[0]).toContain("Don't weaken, skip or remove tests");
    s.restart();
    s.end();
    Object.assign(s.w.pulls[7]!, { head: UPDATED, mergeable: false }); // a new round has a new commit
    await s.round();
    expect(s.state()).toMatchObject({ head: UPDATED, sentBack: { times: 2 } });
    expect(s.w.sent[1]).toContain("merge origin/main");
    s.end();
    await s.round();
    expect(s.w.sent).toHaveLength(2);
    expect(s.state()).toMatchObject({ needsUser: true, why: expect.stringContaining("after 2 tries") });
    expect(s.w.merges).toEqual([]);
  });

  it("sends back only while fewer runs than allowed are going", async () => {
    const s = await review();
    s.w.checks[HEAD] = "failure";
    s.plans.setQuota({ ...s.plans.quota(), maxRuns: 1 });
    const other = s.plans.add({
      parent: { id: "I_200", repo: "O/r", number: 200 }, projectId: "P", workbench: "wb2", setup: { grants: [], hosts: [], credentials: [] },
      fields: { priority: { id: "p", options: { P0: "a", P1: "b", P2: "c" } } },
    }).id;
    await s.plans.approve(other, B, contentHash(contentOf(s.w.issues[1]!)));
    await s.plans.runNow(other, B);
    await s.round();
    expect(s.w.sent).toEqual([]);
    expect(s.state()?.why).toContain("fewer runs");
    s.w.runs[1]!.status = "failed";
    await s.round();
    expect(s.w.sent).toHaveLength(1);
  });

  it("merges a run that started before estimates were removed", async () => {
    const s = await review();
    const c = { ...contentOf(s.w.issues[0]!), estimate: 5000 };
    const [, old] = attemptHashes(c);
    (s.plans as unknown as { update(f: (x: { plans: { records: Record<string, { approved: { content: object }; attempt: { content: string } }> }[] }) => void): void })
      .update((x) => { const r = x.plans[0]!.records[A]!; r.approved.content = c; r.attempt.content = old!; });
    await s.round();
    expect(s.w.merges).toEqual([`7 ${HEAD}`]);
  });

  it("merges after the agent fixes it", async () => {
    const s = await review();
    s.w.checks[HEAD] = "failure";
    await s.round();
    s.end();
    s.w.pulls[7]!.head = UPDATED;
    await s.round();
    expect(s.w.merges).toEqual([`7 ${UPDATED}`]);
  });

  it("doesn't repeat one that failed to start", async () => {
    const s = await review();
    Object.assign(s.w, { checks: { [HEAD]: "failure" }, sendError: "down" });
    await s.round();
    s.restart();
    await s.round();
    await s.round();
    expect(s.w.sent).toHaveLength(1);
    expect(s.state()).toMatchObject({ needsUser: true });
  });
});

describe("failures", () => {
  it("recognises its own merge after a crash or lost answer, but no one else's", async () => {
    const lost = await review();
    Object.assign(lost.w, { mergeError: new Error("socket closed"), mergedAnyway: true });
    await lost.round();
    expect(lost.status().state).toBe("review");
    lost.restart();
    await lost.round();
    expect(lost.status().state).toBe("done");
    expect(lost.w.merges).toHaveLength(1);

    const other = await review();
    other.w.mergeError = new Error("socket closed");
    await other.round();
    other.merged(7, "someone");
    await other.round();
    expect(other.plans.isMerged(A)).toBe(false);

    const unasked = await review(); // merged with the bot's key, but not by us
    unasked.merged(7);
    await unasked.round();
    expect(unasked.plans.isMerged(A)).toBe(false);
    expect(unasked.state()?.needsUser).toBe(true);
  });

  it("asks once when GitHub refuses, and tries again only after a while", async () => {
    const s = await review();
    s.w.mergeError = new CommandError("GitHub 405: Waiting on something else", 400);
    for (let i = 0; i < 5; i++) await s.round();
    expect(s.w.approvalReads).toBe(0);
    expect(s.w.merges).toHaveLength(1);
    expect(s.state()!.merging).toBeUndefined();
    for (let i = 0; i < 3; i++) { s.w.now += 5 * 60_000; await s.round(); }
    expect(s.w.merges).toHaveLength(4);
    expect([s.w.notes, s.status().why]).toEqual([1, expect.stringContaining("something else")]);
    s.w.mergeError = undefined;
    s.w.now += 5 * 60_000;
    await s.round();
    expect(s.status().state).toBe("done");
  });

  it("merges soon after the user approves a protected file, trying once per approval", async () => {
    const s = await review();
    s.w.mergeError = new CommandError("GitHub 405: Waiting on code owner review from me", 400);
    s.w.reviews = [{ id: 1, head: EVIL }]; // another commit
    for (let i = 0; i < 4; i++) { await s.round(); s.w.now += 20_000; }
    expect([s.w.merges.length, s.w.notes]).toEqual([1, 1]);
    expect(s.status().why).toBe("Pull request #7 changes a protected file. Approve it, and the merge bot will merge it.");
    s.w.approvalError = true;
    await s.round();
    s.w.approvalError = false;
    s.w.reviews.push({ id: 2, head: HEAD });
    for (let i = 0; i < 4; i++) { await s.round(); s.w.now += 20_000; }
    expect(s.w.merges).toHaveLength(2); // GitHub still refused, and it isn't repeated
    s.restart();
    await s.round();
    expect(s.w.merges).toHaveLength(2);
    s.w.mergeError = undefined;
    s.w.reviews.push({ id: 3, head: HEAD });
    await s.round();
    expect([s.status().state, s.w.notes]).toEqual(["done", 1]);
  });

  it("still checks everything after an approval", async () => {
    for (const stop of ["off", "paused", "pushed"]) {
      const s = await review();
      s.w.mergeError = new CommandError("GitHub 405: Waiting on code owner review from me", 400);
      await s.round();
      s.w.mergeError = undefined;
      s.w.reviews = [{ id: 2, head: HEAD }];
      if (stop === "off") s.w.config = undefined;
      if (stop === "paused") s.plans.setScheduler(s.id, "paused");
      if (stop === "pushed") { s.w.pulls[7]!.head = EVIL; s.w.checks[EVIL] = "success"; s.w.reviews.push({ id: 3, head: EVIL }); }
      await s.round();
      expect(s.w.merges, stop).toHaveLength(1);
      expect(s.status().state, stop).toBe("review");
    }
  });

  it("says which PRs it handles", async () => {
    const s = await review();
    expect(s.handling("o/R", 7)).toEqual({ why: undefined, needsUser: false });
    expect([s.handling("O/r", 8), s.handling("O/other", 7)]).toEqual([undefined, undefined]);
    s.plans.setScheduler(s.id, "paused");
    expect(s.handling("O/r", 7)).toBeUndefined();
    s.plans.setScheduler(s.id, "running");
    await s.round();
    expect(s.handling("O/r", 7)).toBeUndefined(); // merged
  });

  it("changes nothing when GitHub can't be read", async () => {
    const s = await review();
    s.w.pulls = {};
    await s.round();
    expect([s.w.merges, s.w.updates, s.w.sent, s.w.notes]).toEqual([[], [], [], 0]);
    expect(s.state()?.why).toContain("try again");
  });
});

describe("done", () => {
  it("comes from our record, never from a closed issue", async () => {
    const s = await review();
    s.w.issues[0]!.closed = { reason: "COMPLETED", by: BOT }; // "Closes #1" in another PR
    s.w.issues[1]!.blockedBy = [{ ref: A, closed: s.w.issues[0]!.closed }];
    expect([s.status().state, s.status(2).state]).toEqual(["closed", "waiting"]);
    delete s.w.issues[0]!.closed;
    s.w.issues[1]!.blockedBy = [{ ref: A }];
    await s.round();
    expect([s.status().state, s.status(2).state]).toEqual(["done", "ready"]); // also while still open
  });

  it("outlives its plan, and ends when the user runs the issue again", async () => {
    const s = await review();
    await s.round();
    await s.plans.runNow(s.id, A);
    expect(s.plans.isMerged(A)).toBe(false);
    expect(s.status(2).state).toBe("waiting");
    const t = await review();
    await t.round();
    t.plans.remove(t.id);
    t.restart();
    expect(t.plans.isMerged("o/R#1")).toBe(true);
    expect(t.plans.isMerged("constructor")).toBe(false);
  });
});

describe("config", () => {
  const ok = { github: { git_name: AGENT }, automerge: { app_id: 1, installation_id: "2", login: BOT, repos: { "O/R": "ci / result" } } };

  it("is off unless everything is clear", () => {
    expect(parseAutomerge(ok)).toEqual({ appId: "1", installationId: "2", login: BOT, agent: AGENT, repos: { "o/r": "ci / result" } });
    for (const over of [{ repos: {} }, { repos: ["O/r"] }, { repos: { r: "x" } }, { repos: { "O/r": "" } }, { repos: { "O/r": true } },
      { login: "merge" }, { login: AGENT }, { app_id: "x" }, { installation_id: undefined }]) {
      expect(parseAutomerge({ ...ok, automerge: { ...ok.automerge, ...over } }), JSON.stringify(over)).toBeUndefined();
    }
    for (const c of [null, undefined, {}, { automerge: ok.automerge }, { ...ok, github: { git_name: "person" } }]) expect(parseAutomerge(c)).toBeUndefined();
  });

  it("turns on Dependabot merges only with their own App, for repositories that are on", () => {
    const deps = { app_id: "3", installation_id: 4, login: "deps[bot]", repos: ["O/r"] };
    const on = (d: object) => parseAutomerge({ ...ok, automerge: { ...ok.automerge, dependabot: d } });
    expect(on(deps)).toMatchObject({ login: BOT, dependabot: { appId: "3", installationId: "4", login: "deps[bot]", repos: { "o/r": "ci / result" } } });
    for (const over of [{ repos: [] }, { repos: ["O/other"] }, { repos: "O/r" }, { app_id: "1" }, { app_id: "x" }, { installation_id: undefined },
      { login: BOT }, { login: AGENT }, { login: DEPENDABOT }, { login: "deps" }]) {
      const c = on({ ...deps, ...over });
      expect(c?.login, JSON.stringify(over)).toBe(BOT); // the merge bot stays on
      expect(c?.dependabot, JSON.stringify(over)).toBeUndefined();
    }
  });
});

describe("GitHub client", () => {
  function client(answer: (path: string) => unknown) {
    const calls: { path: string; method: string; body?: any }[] = [];
    const fake = (async (url: string, init: RequestInit = {}) => {
      const path = String(url).replace("https://api.github.com", "");
      calls.push({ path, method: init.method ?? "GET", body: init.body ? JSON.parse(String(init.body)) : undefined });
      return new Response(JSON.stringify(path.endsWith("/access_tokens") ? { token: "t", expires_at: new Date(Date.now() + 3.6e6).toISOString() } : answer(path)));
    }) as unknown as typeof fetch;
    const keyFile = join(mkdtempSync(join(tmpdir(), "wbk-")), "key");
    writeFileSync(keyFile, generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }));
    return { calls, gh: new MergeGitHub(new GitHub({}, "/nonexistent", fake), () => ({ appId: "1", installationId: "2", keyFile })) };
  }

  it("uses a token for one repository, and names the exact commit", async () => {
    const { gh, calls } = client(() => ({ merged: true, sha: DONE }));
    expect(await gh.merge("O/r", 7, HEAD)).toBe(DONE);
    await gh.updateBranch("O/r", 7, HEAD);
    expect(calls[0]!.body).toEqual({ repositories: ["r"], permissions: { metadata: "read", contents: "write", pull_requests: "write", checks: "read" } });
    expect(calls.slice(1)).toEqual([
      { path: "/repos/O/r/pulls/7/merge", method: "PUT", body: { merge_method: "squash", sha: HEAD } },
      { path: "/repos/O/r/pulls/7/update-branch", method: "PUT", body: { expected_head_sha: HEAD } },
    ]);
  });

  it("asks for workflow access only for the Dependabot merge bot, and reads PR files and commits", async () => {
    const { calls, gh } = client((path) => (path.includes("/files") ? [{ filename: "package.json", status: "modified" }]
      : [{ sha: HEAD, parents: [{ sha: MAIN }], author: { login: DEPENDABOT }, committer: { login: "web-flow" },
        commit: { message: "m", verification: { verified: true, reason: "valid" } } }]));
    const keyed = new MergeGitHub(new GitHub({}, "/nonexistent", (async (url: string, init: RequestInit = {}) => {
      calls.push({ path: String(url), method: init.method ?? "GET", body: init.body ? JSON.parse(String(init.body)) : undefined });
      return new Response(JSON.stringify({ token: "t", expires_at: new Date(Date.now() + 3.6e6).toISOString() }));
    }) as unknown as typeof fetch), () => ({ appId: "3", installationId: "4", keyFile: (gh as any).app().keyFile, permissions: DEPS_PERMISSIONS }));
    await keyed.main("O/r").catch(() => undefined);
    expect(calls[0]!.body.permissions).toEqual({ metadata: "read", contents: "write", pull_requests: "write", checks: "read", workflows: "write" });
    expect(await gh.files("O/r", 7)).toEqual([{ name: "package.json", status: "modified" }]);
    expect(await gh.commits("O/r", 7)).toEqual([{ sha: HEAD, parents: [MAIN], author: DEPENDABOT, committer: "web-flow", verified: true, message: "m" }]);
    const long = client(() => Array.from({ length: 100 }, () => ({ filename: "package.json", status: "modified" }))).gh;
    await expect(long.files("O/r", 7)).rejects.toThrow("too long");
  });

  it("only counts the user's own current approval of that commit", async () => {
    const r = (id: number, state: string, over: object = {}) => ({ id, state, commit_id: HEAD, user: { login: "BjornarFL" }, ...over });
    const ask = (reviews: object[], user = ME) => client(() => reviews).gh.approval("O/r", 7, HEAD, user);
    expect(await ask([r(1, "APPROVED"), r(2, "COMMENTED")])).toBe(1);
    for (const reviews of [[], [r(1, "APPROVED", { commit_id: EVIL })], [r(1, "APPROVED", { user: { login: "other" } })], [r(1, "APPROVED", { user: null })],
      [r(1, "DISMISSED")], [r(1, "APPROVED"), r(2, "CHANGES_REQUESTED")], [r(1, "APPROVED"), r(2, "DISMISSED")], [r(1, "COMMENTED")]]) {
      expect(await ask(reviews), JSON.stringify(reviews)).toBeUndefined();
    }
    expect(await ask([r(1, "APPROVED", { user: { login: "" } })], "")).toBeUndefined();
  });

  it("treats anything unclear as an error", async () => {
    await expect(client(() => ({ merged: false })).gh.merge("O/r", 7, HEAD)).rejects.toThrow("didn't confirm");
    await expect(client(() => ({})).gh.check("O/r", HEAD, "x")).rejects.toThrow("no checks");
    await expect(client(() => ({})).gh.compare("O/r", MAIN, HEAD)).rejects.toThrow("no valid count");
    await expect(client(() => ({ number: 8 })).gh.pull("O/r", 7)).rejects.toThrow("valid pull request");
    const release = (doc: unknown) => client(() => ({ content: Buffer.from(JSON.stringify(doc)).toString("base64") })).gh.released("O/r");
    expect(await release({ version: 1, apps: { r: RELEASED } })).toBe(RELEASED);
    expect(await release({ version: 1, apps: {} })).toBeUndefined();
    await expect(release({ version: 2, apps: {} })).rejects.toThrow("unknown format");
    await expect(release({ version: 1, apps: { r: "main" } })).rejects.toThrow("no valid commit");
  });
});

describe("Dependabot", () => {
  const DEPS = "deps[bot]";
  const message = (...updates: [string, string, string][]) => `Bump things\n\nBody text\n\n---\nupdated-dependencies:\n${
    updates.map(([n, v, t]) => `- dependency-name: ${n}\n  dependency-version: '${v}'\n  dependency-type: direct:production\n  update-type: version-update:semver-${t}\n  dependency-group: g`).join("\n")
  }\n...\n\nSigned-off-by: dependabot[bot] <support@github.com>`;
  const depCommit = (over: Partial<PullCommit> = {}): PullCommit => ({
    sha: HEAD, parents: [MAIN], author: DEPENDABOT, committer: "web-flow", verified: true, message: message(["vite", "7.1.2", "patch"]), ...over,
  });

  function deps() {
    const w = {
      now: T0, main: MAIN, behind: 0, unreleased: 0, released: RELEASED as string | undefined, parentAhead: 0,
      list: [{ number: 9, author: DEPENDABOT }] as { number: number; author: string }[],
      pull: { number: 9, state: "open", draft: false, merged: false, author: DEPENDABOT, created: "", base: "main", branch: "dependabot/npm_and_yarn/vite-7.1.2",
        headRepo: "O/r", head: HEAD, mergeable: true } as MergePull,
      files: [{ name: "package.json", status: "modified" }, { name: "control/package-lock.json", status: "modified" }] as PullFile[],
      commits: [depCommit()],
      checks: { [HEAD]: "success", [MAIN]: "success", [UPDATED]: "success" } as Record<string, CheckResult>,
      merges: [] as string[], updates: [] as string[], audit: [] as string[], notes: 0, mergeError: undefined as Error | undefined,
      config: { login: DEPS, repos: { "o/r": "ci / result" } } as DepsConfig | undefined,
    };
    const merger = new DependabotMerger({
      config: () => w.config, now: () => w.now, notify: () => { w.notes++; },
      audit: (a, t, d, actor) => { w.audit.push(`${actor}: ${a} ${t}${a.startsWith("merged") ? ` (${d})` : ""}`); },
      github: {
        openPulls: async () => structuredClone(w.list),
        pull: async () => structuredClone(w.pull),
        files: async () => structuredClone(w.files),
        commits: async () => structuredClone(w.commits),
        check: async (_r, s) => w.checks[s] ?? "missing",
        main: async () => w.main,
        compare: async (_r, base, head) => (base === RELEASED ? { ahead: w.unreleased, behind: 0 }
          : head === sha("7") ? { ahead: w.parentAhead, behind: 0 } : { ahead: 1, behind: w.behind }),
        released: async () => w.released,
        updateBranch: async (_r, n, h) => { w.updates.push(`${n} ${h}`); },
        merge: async (_r, n, h) => { w.merges.push(`${n} ${h}`); if (w.mergeError) throw w.mergeError; return DONE; },
      },
    });
    return { w, merger, why: () => merger.handling("O/r", 9) };
  }

  it("reads the updates in Dependabot's commit message", () => {
    expect(dependabotUpdates(message(["a", "1.2.3", "patch"], ["@b/c", "2.1.0", "minor"]))).toEqual([
      { name: "a", version: "1.2.3", type: "version-update:semver-patch" }, { name: "@b/c", version: "2.1.0", type: "version-update:semver-minor" }]);
    for (const m of ["Bump a", "x\n---\nupdated-dependencies:\n- dependency-name: a\n", "x\n---\nupdated-dependencies:\n...\n",
      `${message(["a", "1", "patch"])}\n---\nupdated-dependencies:\n- dependency-name: b\n...`, "x\n---\nupdated-dependencies:\nrandom: line\n...\n",
      "x\n---\nupdated-dependencies:\n- dependency-name: a\n  dependency-version: '1.0.1'\n  update-type: version-update:semver-patch\nrandom\n...\n"]) {
      expect(dependabotUpdates(m), m).toBeUndefined();
    }
    expect(updateProblem({ name: "a", version: "1.2.3", type: "version-update:semver-minor" })).toBeUndefined();
    expect(updateProblem({ name: "a", version: "0.2.3", type: "version-update:semver-patch" })).toBeUndefined();
    expect(updateProblem({ name: "a", version: "2.0.0", type: "version-update:semver-major" })).toContain("major");
    expect(updateProblem({ name: "a", version: "0.3.0", type: "version-update:semver-minor" })).toContain("below 1.0");
    expect(updateProblem({ name: "a", version: "v0.3.0", type: "version-update:semver-minor" })).toContain("below 1.0");
    expect(updateProblem({ name: "node", version: "25-slim" })).toContain("didn't say");
  });

  it("merges a patch or minor update with the tested commit, once", async () => {
    const { w, merger } = deps();
    w.commits = [depCommit({ message: message(["vite", "7.1.2", "patch"], ["actions/checkout", "4.3.0", "minor"]) })];
    w.files.push({ name: ".github/workflows/ci.yml", status: "modified" });
    await merger.round();
    expect(w.merges).toEqual([`9 ${HEAD}`]);
    expect(w.audit).toEqual([`dependabot merge bot: merged Dependabot PR automatically o/r#9 (vite 7.1.2, actions/checkout 4.3.0; tested commit aaaaaaa, on main as ddddddd)`]);
    expect(w.notes).toBe(0);
  });

  it("is off without config and for other repositories, and ignores other authors' PRs", async () => {
    for (const config of [undefined, { login: DEPS, repos: {} }, { login: DEPS, repos: { "o/other": "ci / result" } }] as (DepsConfig | undefined)[]) {
      const { w, merger, why } = deps();
      w.config = config;
      await merger.round();
      expect(w.merges, JSON.stringify(config)).toEqual([]);
      expect(why()).toBeUndefined();
    }
    const { w, merger } = deps();
    w.list = [{ number: 9, author: AGENT }];
    await merger.round();
    expect(w.merges).toEqual([]);
  });

  it("leaves majors, 0.x minors, Docker images and unlisted updates to the user, and says why once", async () => {
    const cases: [string, Partial<PullCommit>][] = [
      ["major update", { message: message(["vite", "8.0.0", "major"]) }],
      ["below 1.0", { message: message(["vite", "7.1.2", "patch"], ["tiny", "0.4.0", "minor"]) }],
      ["didn't say", { message: "Bump library/node from 24-slim to 25-slim\n\n---\nupdated-dependencies:\n- dependency-name: library/node\n  dependency-version: 25-slim\n  dependency-type: direct:production\n...\n" }],
      ["doesn't list", { message: "Bump vite" }],
    ];
    for (const [text, over] of cases) {
      const { w, merger, why } = deps();
      w.commits = [depCommit(over)];
      await merger.round();
      await merger.round();
      expect(w.merges, text).toEqual([]);
      expect(why(), text).toMatchObject({ needsUser: true, why: expect.stringContaining(text) });
      expect([w.audit.length, w.notes], text).toEqual([1, 1]);
    }
  });

  it("only merges changes to package and workflow files", async () => {
    const bad: PullFile[][] = [
      [{ name: "control/Containerfile", status: "modified" }], [{ name: "gateway/gateway.py", status: "modified" }],
      [{ name: "package.json", status: "added" }], [{ name: "package.json", status: "renamed" }], [{ name: ".github/CODEOWNERS", status: "modified" }],
      [{ name: ".github/dependabot.yml", status: "modified" }], [{ name: "notpackage.json", status: "modified" }], [],
    ];
    for (const files of bad) {
      const { w, merger, why } = deps();
      w.files = files;
      await merger.round();
      expect(w.merges, JSON.stringify(files)).toEqual([]);
      expect(why()?.needsUser, JSON.stringify(files)).toBe(true);
    }
  });

  it("never merges a PR that isn't Dependabot's own, or a commit someone else made", async () => {
    const pulls: Partial<MergePull>[] = [{ author: AGENT }, { headRepo: "evil/r" }, { headRepo: undefined }, { branch: "wb/x" }, { base: "dev" }, { draft: true }];
    for (const over of pulls) {
      const { w, merger } = deps();
      Object.assign(w.pull, over);
      await merger.round();
      expect(w.merges, JSON.stringify(over)).toEqual([]);
    }
    const commits: PullCommit[][] = [
      [depCommit({ verified: false })], [depCommit({ committer: "someone" })], [depCommit({ author: AGENT })],
      [depCommit({ sha: sha("1") }), depCommit({ author: AGENT, message: "fix" })],
      // An update with main that isn't ours, or whose other parent isn't on main.
      [depCommit({ sha: sha("1") }), depCommit({ author: "other[bot]", parents: [sha("1"), sha("7")], message: "Merge" })],
      [depCommit({ sha: sha("1") }), depCommit({ author: DEPS, parents: [sha("2"), sha("7")], message: "Merge" })],
      [depCommit({ author: DEPS, parents: [sha("2"), sha("7")], message: "Merge" })],
    ];
    for (const list of commits) {
      const { w, merger, why } = deps();
      w.commits = list;
      await merger.round();
      expect(w.merges, JSON.stringify(list)).toEqual([]);
      expect(why()?.needsUser).toBe(true);
    }
    const { w, merger } = deps();
    w.commits = [depCommit({ sha: sha("1") }), depCommit({ author: DEPS, parents: [sha("1"), sha("7")], message: "Merge" })];
    w.parentAhead = 1;
    await merger.round();
    expect(w.merges).toEqual([]);
  });

  it("updates with main, and merges after GitHub's update for it", async () => {
    const { w, merger, why } = deps();
    w.behind = 1;
    await merger.round();
    expect([w.updates, w.merges]).toEqual([[`9 ${HEAD}`], []]);
    await merger.round();
    expect(w.updates).toHaveLength(1); // waits for it
    expect(why()?.why).toContain("Updating");
    w.behind = 0;
    w.pull.head = UPDATED;
    w.commits = [depCommit({ sha: sha("1") }), depCommit({ sha: UPDATED, author: DEPS, parents: [sha("1"), sha("7")], message: "Merge main" })];
    await merger.round();
    expect(w.merges).toEqual([`9 ${UPDATED}`]);
  });

  it("waits for checks, conflicts and main, and asks when CI fails or too much is unreleased", async () => {
    const waits: [string, (w: ReturnType<typeof deps>["w"]) => void, boolean][] = [
      ["Waiting for ci / result.", (w) => { w.checks[HEAD] = "pending"; }, false],
      ["to start", (w) => { delete w.checks[HEAD]; }, false],
      ["conflicts", (w) => { w.pull.mergeable = false; }, false],
      ["check for conflicts", (w) => { w.pull.mergeable = undefined; }, false],
      ["changed while", (w) => { w.pull.head = UPDATED; }, false],
      ["ci / result failed", (w) => { w.checks[HEAD] = "failure"; }, true],
      ["fails on o/r's main", (w) => { w.checks[MAIN] = "failure"; }, true],
      ["waiting for a release", (w) => { w.unreleased = MAX_UNRELEASED; }, true],
      ["no approved release", (w) => { w.released = undefined; }, true],
    ];
    for (const [text, change, user] of waits) {
      const { w, merger, why } = deps();
      change(w);
      await merger.round();
      expect(w.merges, text).toEqual([]);
      expect(why(), text).toMatchObject({ needsUser: user, why: expect.stringContaining(text) });
    }
  });

  it("waits a while after GitHub refuses, and stops at once when it's turned off", async () => {
    const { w, merger, why } = deps();
    w.mergeError = new CommandError("GitHub 405: protected branch", 405);
    await merger.round();
    expect(why()).toMatchObject({ needsUser: true, why: expect.stringContaining("GitHub refused") });
    await merger.round();
    expect(w.merges).toHaveLength(1);
    w.now += 6 * 60_000;
    w.mergeError = undefined;
    w.config = undefined;
    await merger.round();
    expect(w.merges).toHaveLength(1);
    w.config = { login: DEPS, repos: { "o/r": "ci / result" } };
    await merger.round();
    expect(w.merges).toHaveLength(2);
  });
});
