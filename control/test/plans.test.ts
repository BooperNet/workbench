import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { PlanData, PlanIssueData } from "../src/server/plan-github.ts";
import { Plans, type PlanDeps, type RunInfo, type StartInput } from "../src/server/plans.ts";
import { contentHash, contentOf, DEFAULT_QUOTA, type Reading } from "../src/server/schedule.ts";

const T0 = Date.parse("2026-11-29T12:00:00Z");
const ME = "bjornarfl";
const A = "O/r#1", B = "O/r#2";

const issue = (n: number, over: Partial<PlanIssueData> = {}): PlanIssueData => ({
  ref: `O/r#${n}`, id: `I_${n}`, databaseId: n, repo: "O/r", number: n, title: `T${n}`, body: "B", blockedBy: [], complete: true,
  priority: "P1", estimate: 5000, position: n, author: ME, created: "", ...over,
});

function setup(dir = mkdtempSync(join(tmpdir(), "wbs-"))) {
  const w = {
    dir, now: T0, issues: [issue(1), issue(2)], open: true, readError: "", reads: 0,
    runs: [] as RunInfo[], available: true, started: [] as StartInput[], startError: "", audit: [] as string[],
    used: 0.1, readAt: T0 as number | undefined, checks: 0, checkError: "",
    onRead: undefined as (() => void) | undefined, onStart: undefined as (() => void) | undefined,
  };
  const deps: PlanDeps = {
    userLogin: ME,
    github: {
      readPlan: async (id): Promise<PlanData> => {
        w.reads++;
        w.onRead?.();
        if (w.readError) throw new Error(w.readError);
        return structuredClone({
          parent: { id, repo: "O/r", number: 100, title: "Plan", body: "", open: w.open },
          project: { id: "PVT", number: 1, title: "Board", url: "" }, issues: w.issues, itemOrder: [],
        });
      },
    },
    runs: () => w.runs,
    available: async () => w.available,
    start: async (input) => {
      w.started.push(input);
      w.onStart?.();
      if (w.startError) throw new Error(w.startError);
      const id = `run-${w.started.length}`;
      w.runs.push({ id, plan: input.plan, repo: input.repo, issue: input.number, started: new Date(w.now).toISOString(), status: "running", outputTokens: 0, rounds: 1 });
      return { id };
    },
    reading: (): Reading | undefined => {
      if (w.readAt === undefined) return undefined;
      const win = (hours: number, used: number) => ({ used, resetsAt: new Date(T0 + hours * 3_600_000).toISOString(), status: "allowed" });
      return { at: new Date(w.readAt).toISOString(), status: "allowed", windows: { five_hour: win(3, w.used), seven_day: win(100, 0.1) } };
    },
    checkUsage: async () => {
      w.checks++;
      if (w.checkError) throw new Error(w.checkError);
      w.readAt = w.now;
    },
    audit: (action, target, _detail, actor) => { w.audit.push(`${actor}: ${action} ${target}`); },
    now: () => w.now,
  };
  return { w, deps, plans: new Plans(dir, deps) };
}

const NEW = {
  parent: { id: "I_100", repo: "O/r", number: 100 }, projectId: "PVT", workbench: "wb",
  fields: { priority: { id: "p", options: { P0: "a", P1: "b", P2: "c" } }, estimate: { id: "e" } },
  setup: { grants: [], hosts: [], credentials: [] },
};
const hash = (i: PlanIssueData) => contentHash(contentOf(i));

/** A plan that is on, with these issues approved. */
async function ready(...refs: string[]) {
  const s = setup();
  const id = s.plans.add(NEW).id;
  for (const i of s.w.issues) if (refs.includes(i.ref)) await s.plans.approve(id, i.ref, hash(i));
  s.plans.setScheduler(id, "running");
  const outcome = (ref: string) => s.plans.get(id).records[ref]?.attempt?.outcome;
  const end = (status: RunInfo["status"], outputTokens = 1000, n = s.w.runs.length - 1) => { Object.assign(s.w.runs[n]!, { status, outputTokens }); };
  return { ...s, id, outcome, end };
}

