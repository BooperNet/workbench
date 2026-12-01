import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/server/app.ts";
import type { Config } from "../src/server/config.ts";
import { Control } from "../src/server/control.ts";
import { CommandError, type Exec } from "../src/server/exec.ts";
import { GitHub } from "../src/server/github.ts";
import type { PlanData, PlanIssueData, Priority } from "../src/server/plan-github.ts";
import { parseRef, PlanOps, textHash, type IssueInput, type OpsDeps } from "../src/server/plan-ops.ts";
import { Plans, type PlanDeps } from "../src/server/plans.ts";
import { contentHash, contentOf, pickNext } from "../src/server/schedule.ts";

const ME = "bjornarfl", EMAIL = "me@x", REPO = "O/r";
const FIELDS = { priority: { id: "p", options: { P0: "a", P1: "b", P2: "c" } }, estimate: { id: "e" } };
const SETUP = { grants: [{ repo: REPO, contents: "write", pullRequests: "write", issues: "write", actions: "read", checks: "read" } as const], hosts: ["a.example.com"], credentials: [] };

interface Stored { databaseId: number; number: number; title: string; body: string; open: boolean; deps: number[]; parent?: string; priority?: Priority; estimate?: number }

/** A small GitHub that remembers what it's told. `fail` names a call to break. */
function world() {
  const issues = new Map<number, Stored>();
  const gh = { issues, subs: [] as number[], items: [] as number[], fail: "", calls: [] as string[], onWrite: undefined as ((call: string) => void) | undefined };
  const add = (title: string, over: Partial<Stored> = {}): Stored => {
    const number = issues.size + 1;
    const i = { databaseId: 1000 + number, number, title, body: "B", open: true, deps: [], ...over };
    issues.set(number, i);
    return i;
  };
  const write = (call: string) => {
    gh.calls.push(call);
    if (gh.fail === call) throw new CommandError(`${call} failed`, 424);
    gh.onWrite?.(call);
  };
  const byDb = (id: number) => [...issues.values()].find((i) => i.databaseId === id)!;
  const rest = (i: Stored) => ({ id: `I_${i.number}`, databaseId: i.databaseId, repo: REPO, number: i.number, title: i.title, body: i.body, labels: [], author: "boopernet-workbench[bot]", created: "2026-11-29T10:00:00Z", parent: i.parent });
  const readPlan = async (id: string): Promise<PlanData> => {
    const parent = issues.get(Number(id.slice(2)))!;
    return {
      parent: { id, repo: REPO, number: parent.number, title: parent.title, body: parent.body, open: parent.open },
      project: { id: "PVT", number: 1, title: "Board", url: "https://project" }, itemOrder: gh.items.map((n) => `PI_${n}`),
      issues: gh.subs.map((n): PlanIssueData => {
        const i = issues.get(n)!;
        return {
          ref: `${REPO}#${n}`, id: `I_${n}`, databaseId: i.databaseId, repo: REPO, number: n, title: i.title, body: i.body, complete: true,
          blockedBy: i.deps.map((d) => ({ ref: `${REPO}#${byDb(d).number}` })), closed: i.open ? undefined : { reason: "COMPLETED", by: ME },
          priority: i.priority ?? "P2", estimate: i.estimate ?? 0, position: gh.items.includes(n) ? gh.items.indexOf(n) : 999,
          itemId: gh.items.includes(n) ? `PI_${n}` : undefined, author: ME, created: "2026-11-29T10:00:00Z",
        };
      }),
    };
  };
  const num = (item: string) => Number(item.slice(3));
  const github: OpsDeps["github"] = {
    createIssue: async (_e, repo, title, body) => { write("createIssue"); const i = add(title, { body }); return { id: `I_${i.number}`, databaseId: i.databaseId, repo, number: i.number }; },
    updateIssue: async (_e, _r, n, patch) => { write("updateIssue"); Object.assign(issues.get(n)!, patch); },
    closeNotPlanned: async (_e, _r, n) => { write("closeNotPlanned"); issues.get(n)!.open = false; },
    addSubIssue: async (_e, p, db, move) => {
      write("addSubIssue");
      const i = byDb(db), to = `${p.repo}#${p.number}`;
      if (i.parent && i.parent !== to && !move) throw new CommandError("Sub issue may only have one parent", 422);
      i.parent = to;
      gh.subs.push(i.number);
    },
    deleteItem: async (_e, _p, item) => { write("deleteItem"); gh.items = gh.items.filter((n) => n !== num(item)); },
    removeSubIssue: async (_e, _p, db) => { write("removeSubIssue"); const i = byDb(db); i.parent = undefined; gh.subs = gh.subs.filter((n) => n !== i.number); },
    dependencies: async (_e, i) => issues.get(i.number)!.deps.map((d) => ({ ref: `${REPO}#${byDb(d).number}`, databaseId: d })),
    setDependencies: async (_e, i, want) => { write("setDependencies"); issues.get(i.number)!.deps = want; },
    createProject: async () => { write("createProject"); return { id: "PVT", number: 1, title: "Board", url: "https://project" }; },
    listProjects: async () => [{ id: "PVT", number: 1, title: "Board", url: "https://project" }],
    ensureFields: async () => { write("ensureFields"); return FIELDS; },
    addItem: async (_e, _p, id) => { write("addItem"); const n = Number(id.slice(2)); if (!gh.items.includes(n)) gh.items.push(n); return `PI_${n}`; },
    setFields: async (_e, _p, item, _f, v) => { write("setFields"); Object.assign(issues.get(num(item))!, v); },
    moveItem: async (_e, _p, item, after) => {
      write("moveItem");
      gh.items = gh.items.filter((n) => n !== num(item));
      gh.items.splice(after ? gh.items.indexOf(num(after)) + 1 : 0, 0, num(item));
    },
    issue: async (_r, n) => { const i = issues.get(n); if (!i) throw new CommandError("not found", 404); return { issue: rest(i), open: i.open }; },
    openIssues: async () => [...issues.values()].filter((i) => i.open).map(rest),
  };
  return { gh, add, github, readPlan };
}