describe("approving", () => {
  it("approves only the version the user saw", async () => {
    const { w, plans } = setup();
    const { id } = plans.add(NEW);
    const seen = hash(w.issues[0]!);
    w.issues[0]!.body = "Edited by an agent";
    await expect(plans.approve(id, A, seen)).rejects.toMatchObject({ status: 409 });
    w.issues[0]!.complete = false;
    await expect(plans.approve(id, A, hash(w.issues[0]!))).rejects.toThrow("only part");
    await expect(plans.approve(id, "O/r#99", seen)).rejects.toThrow("isn't in this plan");
    expect(plans.get(id).records).toEqual({});
  });
});

describe("forgetting an issue", () => {
  it("is refused while it's active, and never makes it run again by itself", async () => {
    const { w, plans, id, outcome, end } = await ready(A);
    await plans.schedule();
    expect(() => plans.forget(id, A)).toThrow("hasn't ended");
    end("blocked");
    expect(() => plans.forget(id, A)).toThrow("hasn't ended");
    end("pr-opened");
    plans.sync();
    const at = plans.get(id).records[A]!.attempt!.at;
    plans.setMerge(id, A, at, { merging: "a".repeat(40) });
    expect(() => plans.forget(id, A)).toThrow("being merged");
    plans.setMerge(id, A, at, { merging: undefined });
    plans.forget(id, A);
    expect(plans.get(id).records[A]).toBeUndefined();
    plans.forget(id, A); // nothing left to do
    await plans.approve(id, A, hash(w.issues[0]!));
    await plans.schedule();
    expect([outcome(A), w.started.length]).toEqual(["review", 1]);
  });
});

describe("scheduling", () => {
  it("starts one approved issue at a time, with the approved text", async () => {
    const { w, plans, id, outcome, end } = await ready(A, B);
    await plans.schedule();
    await plans.schedule();
    expect(w.started).toEqual([{ plan: id, workbench: "wb", repo: "O/r", number: 1, estimate: 5000, startedBy: "scheduler",
      content: { title: "T1", body: "B", blockedBy: [], estimate: 5000 } }]);
    expect(outcome(A)).toBe("running");
    end("pr-opened");
    await plans.schedule();
    expect(outcome(A)).toBe("review");
    expect(w.started.map((s) => s.number)).toEqual([1, 2]);
    end("done");
    for (let i = 0; i < 3; i++) await plans.schedule();
    expect(w.started).toHaveLength(2); // never again by itself
  });

  it("does nothing for new, paused or unapproved plans, closed parents, or busy workbenches", async () => {
    const { w, plans } = setup();
    const { id } = plans.add(NEW);
    await plans.approve(id, A, hash(w.issues[0]!));
    await plans.schedule(); // new plans are paused
    plans.setScheduler(id, "running");
    w.available = false;
    await plans.schedule();
    w.available = true;
    w.open = false;
    w.now += 60_000;
    await plans.schedule();
    expect(w.started).toEqual([]);
    expect((await ready()).w.started).toEqual([]);
  });

  it("reads paused plans too, about once a minute, without running them", async () => {
    const { w, plans } = setup();
    const { id } = plans.add(NEW);
    for (let i = 0; i < 12; i++) { await plans.schedule(); w.now += 5000; }
    expect(w.reads).toBe(1);
    await plans.schedule();
    expect(w.reads).toBe(2);
    expect(plans.cached(id)!.data!.issues).toHaveLength(2);
    expect([w.started.length, w.checks]).toEqual([0, 0]);
  });

  it("reads the plan again just before starting, and stops if anything changed", async () => {
    for (const change of [{ body: "Edited" }, { closed: { reason: "COMPLETED", by: ME } }, { estimate: 9000 }, { blockedBy: [{ ref: "O/r#9" }] }]) {
      const { w, plans, id, outcome } = await ready(A);
      await plans.read(id); // what it picks from
      w.onRead = () => Object.assign(w.issues[0]!, change);
      await plans.schedule();
      expect(w.started, JSON.stringify(change)).toEqual([]);
      expect(outcome(A)).toBeUndefined();
    }
  });

  it("respects a pause made while it was checking", async () => {
    const { w, plans, id } = await ready(A);
    await plans.read(id);
    w.onRead = () => plans.setScheduler(id, "paused");
    await plans.schedule();
    expect(w.started).toEqual([]);
  });

  it("never schedules from old data when GitHub fails", async () => {
    const { w, plans, id } = await ready(A);
    w.readError = "GitHub is down";
    w.now += 60_000;
    w.readAt = w.now;
    await plans.schedule();
    expect(w.started).toEqual([]);
    expect(plans.cached(id)).toMatchObject({ error: "GitHub is down", data: { issues: [{}, {}] } });
  });

  it("pauses the plan when a run can't be started, instead of trying the next issue", async () => {
    const { w, plans, id, outcome } = await ready(A, B);
    w.startError = "gateway is not listening";
    await plans.schedule();
    w.startError = "";
    await plans.schedule();
    expect(w.started).toHaveLength(1);
    expect(outcome(A)).toBe("failed");
    expect(plans.get(id)).toMatchObject({ scheduler: "paused", note: expect.stringContaining("gateway is not listening") });
  });
});