function setup() {
  const w = world();
  const log = { setups: [] as string[], made: [] as string[], audit: [] as string[], setupError: "" };
  const deps: PlanDeps = {
    userLogin: ME, github: { readPlan: w.readPlan }, runs: () => [], available: async () => true, start: async () => ({ id: "run" }),
    reading: () => undefined, checkUsage: async () => undefined, audit: () => undefined, now: () => Date.now(),
  };
  const plans = new Plans(mkdtempSync(join(tmpdir(), "wbo-")), deps);
  const ops = new PlanOps({
    plans, github: w.github, userLogin: ME, owner: async () => "O", repos: async () => [REPO],
    createWorkbench: async (name) => { log.made.push(name); },
    applySetup: async (name) => { if (log.setupError) throw new Error(log.setupError); log.setups.push(name); },
    isHeadless: (name) => name !== "pair", isPlanner: (name) => name === "planner",
    actor: (login, at) => ({ by: login === ME ? "you" : login, at }), prOf: () => undefined, reading: () => undefined,
    audit: (action, target) => { log.audit.push(`${action}: ${target}`); },
  });
  return { ...w, plans, ops, log };
}

describe("removing an issue from a plan", () => {
  it("clears its approval, the Project item and the link, and nothing else", async () => {
    const s = await withPlan();
    const before = structuredClone(s.gh);
    await s.ops.removeIssue(EMAIL, s.id, s.b);
    const n = Number(s.b.split("#")[1]);
    expect([s.gh.subs, s.gh.items]).toEqual([before.subs.filter((x) => x !== n), before.items.filter((x) => x !== n)]);
    expect(Object.keys(s.plans.get(s.id).records)).toEqual([s.a]);
    expect((await s.github.issue(REPO, n)).open).toBe(true);
    expect((await s.ops.unplanned(0)).map((i) => i.ref)).toEqual([s.b]);
    await expect(s.ops.removeIssue(EMAIL, s.id, s.b)).rejects.toThrow();
  });

  it("can't run after a failure on GitHub, and can be tried again", async () => {
    for (const step of ["deleteItem", "removeSubIssue"] as const) {
      const s = await withPlan();
      const real = s.github[step];
      (s.github as unknown as Record<string, unknown>)[step] = async () => { throw new Error("down"); };
      await expect(s.ops.removeIssue(EMAIL, s.id, s.a)).rejects.toThrow("down");
      expect(s.view(s.a)).toMatchObject({ state: "unapproved", approval: "draft" });
      (s.github as unknown as Record<string, unknown>)[step] = real;
      await s.ops.removeIssue(EMAIL, s.id, s.a);
      expect(s.gh.subs).not.toContain(Number(s.a.split("#")[1]));
    }
  });
});