describe("crashes", () => {
  it("saves the attempt before starting, and never repeats it after a restart", async () => {
    const { w, plans, id } = await ready(A);
    let onDisk: string | undefined;
    w.onStart = () => { onDisk = JSON.parse(readFileSync(join(w.dir, "plans.json"), "utf8")).plans[0].records[A].attempt.outcome; };
    w.startError = "killed";
    await plans.schedule();
    expect(onDisk).toBe("starting");

    // As if the server had stopped right there.
    const file = join(w.dir, "plans.json");
    const saved = JSON.parse(readFileSync(file, "utf8"));
    saved.plans[0].scheduler = "running";
    saved.plans[0].records[A].attempt = { ...saved.plans[0].records[A].attempt, outcome: "starting", error: undefined };
    const restart = () => { writeFileSync(file, JSON.stringify(saved)); return setup(w.dir); };

    const lost = restart();
    await lost.plans.schedule();
    expect(lost.plans.get(id).records[A]!.attempt!.outcome).toBe("starting");
    lost.w.now += 6 * 60_000;
    await lost.plans.schedule();
    expect(lost.plans.get(id).records[A]!.attempt).toMatchObject({ outcome: "failed", error: "starting it was interrupted" });
    expect(lost.w.started).toEqual([]);

    const found = restart();
    const run = { id: "run-x", plan: id, repo: "O/r", issue: 1, started: new Date(T0).toISOString(), status: "running" as const, outputTokens: 0, rounds: 1 };
    found.w.runs = [{ ...run, id: "other-plan", plan: "pl-ffffffff" }, { ...run, id: "older", started: new Date(T0 - 60_000).toISOString() }, run];
    await found.plans.schedule();
    expect(found.plans.get(id).records[A]!.attempt).toMatchObject({ outcome: "running", runId: "run-x" });
    expect(found.w.started).toEqual([]);
  });

  it("keeps a run that started although starting it reported an error", async () => {
    const { w, plans, id, outcome } = await ready(A);
    w.onStart = () => { w.runs.push({ id: "run-late", plan: id, repo: "O/r", issue: 1, started: new Date(w.now).toISOString(), status: "running", outputTokens: 0, rounds: 1 }); };
    w.startError = "timed out";
    await plans.schedule();
    expect(outcome(A)).toBe("running");
    expect(plans.get(id)).toMatchObject({ scheduler: "running" });
    expect(plans.get(id).note).toBeUndefined();
  });

  it("doesn't let a run whose record is gone block the queue", async () => {
    for (const status of ["running", "blocked"] as const) {
      const { w, plans, id, outcome, end } = await ready(A, B);
      await plans.schedule();
      end(status);
      await plans.schedule();
      w.runs = []; // its workbench was destroyed
      plans.unlink(id);
      plans.sync();
      expect(outcome(A), status).toBe(status);
      w.now += 6 * 60_000;
      plans.sync();
      expect(plans.get(id).records[A]!.attempt).toMatchObject({ outcome: "failed", error: "its run record is gone" });
      expect(plans.get(id)).toMatchObject({ workbench: "", scheduler: "paused", note: expect.stringContaining("no longer linked") });
    }
  });

  it("refuses to start with a broken plans.json, and leaves it alone", () => {
    const { w, deps, plans } = setup();
    plans.add(NEW);
    const file = join(w.dir, "plans.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    for (const bad of ["{broken", "{}", "null", '{"version":2,"plans":[],"history":[],"quota":{}}']) {
      writeFileSync(file, bad);
      expect(() => new Plans(w.dir, deps), bad).toThrow("can't be read");
      expect(readFileSync(file, "utf8")).toBe(bad);
    }
  });
});

describe("usage", () => {
  it("checks only when a run is ready and the reading is old", async () => {
    const idle = await ready();
    idle.w.readAt = undefined;
    await idle.plans.schedule();
    expect(idle.w.checks).toBe(0);
    const { w, plans } = await ready(A);
    await plans.schedule();
    expect([w.checks, w.started.length]).toEqual([0, 1]);
    const old = await ready(A);
    old.w.now += 11 * 60_000;
    await old.plans.schedule();
    expect([old.w.checks, old.w.started.length]).toEqual([1, 1]);
  });

  it("starts nothing when the check fails, and doesn't keep trying", async () => {
    const { w, plans } = await ready(A);
    w.readAt = undefined;
    w.checkError = "no usable reading";
    for (let i = 0; i < 5; i++) { await plans.schedule(); w.now += 60_000; }
    expect([w.checks, w.started.length]).toEqual([1, 0]);
    expect(plans.holding).toContain("no usable reading");
    w.now += 6 * 60_000;
    await plans.schedule();
    expect(w.checks).toBe(2);
  });

  it("stops when there isn't enough left, and checks at most hourly until the reset", async () => {
    const { w, plans } = await ready(A, B);
    w.used = 0.69;
    for (let t = 0; t < 180; t++) { await plans.schedule(); w.now += 60_000; }
    expect(w.started).toEqual([]);
    expect(w.checks).toBeLessThanOrEqual(3);
    expect(w.checks).toBeGreaterThan(0);
  });

  it("lets a run go over its estimate, then pauses the plan", async () => {
    const { w, plans, id, outcome, end } = await ready(A, B);
    await plans.schedule();
    end("pr-opened", 5001);
    await plans.schedule();
    expect(outcome(A)).toBe("review");
    expect(plans.get(id)).toMatchObject({ scheduler: "paused", note: expect.stringContaining("5001") });
    expect(w.started).toHaveLength(1);
    expect(w.audit).toContain("scheduler: paused plan Plan");
    // Turning it back on is the user's decision; the same run doesn't pause it again.
    plans.setScheduler(id, "running");
    await plans.schedule();
    expect(w.started).toHaveLength(2);
  });

  it("counts a run that was sent back once, and pauses for it once", async () => {
    const { w, plans, id, end } = await ready(A);
    const history = () => JSON.parse(readFileSync(join(w.dir, "plans.json"), "utf8")).history;
    await plans.schedule();
    end("pr-opened", 6000);
    await plans.schedule();
    expect(plans.get(id).scheduler).toBe("paused");
    plans.setScheduler(id, "running");
    end("running", 6000);
    await plans.schedule();
    end("pr-opened", 7000);
    await plans.schedule();
    expect(history()).toEqual([{ estimate: 5000, actual: 6000 }]);
    expect(plans.get(id)).toMatchObject({ scheduler: "running", records: { [A]: { attempt: { actual: 7000 } } } });
  });

  it("isn't held up, or made to check usage, by an issue that can never fit", async () => {
    const s = setup();
    s.w.issues[0]!.estimate = 150_000;
    const { id } = s.plans.add(NEW);
    await s.plans.approve(id, A, hash(s.w.issues[0]!));
    s.plans.setScheduler(id, "running");
    s.w.readAt = undefined;
    await s.plans.schedule();
    expect([s.w.checks, s.w.started.length]).toEqual([0, 0]);
    await s.plans.approve(id, B, hash(s.w.issues[1]!));
    await s.plans.schedule();
    expect(s.w.started.map((x) => x.number)).toEqual([2]);
  });

  it("validates settings", () => {
    const { plans } = setup();
    for (const bad of [-1, 101, Number.NaN]) {
      expect(() => plans.setQuota({ ...DEFAULT_QUOTA, reservePct: { five_hour: bad, seven_day: 20 } })).toThrow("reserve");
    }
    expect(() => plans.setQuota({ ...DEFAULT_QUOTA, tokensPerPct: { five_hour: 0, seven_day: 1 } })).toThrow("tokens");
    expect(plans.quota()).toEqual(DEFAULT_QUOTA);
  });
});

describe("run now", () => {
  it("never touches a record that isn't an issue's own", async () => {
    const { plans, id } = await ready(A);
    const start = (plans as unknown as { startRun(id: string, ref: string, by: string): Promise<unknown> }).startRun.bind(plans);
    for (const ref of ["__proto__", "constructor", "O/r#1/../x", "O/r"]) {
      await expect(start(id, ref, "user")).rejects.toThrow("no such issue");
    }
    await expect(plans.runNow(id, "__proto__")).rejects.toThrow("approve the issue first");
    expect(Object.prototype).not.toHaveProperty("attempt");
  });

  it("runs only approved versions, and is the only way to run again", async () => {
    const { w, plans, id, end } = await ready(A);
    await expect(plans.runNow(id, B)).rejects.toThrow("approve the issue first");
    w.issues[0]!.body = "Edited since";
    await plans.runNow(id, A);
    expect(w.started[0]).toMatchObject({ startedBy: "user", content: { body: "B" } });
    await expect(plans.runNow(id, A)).rejects.toThrow("already in progress");
    end("blocked");
    await expect(plans.runNow(id, A)).rejects.toThrow("waiting for you");
    end("failed");
    await plans.runNow(id, A);
    expect(w.started).toHaveLength(2);
    end("done");
    w.issues[0]!.closed = { reason: "COMPLETED", by: ME };
    await expect(plans.runNow(id, A)).rejects.toThrow("closed");
  });

  it("can't race the scheduler or itself", async () => {
    const { w, plans, id } = await ready(A, B);
    const results = await Promise.allSettled([plans.schedule(), plans.runNow(id, B), plans.runNow(id, A)]);
    expect(w.started).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected").length).toBeGreaterThan(0);
  });
});

describe("removing and moving", () => {
  const second = { ...NEW, parent: { ...NEW.parent, id: "I_200" }, workbench: "wb2" };

  it("never runs an issue again because its plan was removed or it moved", async () => {
    for (const removed of [true, false]) {
      const { w, deps, plans, id, end } = await ready(A);
      await plans.schedule();
      end("pr-opened");
      plans.sync();
      if (removed) plans.remove(id);
      const other = plans.add(second).id;
      await plans.approve(other, A, hash(w.issues[0]!));
      plans.setScheduler(other, "running");
      await plans.schedule();
      expect(w.started, String(removed)).toHaveLength(1);
      expect(plans.get(other).records[A]!.attempt).toMatchObject({ outcome: "review", runId: "run-1" });
      // Also after a restart, with the issue's name in other letter case.
      const again = new Plans(w.dir, deps);
      const third = again.add({ ...second, parent: { ...NEW.parent, id: "I_300" }, workbench: "" }).id;
      again.saveApproved(third, "o/R#1", { title: "", body: "", blockedBy: [], estimate: 1 });
      expect(again.get(third).records["o/R#1"]!.attempt!.outcome).toBe("review");
    }
  });

  it("can't remove a plan with a run that hasn't ended", async () => {
    const { plans, id, end } = await ready(A);
    await plans.schedule();
    expect(() => plans.remove(id)).toThrow("hasn't ended");
    end("blocked");
    expect(() => plans.remove(id)).toThrow("hasn't ended");
    end("failed");
    plans.remove(id);
    expect(plans.list()).toEqual([]);
    expect(plans.add(NEW).workbench).toBe("wb"); // both links are free again
  });

  it("lets an issue that left its plan be run on its own", async () => {
    const { w, plans, id } = await ready(A);
    expect(plans.planOf("o/R", 1)?.id).toBe(id);
    w.issues.shift();
    await plans.read(id);
    expect(plans.planOf("O/r", 1)).toBeUndefined();
  });
});

describe("links", () => {
  it("keeps each parent issue and workbench in one plan", () => {
    const { plans } = setup();
    const a = plans.add(NEW);
    const other = { ...NEW, parent: { ...NEW.parent, id: "I_200" } };
    expect(() => plans.add({ ...NEW, workbench: "wb2" })).toThrow("already a plan");
    expect(() => plans.add(other)).toThrow("already linked");
    const b = plans.add({ ...other, workbench: "" });
    expect(() => plans.link(b.id, "wb")).toThrow("already linked");
    expect(() => plans.setScheduler(b.id, "running")).toThrow("link a headless workbench");
    plans.link(a.id, "wb");
    expect(a.id).toMatch(/^pl-[0-9a-f]{8}$/);
  });
});