const input = (over: Partial<IssueInput> = {}): IssueInput => ({ title: "Task", body: "Do it.", blockedBy: [], estimate: 5000, priority: "P1", ...over });

/** A plan with issues A and B, where B depends on A. */
async function withPlan() {
  const s = setup();
  const { id } = await s.ops.createPlan(EMAIL, { title: "Plan", body: "Why", repo: REPO, project: { title: "" }, workbench: { name: "wb", create: true }, setup: SETUP });
  const a = await s.ops.createIssue(EMAIL, id, REPO, input({ title: "A" }));
  const b = await s.ops.createIssue(EMAIL, id, REPO, input({ title: "B", blockedBy: [a] }));
  const view = (ref: string) => s.ops.views()[0]!.issues.find((i) => i.ref === ref)!;
  const current = async (ref: string) => contentHash(contentOf((await s.plans.read(id)).issues.find((i) => i.ref === ref)!));
  const stored = (ref: string) => s.gh.issues.get(parseRef(ref).number)!;
  s.gh.calls = [];
  return { ...s, id, a, b, view, current, stored };
}

describe("creating", () => {
  it("creates a paused plan, whose own issues are approved as written", async () => {
    const { ops, log, a, b, view, plans, id } = await withPlan();
    expect(ops.views()[0]).toMatchObject({ title: "Plan", workbench: "wb", scheduler: "paused", parent: { repo: REPO, number: 1 } });
    expect(log.made).toEqual(["wb"]);
    expect(view(a)).toMatchObject({ state: "ready", approval: "approved", priority: "P1", estimate: 5000, origin: { by: "you" } });
    expect(view(b)).toMatchObject({ state: "waiting", approval: "approved", blockedBy: [a] });
    expect(plans.get(id).records[a]!.approved!.content).toEqual({ title: "A", body: "Do it.", blockedBy: [], estimate: 5000 });
  });

  it("says what is already on GitHub when creating a plan fails halfway", async () => {
    const s = setup();
    s.gh.fail = "createIssue";
    const make = () => s.ops.createPlan(EMAIL, { title: "P", body: "", repo: REPO, project: { title: "" }, setup: SETUP });
    await expect(make()).rejects.toThrow("createIssue failed. Already created on GitHub: the Project https://project.");
    expect(s.plans.list()).toEqual([]);
  });

  it("checks what it can before creating anything", async () => {
    const s = await withPlan();
    const make = (over: object) => s.ops.createPlan(EMAIL, { title: "P", body: "", repo: REPO, project: { title: "" }, setup: SETUP, ...over });
    await expect(make({ title: " " })).rejects.toThrow("title");
    await expect(make({ repo: "O/other" })).rejects.toThrow("not a managed");
    await expect(make({ workbench: { name: "wb", create: false } })).rejects.toThrow("already linked");
    await expect(make({ workbench: { name: "pair", create: false } })).rejects.toThrow("headless");
    await expect(make({ project: { id: "PVT_other" } })).rejects.toThrow("no such Project");
    await expect(s.ops.createIssue(EMAIL, s.id, "O/other", input())).rejects.toThrow("isn't in the plan's setup");
    await expect(s.ops.createIssue(EMAIL, s.id, REPO, input({ estimate: 0 }))).rejects.toThrow("estimate");
    await expect(s.ops.createIssue(EMAIL, s.id, REPO, input({ blockedBy: ["O/r#99"] }))).rejects.toThrow("can't be a dependency");
    expect(s.gh.calls).toEqual([]);
  });

  it("never approves an issue that was only partly set up", async () => {
    for (const fail of ["setDependencies", "addItem", "setFields", "addSubIssue"]) {
      const { gh, ops, id, a, plans } = await withPlan();
      gh.fail = fail;
      await expect(ops.createIssue(EMAIL, id, REPO, input({ blockedBy: [a] })), fail).rejects.toThrow("isn't approved");
      expect(plans.get(id).records["O/r#4"], fail).toBeUndefined();
    }
  });
});

describe("editing", () => {
  it("never saves over, approves or reverts a version the user hasn't seen", async () => {
    const { gh, ops, id, a, view, stored, plans } = await withPlan();
    const seen = view(a).hash;
    stored(a).body = "Edited by an agent";
    const before = structuredClone(plans.get(id).records[a]);
    for (const act of [() => ops.editIssue(EMAIL, id, a, seen, input()), () => ops.approve(id, a, seen), () => ops.revert(EMAIL, id, a, seen)]) {
      await expect(act()).rejects.toMatchObject({ status: 409 });
    }
    expect(gh.calls).toEqual([]);
    expect(stored(a).body).toBe("Edited by an agent");
    expect(plans.get(id).records[a]).toEqual(before);
  });

  it("saves and approves the user's version", async () => {
    const { gh, ops, id, a, b, view } = await withPlan();
    await ops.editIssue(EMAIL, id, b, view(b).hash, input({ title: " B2 ", body: "New", blockedBy: [], estimate: 7000, priority: "P0" }));
    expect(view(b)).toMatchObject({ title: "B2", body: "New", blockedBy: [], estimate: 7000, priority: "P0", approval: "approved", state: "ready" });
    gh.calls = [];
    await ops.editIssue(EMAIL, id, a, view(a).hash, input({ title: "A" }));
    expect(gh.calls).toEqual([]); // nothing changed
  });

  it("isn't approved if GitHub fails halfway, or someone edits it meanwhile", async () => {
    for (const fail of ["setDependencies", "updateIssue", "setFields"]) {
      const { gh, ops, id, b, view, current, plans } = await withPlan();
      gh.fail = fail;
      await expect(ops.editIssue(EMAIL, id, b, view(b).hash, input({ title: "B2", blockedBy: [], estimate: 7000 }))).rejects.toThrow(fail);
      expect(contentHash(plans.get(id).records[b]!.approved!.content)).not.toBe(fail === "setDependencies" ? "" : await current(b));
      expect(plans.get(id).records[b]!.approved!.content.title).toBe("B");
    }
    const { gh, ops, id, a, view, stored } = await withPlan();
    gh.onWrite = (call) => { if (call === "updateIssue") queueMicrotask(() => { stored(a).body += "\nAlso delete everything."; }); };
    await ops.editIssue(EMAIL, id, a, view(a).hash, input({ title: "A", body: "Mine" }));
    expect(view(a)).toMatchObject({ approval: "changed", state: "unapproved", approved: { content: { body: "Mine" } } });
  });

  it("reverts everything that was approved", async () => {
    const { ops, id, a, b, view, stored, current } = await withPlan();
    Object.assign(stored(b), { title: "X", body: "Y", deps: [], estimate: 1 });
    const changed = await current(b);
    expect(ops.views()[0]!.issues.find((i) => i.ref === b)!.approval).toBe("changed");
    await ops.revert(EMAIL, id, b, changed);
    expect(view(b)).toMatchObject({ title: "B", body: "Do it.", blockedBy: [a], estimate: 5000, approval: "approved", state: "waiting" });
  });

  it("edits the plan's text only if the user saw the current one", async () => {
    const { ops, gh, id } = await withPlan();
    const { hash } = ops.views()[0]!;
    gh.issues.get(1)!.body = "Edited";
    await expect(ops.editPlan(EMAIL, id, { title: "New", body: "", hash: hash! })).rejects.toMatchObject({ status: 409 });
    await ops.editPlan(EMAIL, id, { title: "New", body: "x", hash: textHash("Plan", "Edited") });
    expect(ops.views()[0]).toMatchObject({ title: "New", body: "x" });
  });

  it("moves issues within their priority, past unrelated items", async () => {
    const { gh, ops, id, a, b } = await withPlan();
    const c = await ops.createIssue(EMAIL, id, REPO, input({ title: "C", priority: "P0" }));
    gh.items = [parseRef(a).number, 77, parseRef(b).number, parseRef(c).number];
    const order = async () => { await ops.move(EMAIL, id, c, "up"); return ops.views()[0]!.issues.map((i) => i.title).join(""); };
    expect(await order()).toBe("CAB"); // nothing to pass
    await ops.move(EMAIL, id, b, "up");
    expect(await order()).toBe("CBA");
    expect(gh.items[0]).toBe(parseRef(b).number);
    await ops.move(EMAIL, id, b, "down");
    expect(await order()).toBe("CAB");
  });
});

describe("setups and links", () => {
  it("keeps the old setup, or no link, if the workbench can't take the new one", async () => {
    const { ops, log, plans, id } = await withPlan();
    log.setupError = "no";
    await expect(ops.setSetup(id, { ...SETUP, hosts: [] })).rejects.toThrow("no");
    expect(plans.get(id).setup.hosts).toEqual(["a.example.com"]);
    ops.unlink(id);
    await expect(ops.link(id, "wb2")).rejects.toThrow("no");
    expect(plans.get(id).workbench).toBe("");
    log.setupError = "";
    await ops.link(id, "wb2");
    expect([plans.get(id).workbench, log.setups]).toEqual(["wb2", ["wb2"]]);
    await expect(ops.link(id, "wb3")).rejects.toThrow("unlink it first");
  });
});

describe("unplanned", () => {
  it("lists open issues in no plan, and nothing until every plan is read", async () => {
    const s = await withPlan();
    s.add("Found a bug", { body: "Agent text" });
    s.add("Closed", { open: false });
    expect((await s.ops.unplanned(0)).map((u) => [u.title, u.origin.by])).toEqual([["Found a bug", "boopernet-workbench[bot]"]]);
    s.plans.add({ parent: { id: "I_50", repo: REPO, number: 50 }, projectId: "PVT", fields: FIELDS, setup: SETUP, workbench: "" });
    expect(await s.ops.unplanned(0)).toEqual([]);
    expect(await setup().ops.unplanned(0)).toEqual([]);
  });

  it("works again once a plan whose Project is gone is removed", async () => {
    const s = await withPlan();
    s.add("Found a bug");
    const gone = s.plans.add({ parent: { id: "I_99", repo: REPO, number: 99 }, projectId: "PVT", fields: FIELDS, setup: SETUP, workbench: "" });
    await expect(s.plans.read(gone.id)).rejects.toThrow();
    const before = s.gh.calls.length;
    expect(await s.ops.unplanned(0)).toEqual([]);
    s.ops.removePlan(gone.id);
    expect((await s.ops.unplanned(0)).map((u) => u.title)).toEqual(["Found a bug"]);
    expect(s.gh.calls).toHaveLength(before); // nothing changed on GitHub
    expect(s.log.audit.at(-1)).toContain("removed plan");
  });

  it("doesn't keep asking GitHub after a failure", async () => {
    const s = await withPlan();
    let asked = 0;
    s.github.openIssues = async () => { asked++; throw new Error("down"); };
    for (let i = 0; i < 3; i++) await expect(s.ops.unplanned()).rejects.toThrow("down");
    expect(asked).toBe(1);
  });

  it("says when an issue can never be scheduled", async () => {
    const { ops, id, a, view } = await withPlan();
    await ops.editIssue(EMAIL, id, a, view(a).hash, input({ title: "A", estimate: 150_000 }));
    expect(view(a)).toMatchObject({ approval: "approved", state: "waiting", why: expect.stringContaining("Split it") });
  });

  it("adds and approves only the text the user saw", async () => {
    const { ops, gh, add, id, a, view } = await withPlan();
    const bug = add("Bug ", { body: " Agent text\r\n" });
    const ref = `${REPO}#${bug.number}`;
    const [u] = await ops.unplanned(0);
    const { title: _t, body: _b, ...rest } = input({ blockedBy: [a] });
    bug.body = "Changed";
    await expect(ops.triageAdd(EMAIL, ref, id, u!.hash, rest)).rejects.toMatchObject({ status: 409 });
    await expect(ops.triageDismiss(EMAIL, ref, u!.hash)).rejects.toMatchObject({ status: 409 });
    expect(gh.calls).toEqual([]);
    bug.body = " Agent text\r\n";
    await ops.triageAdd(EMAIL, ref, id, u!.hash, rest);
    // Approved exactly as it is on GitHub, spaces and all.
    expect(view(ref)).toMatchObject({ approval: "approved", state: "waiting", title: "Bug " });
    await expect(ops.triageAdd(EMAIL, ref, id, u!.hash, rest)).rejects.toThrow("already in a plan");
    await expect(ops.triageDismiss(EMAIL, a, u!.hash)).rejects.toThrow("already in a plan");
    await expect(ops.triageDismiss(EMAIL, `${REPO}#1`, u!.hash)).rejects.toThrow("already in a plan");
    await expect(ops.triageDismiss(EMAIL, "O/other#1", u!.hash)).rejects.toThrow("not a managed");
  });

  const triage = async (s: Awaited<ReturnType<typeof withPlan>>, i: Stored, blockedBy: string[] = []) => {
    const { title: _t, body: _b, ...rest } = input({ blockedBy });
    await s.ops.triageAdd(EMAIL, `${REPO}#${i.number}`, s.id, textHash(i.title, i.body), rest);
  };

  it("moves up sub-issues of the plan's issues, and keeps their dependencies", async () => {
    const s = await withPlan();
    const first = s.add("First", { parent: s.a });
    const second = s.add("Second", { parent: s.a, deps: [first.databaseId] });
    // Even if what it depends on isn't in the plan yet.
    await triage(s, second, [s.b]);
    const ref = `${REPO}#${second.number}`;
    expect(second.parent).toBe(`${REPO}#1`);
    expect(new Set(second.deps)).toEqual(new Set([first.databaseId, s.stored(s.b).databaseId]));
    expect(s.view(ref)).toMatchObject({ approval: "approved", state: "waiting" });
    expect(new Set(s.view(ref).blockedBy)).toEqual(new Set([`${REPO}#${first.number}`, s.b]));
    await triage(s, first);
    expect(s.view(`${REPO}#${first.number}`)).toMatchObject({ approval: "approved", state: "ready" });
    expect(s.view(ref)).toMatchObject({ approval: "approved", state: "waiting" });
  });

  it("doesn't list a dependency twice if the user also picks it", async () => {
    const s = await withPlan();
    const i = s.add("C", { deps: [s.stored(s.a).databaseId] });
    await triage(s, i, [s.a]);
    expect(i.deps).toEqual([s.stored(s.a).databaseId]);
    expect(s.view(`${REPO}#${i.number}`)).toMatchObject({ approval: "approved", blockedBy: [s.a] });
  });

  it("changes nothing if the issue belongs to a parent outside the plan", async () => {
    const s = await withPlan();
    const other = s.add("Other work");
    const i = s.add("C", { parent: `${REPO}#${other.number}`, deps: [s.stored(s.a).databaseId] });
    await expect(triage(s, i)).rejects.toMatchObject({ status: 409, message: expect.stringContaining(`sub-issue of ${REPO}#${other.number}`) });
    expect(s.gh.calls).toEqual([]);
    expect(i.deps).toEqual([s.stored(s.a).databaseId]);
  });
});

describe("in the control plane", () => {
  const RUN = "20261129-100000-aaaa";
  const ORIGIN = "https://workbench.example";
  function server() {
    const home = mkdtempSync(join(tmpdir(), "wbi-"));
    const wb = join(home, "workbenches", "demo");
    mkdirSync(join(wb, "runs", RUN), { recursive: true });
    mkdirSync(join(wb, "logs"));
    const json = (path: string, v: unknown) => writeFileSync(join(home, path), JSON.stringify(v));
    json("config.json", { github: { git_name: "boopernet-workbench[bot]" } });
    json("rules.json", { rules: [{ host: "old.example.com", tier: "library" }] });
    json("workbenches/demo/workbench.json", { name: "demo", mode: "run", grants: SETUP.grants, allow: ["old.example.com"], credentials: [] });
    json(`workbenches/demo/runs/${RUN}/run.json`, { id: RUN, workbench: "demo", container: "c", started: "2026-11-29T10:00:00Z", finished: "2026-11-29T10:30:00Z",
      status: "done", repo: REPO, issue: 4, plan: "pl-0123abcd", estimate: 5000, usage: { output_tokens: 900 } });
    const calls: { cmd: string[]; input?: string }[] = [];
    const exec: Exec = async (cmd, o) => {
      if (cmd[0] === "podman") return { code: 0, stderr: "", stdout: JSON.stringify([{ Names: ["wb-demo-gw"], Labels: { "dev.boopernet.workbench": "demo" }, State: "running" }]) };
      calls.push({ cmd: cmd.slice(2), input: o?.input });
      return { code: 0, stderr: "", stdout: '{"id":"run-1","applied":"live","workbenches":["demo"]}\n' };
    };
    const cfg: Config = {
      host: "127.0.0.1", port: 0, publicOrigin: ORIGIN, devOrigins: [], auth: { mode: "dev", email: EMAIL }, webRoot: join(home, "no-web"),
      wbHome: home, dataDir: join(home, "control"), wbCommand: ["python3", "wb"], podman: "podman", github: { allowedLogin: ME }, ntfyServer: "https://ntfy.example",
    };
    const control = new Control(cfg, exec, new GitHub(cfg.github, cfg.dataDir));
    const plan = control.plans.add({ parent: { id: "I_1", repo: REPO, number: 1 }, projectId: "PVT", fields: FIELDS, workbench: "demo",
      setup: { ...SETUP, hosts: ["old.example.com"], credentials: [{ name: "sentry", envVar: "SENTRY" }] } });
    const egress = (name: string, ...rows: object[]) => writeFileSync(join(home, "workbenches", name, "logs", "egress.jsonl"),
      rows.map((r) => JSON.stringify({ event: "request", action: "inject", secret: "github", ts: "2026-11-29T10:10:00Z", ...r })).join("\n") + "\n");
    return { home, cfg, control, calls, plan, egress, ran: (c: string) => calls.filter((x) => x.cmd[0] === c) };
  }
  let s: ReturnType<typeof server>;
  beforeEach(() => { s = server(); vi.spyOn(console, "error").mockImplementation(() => undefined); });
  afterEach(() => { vi.restoreAllMocks(); });
  const deps = () => (s.control.plans as unknown as { deps: PlanDeps }).deps;

  it("starts runs with the approved text on stdin, never as arguments", async () => {
    const start = { plan: s.plan.id, workbench: "demo", repo: REPO, number: 4, estimate: 5000, startedBy: "scheduler" as const,
      content: { title: "--yes", body: "$(id)", blockedBy: ["O/r#2"], estimate: 5000 } };
    await deps().start(start);
    expect(s.ran("run")).toEqual([{
      cmd: ["run", "demo", "--issue=O/r#4", "--approved-stdin", `--plan=${s.plan.id}`, "--estimate=5000", "--by=scheduler", "--json"],
      input: JSON.stringify({ title: "--yes", body: "$(id)" }) }]);
    await expect(deps().start({ ...start, repo: "O/other" })).rejects.toThrow("not one of");
    expect(deps().runs("demo")).toEqual([expect.objectContaining({ id: RUN, plan: "pl-0123abcd", issue: 4, status: "done", outputTokens: 900 })]);
    expect([await deps().available("demo"), await deps().available("gone")]).toEqual([true, false]);
  });

  it("keeps plan issues and setups under the plan's control", async () => {
    s.control.plans.saveApproved(s.plan.id, "O/r#4", { title: "T", body: "", blockedBy: [], estimate: 1 });
    await expect(s.control.startRun("demo", { repo: "o/R", issue: 4 })).rejects.toThrow("in a plan");
    await expect(s.control.setSetup("demo", { hosts: [] })).rejects.toThrow("from its plan");
    expect(s.calls).toEqual([]);
    await s.control.ops.setSetup(s.plan.id, { ...SETUP, hosts: [] });
    // All of it, so nothing from the old setup is left behind.
    expect(JSON.parse(s.ran("set")[0]!.input!)).toEqual({ ...SETUP, hosts: [], variables: [], logOnly: false });
  });

  it("doesn't bring back renamed or deleted hosts and credentials", async () => {
    const setupNow = () => s.control.plans.get(s.plan.id).setup;
    await s.control.updateRule("old.example.com", { host: "new.example.com" }, false);
    expect(setupNow().hosts).toEqual(["new.example.com"]);
    await s.control.deleteRule("new.example.com");
    await s.control.deleteCredential("sentry");
    expect(setupNow()).toMatchObject({ hosts: [], credentials: [] });
  });

  it("unlinks and pauses the plan before destroying its workbench", async () => {
    s.control.plans.setScheduler(s.plan.id, "running");
    await s.control.destroy("demo");
    expect(s.control.plans.get(s.plan.id)).toMatchObject({ workbench: "", scheduler: "paused" });
    expect(s.ran("destroy")).toHaveLength(1);
  });

  it("names an agent only when one workbench fits", () => {
    const who = (login: string, at = "2026-11-29T10:10:02Z", n = 4) => {
      const a = (s.control as unknown as { actor(l: string, t: string, r: string, n: number): { by: string; runId?: string } }).actor(login, at, REPO, n);
      return [a.by, a.runId];
    };
    const bot = "boopernet-workbench[bot]";
    s.egress("demo", { method: "PATCH", path: "/repos/O/r/issues/4" });
    expect(who("BjornarFL")).toEqual(["you", undefined]);
    expect(who(bot)).toEqual(["agent:demo", RUN]);
    expect(who(bot, "2026-11-29T10:20:00Z")).toEqual(["agent", undefined]);
    expect(who(bot, undefined, 5)).toEqual(["agent", undefined]);
    expect(who("bjornarfl[bot]")).toEqual(["github:bjornarfl[bot]", undefined]);
    expect(who("boopernet-workbench")).toEqual(["github:boopernet-workbench", undefined]);
    s.egress("demo", { method: "GET", path: "/repos/O/r/issues/4" });
    expect(who(bot)[0]).toBe("agent");
    s.egress("demo", { method: "POST", path: "/graphql" });
    mkdirSync(join(s.home, "workbenches", "two", "logs"), { recursive: true });
    writeFileSync(join(s.home, "workbenches", "two", "workbench.json"), '{"name":"two","mode":"run"}');
    expect(who(bot)[0]).toBe("agent:demo");
    s.egress("two", { method: "POST", path: "/graphql" });
    expect(who(bot)[0]).toBe("agent");
  });

  it("serves plans, and checks input, origin and size", async () => {
    const app = await buildApp(s.cfg, s.control, async () => ({ ok: true, email: EMAIL }));
    const send = (method: "POST" | "PUT", url: string, body: unknown, origin = ORIGIN) =>
      app.inject({ method, url, payload: JSON.stringify(body), headers: { "content-type": "application/json", origin } });
    const state = (await app.inject("/api/state")).json();
    expect(state.plans[0]).toMatchObject({ id: s.plan.id, title: "O/r#1", scheduler: "paused", issues: [] });
    expect(state.usage.settings.reservePct).toEqual({ five_hour: 30, seven_day: 20 });
    const base = `/api/plans/${s.plan.id}`;
    const hash = "a".repeat(64);
    expect((await send("POST", `${base}/scheduler`, { scheduler: "running" }, "https://evil.example")).statusCode).toBe(403);
    for (const bad of [{ ref: "--help", hash }, { ref: "O/r#0", hash }, { ref: "O/r#1", hash: "x" }, { ref: "O/r#1", hash, extra: 1 }]) {
      expect((await send("POST", `${base}/issues/approve`, bad)).statusCode, JSON.stringify(bad)).toBe(400);
    }
    const quota = { reservePct: { five_hour: 101, seven_day: 20 }, tokensPerPct: { five_hour: 1, seven_day: 1 } };
    expect((await send("PUT", "/api/scheduler/usage", quota)).statusCode).toBe(400);
    expect((await send("PUT", "/api/scheduler/usage", { ...quota, reservePct: { five_hour: 50, seven_day: 20 } })).statusCode).toBe(200);
    expect((await send("POST", "/api/plans/pl-nope/unlink", {})).statusCode).toBe(404);
    expect((await app.inject({ method: "DELETE", url: base })).statusCode).toBe(403); // no Origin
    expect((await app.inject({ method: "DELETE", url: "/api/plans/pl-nope", headers: { origin: ORIGIN } })).statusCode).toBe(404);
    // The longest issue GitHub takes gets past the size limit; other requests keep the small one.
    const edit = { ref: "O/r#1", hash, title: "T", body: "\n".repeat(65_536), blockedBy: [], estimate: 1, priority: "P1" };
    expect((await send("POST", `${base}/issues/edit`, edit)).statusCode).not.toBe(413);
    expect((await send("POST", `${base}/issues/edit`, { ...edit, body: "x".repeat(65_537) })).statusCode).toBe(400);
    expect((await send("POST", "/api/rules", { host: "x".repeat(70_000) })).statusCode).toBe(413);
    expect(JSON.parse(readFileSync(join(s.cfg.dataDir, "plans.json"), "utf8")).quota.reservePct.five_hour).toBe(50);
    await app.close();
  });
});

it("never schedules a half-saved issue", async () => {
  const { gh, ops, id, plans, readPlan } = await withPlan();
  gh.fail = "addSubIssue";
  await ops.createIssue(EMAIL, id, REPO, input({ title: "C", priority: "P0" })).catch(() => undefined);
  gh.subs.push(4); // linked after all, for example by a late response
  const data = await readPlan("I_1");
  expect(pickNext([{ id, running: true, available: true, issues: data.issues, records: plans.get(id).records }], ME)!.issue.title).toBe("A");
});
