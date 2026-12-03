import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CommandError } from "../src/server/exec.ts";
import type { PlanData, PlanIssueData, Priority } from "../src/server/plan-github.ts";
import { PlanOps, type OpsDeps } from "../src/server/plan-ops.ts";
import { creationOrder, Planner, proposalHash, type AcceptInput } from "../src/server/planner.ts";
import { Plans, type PlanDeps } from "../src/server/plans.ts";
import type { ProposalContent, RawProposal } from "../src/server/state.ts";

const ME = "bjornarfl", EMAIL = "me@x", REPO = "O/r";
const FIELDS = { priority: { id: "p", options: { P0: "a", P1: "b", P2: "c" } } };
const GRANT = { repo: REPO, contents: "write", pullRequests: "write", issues: "write", actions: "read", checks: "read" } as const;

interface Stored { databaseId: number; number: number; title: string; body: string; open: boolean; deps: number[]; parent?: string; priority?: Priority }

function setup() {
  const issues = new Map<number, Stored>();
  const gh = { subs: [] as number[], items: [] as number[], fail: "", failAfter: "", created: [] as string[], calls: [] as string[] };
  const byDb = (id: number) => [...issues.values()].find((i) => i.databaseId === id)!;
  const rest = (i: Stored) => ({ id: `I_${i.number}`, databaseId: i.databaseId, repo: REPO, number: i.number, title: i.title, body: i.body, labels: [], author: ME, created: "2026-11-29T10:00:00Z", parent: i.parent });
  const write = (call: string) => { gh.calls.push(call); if (gh.fail === call) throw new CommandError(`${call} failed`, 424); };
  const github: PlannerGitHub = {
    createIssue: async (_e, repo, title, body) => {
      write("createIssue");
      const number = issues.size + 1;
      issues.set(number, { databaseId: 1000 + number, number, title, body, open: true, deps: [] });
      gh.created.push(title);
      if (gh.failAfter === "createIssue") { gh.failAfter = ""; throw new CommandError("lost the answer", 504); }
      return { id: `I_${number}`, databaseId: 1000 + number, repo, number };
    },
    deleteItem: async () => undefined, removeSubIssue: async () => undefined,
    updateIssue: async (_e, _r, n, v) => { Object.assign(issues.get(n)!, v); },
    closeNotPlanned: async () => undefined,
    closeIssue: async () => undefined,
    readIssue: async () => { throw new Error("not used"); },
    addSubIssue: async (_e, p, db) => { write("addSubIssue"); byDb(db).parent = `${p.repo}#${p.number}`; gh.subs.push(byDb(db).number); },
    dependencies: async () => [],
    setDependencies: async (_e, i, want) => { write("setDependencies"); issues.get(i.number)!.deps = want; },
    createProject: async () => { write("createProject"); return { id: "PVT", number: 1, title: "Board", url: "https://project" }; },
    listProjects: async () => [{ id: "PVT", number: 1, title: "Board", url: "https://project" }],
    ensureFields: async () => { write("ensureFields"); return FIELDS; },
    addItem: async (_e, _p, id) => { write("addItem"); const n = Number(id.slice(2)); if (!gh.items.includes(n)) gh.items.push(n); return `PI_${n}`; },
    setFields: async (_e, _p, item, _f, v) => { write("setFields"); Object.assign(issues.get(Number(item.slice(3)))!, v); },
    moveItem: async () => undefined,
    issue: async (_r, n) => ({ issue: rest(issues.get(n)!), open: true }),
    openIssues: async () => [...issues.values()].filter((i) => i.open).map(rest),
  };
  const readPlan = async (id: string): Promise<PlanData> => {
    const parent = issues.get(Number(id.slice(2)))!;
    return {
      parent: { id, repo: REPO, number: parent.number, title: parent.title, body: parent.body, open: true },
      project: { id: "PVT", number: 1, title: "Board", url: "https://project" }, itemOrder: gh.items.map((n) => `PI_${n}`),
      issues: gh.subs.map((n): PlanIssueData => {
        const i = issues.get(n)!;
        return {
          ref: `${REPO}#${n}`, id: `I_${n}`, databaseId: i.databaseId, repo: REPO, number: n, title: i.title, body: i.body, complete: true,
          blockedBy: i.deps.map((d) => ({ ref: `${REPO}#${byDb(d).number}` })), closed: undefined, priority: i.priority ?? "P2",
          position: gh.items.indexOf(n), itemId: `PI_${n}`, author: ME, created: "2026-11-29T10:00:00Z",
        };
      }),
    };
  };
  const log = { made: [] as string[], linked: [] as string[], rules: [] as string[], creds: [] as { name: string; value: string }[], audit: [] as string[], existing: new Set<string>(["pair"]), credsStored: new Set<string>(["stored"]) };
  const planDeps: PlanDeps = {
    userLogin: ME, github: { readPlan, readIssue: async () => { throw new Error("not used"); } }, runs: () => [], available: async () => true, start: async () => ({ id: "run" }),
    reading: () => undefined, checkUsage: async () => undefined, audit: () => undefined, now: () => Date.now(),
  };
  const plans = new Plans(mkdtempSync(join(tmpdir(), "wbp-")), planDeps);
  const opsDeps: OpsDeps = {
    plans, github, userLogin: ME, owner: async () => "O", repos: async () => [REPO],
    createWorkbench: async () => undefined, applySetup: async (name) => { log.linked.push(name); },
    isHeadless: (name) => log.existing.has(name) || name !== "planner", isPlanner: (name) => name === "planner", workbenchRepos: () => [REPO],
    actor: (login, at) => ({ by: login, at }), prOf: () => undefined, reading: () => undefined, audit: (a, t) => { log.audit.push(`${a}: ${t}`); },
  };
  const ops = new PlanOps(opsDeps);
  const proposals: RawProposal[] = [];
  const planner = new Planner({
    plans, ops, github, proposals: () => proposals, owner: async () => "O", repos: async () => [REPO],
    workbenchExists: (n) => log.existing.has(n), isHeadless: (n) => log.existing.has(n),
    createWorkbench: async (name) => { log.made.push(name); log.existing.add(name); },
    normHost: (h) => h.toLowerCase(), addRule: async (h) => { log.rules.push(h); },
    credentialExists: (n) => log.credsStored.has(n),
    createCredential: async (c, value) => { log.creds.push({ name: c.name, value }); log.credsStored.add(c.name); },
    audit: (a, t) => { log.audit.push(`${a}: ${t}`); }, now: () => Date.now(),
  });
  return { issues, gh, plans, ops, planner, proposals, log };
}

type PlannerGitHub = OpsDeps["github"];

const content = (): ProposalContent => ({
  title: "Cache", summary: "S",
  issues: [
    { key: "c", title: "C last", body: "c", repo: REPO, priority: "P0", dependsOn: ["b"] },
    { key: "b", title: "B middle", body: "b", repo: REPO, priority: "P1", dependsOn: ["a"] },
    { key: "a", title: "A first", body: "a", repo: REPO, priority: "P2", dependsOn: [] },
  ],
  workbench: {}, needs: { credentials: [], hosts: [], manual: [], outside: [] }, risks: [], questions: [],
});

function propose(s: ReturnType<typeof setup>, id = "pp-00000001", revision = 1, c = content()) {
  s.proposals.splice(0, s.proposals.length, { id, run: "20261130-100000-aaaa", revision, ts: "2026-11-30T10:00:00Z", proposal: c });
  return { id, hash: proposalHash(c), revision };
}

function input(p: { hash: string; revision: number }, over: Partial<AcceptInput> = {}): AcceptInput {
  return {
    revision: p.revision, hash: p.hash, title: "Cache plan", body: "Why", repo: REPO, project: { title: "" },
    issues: content().issues.map((i) => ({ key: i.key, title: i.title, body: i.body, repo: i.repo, priority: i.priority, dependsOn: i.dependsOn })),
    setup: { grants: [GRANT], hosts: ["a.example.com"], credentials: [], variables: [], logOnly: false },
    workbench: { name: "cachewb", create: true }, hosts: ["a.example.com"], credentials: [], ...over,
  };
}

describe("accepting a proposal", () => {
  it("creates issues in dependency order, with links, fields, a plan and a workbench", async () => {
    const s = setup();
    const p = propose(s);
    const { plan } = await s.planner.accept(EMAIL, p.id, input(p, {
      hosts: ["New.Example.com"],
      credentials: [{ name: "typed", description: "d", envVar: "TYPED", delivery: "injected", hosts: [], scope: "", value: "s3cret" }, { name: "empty", description: "", envVar: "EMPTY", delivery: "injected", hosts: [], scope: "" }],
    }));
    expect(s.gh.created.map((t) => t.slice(0, 7))).toEqual(["Cache p", "A first", "B middl", "C last"]);
    const a = s.issues.get(2)!, b = s.issues.get(3)!, c = s.issues.get(4)!;
    expect([a.deps, b.deps, c.deps]).toEqual([[], [a.databaseId], [b.databaseId]]);
    expect([a.priority, c.priority]).toEqual(["P2", "P0"]);
    expect(s.gh.subs).toEqual([2, 3, 4]);
    expect(s.gh.items).toEqual([2, 3, 4]);
    const stored = s.plans.get(plan);
    expect(Object.keys(stored.records)).toEqual([`${REPO}#2`, `${REPO}#3`, `${REPO}#4`]);
    expect(stored.records[`${REPO}#3`]!.approved!.content).toEqual({ title: "B middle", blockedBy: [`${REPO}#2`], body: s.issues.get(3)!.body });
    expect(stored.records[`${REPO}#3`]!.approved!.content.body).toBe(s.issues.get(3)!.body);
    expect(stored).toMatchObject({ workbench: "cachewb", scheduler: "paused", parent: { repo: REPO, number: 1 } });
    expect(s.log.made).toEqual(["cachewb"]);
    expect(s.log.rules).toEqual(["new.example.com"]);
    expect(s.log.creds).toEqual([{ name: "typed", value: "s3cret" }]); // no value typed: nothing created
    expect(s.planner.views()[0]).toMatchObject({ id: p.id, status: "accepted", plan });
    expect(s.log.audit.join("\n")).toContain("accepted plan proposal: Cache plan");
    expect(JSON.stringify(s.plans.proposalState(p.id))).not.toContain("s3cret");
    await expect(s.planner.accept(EMAIL, p.id, input(p))).rejects.toThrow("already accepted");
  });

  it("puts urgent issues first among those that are ready", () => {
    expect(creationOrder([
      { key: "x", priority: "P2", dependsOn: [] }, { key: "y", priority: "P0", dependsOn: ["x"] }, { key: "z", priority: "P1", dependsOn: [] },
    ])).toEqual(["z", "x", "y"]);
    expect(() => creationOrder([{ key: "x", priority: "P0", dependsOn: ["y"] }, { key: "y", priority: "P0", dependsOn: ["x"] }])).toThrow("loop");
  });

  it("resumes after a crash without creating anything twice", async () => {
    const s = setup();
    const p = propose(s);
    s.gh.fail = "addSubIssue"; // the first sub-issue is created, then it breaks
    await expect(s.planner.accept(EMAIL, p.id, input(p))).rejects.toThrow("addSubIssue failed");
    expect(s.gh.created).toHaveLength(2);
    expect(s.planner.views()[0]).toMatchObject({ status: "draft", accepting: true });
    s.gh.fail = "";
    const { plan } = await s.planner.accept(EMAIL, p.id, input(p));
    expect(s.gh.created).toHaveLength(4);
    expect(new Set(s.gh.created).size).toBe(4);
    expect(s.gh.subs).toEqual([2, 3, 4]);
    expect(s.plans.list()).toHaveLength(1);
    expect(s.plans.get(plan).workbench).toBe("cachewb");
    expect(s.log.made).toEqual(["cachewb"]);
  });

  it("finds an issue that was created just before the crash", async () => {
    const s = setup();
    const p = propose(s);
    s.gh.failAfter = "createIssue"; // the parent exists, but the answer was lost
    await expect(s.planner.accept(EMAIL, p.id, input(p))).rejects.toThrow("lost the answer");
    await s.planner.accept(EMAIL, p.id, input(p));
    expect(s.gh.created.filter((t) => t === "Cache plan")).toHaveLength(1);
    expect(s.issues.size).toBe(4);
  });

  it("resumes a failed workbench step and a failed plan", async () => {
    const s = setup();
    const p = propose(s);
    const make = s.planner as unknown as { d: { createWorkbench(): Promise<void> } };
    const original = make.d.createWorkbench;
    make.d.createWorkbench = async () => { throw new Error("podman down"); };
    await expect(s.planner.accept(EMAIL, p.id, input(p, { workbench: { name: "cachewb", create: true } }))).rejects.toThrow("podman down");
    expect(s.plans.list()).toHaveLength(1); // the plan was already made
    make.d.createWorkbench = original;
    await s.planner.accept(EMAIL, p.id, input(p));
    expect(s.plans.list()).toHaveLength(1);
    expect(s.plans.list()[0]!.workbench).toBe("cachewb");
    expect(s.issues.size).toBe(4);
  });

  it("refuses a stale or changed proposal, and a retry with other content", async () => {
    const s = setup();
    const p = propose(s);
    await expect(s.planner.accept(EMAIL, p.id, input(p, { hash: "0".repeat(64) }))).rejects.toThrow("has changed");
    await expect(s.planner.accept(EMAIL, p.id, input(p, { revision: 2 }))).rejects.toThrow("has changed");
    // The agent replaced it with a new revision: the old ID is gone.
    const next = propose(s, "pp-00000002", 2, { ...content(), title: "Cache v2" });
    await expect(s.planner.accept(EMAIL, p.id, input(p))).rejects.toThrow("no such proposal");
    expect(s.gh.calls).toEqual([]);
    s.gh.fail = "addSubIssue";
    await expect(s.planner.accept(EMAIL, next.id, input(next))).rejects.toThrow("addSubIssue failed");
    s.gh.fail = "";
    await expect(s.planner.accept(EMAIL, next.id, input(next, { title: "Another title" }))).rejects.toThrow("started with other content");
    await expect(s.planner.accept(EMAIL, "pp-00000009", input(next))).rejects.toThrow("no such proposal");
  });

  it("checks everything before creating anything", async () => {
    const s = setup();
    const p = propose(s);
    const bad = (over: Partial<AcceptInput>, message: string) => expect(s.planner.accept(EMAIL, p.id, input(p, over))).rejects.toThrow(message);
    const issues = input(p).issues;
    await bad({ issues: issues.map((i) => (i.key === "a" ? { ...i, dependsOn: ["c"] } : i)) }, "loop");
    await bad({ issues: issues.map((i) => (i.key === "a" ? { ...i, dependsOn: ["zz"] } : i)) }, "isn't in the plan");
    await bad({ issues: issues.map((i) => ({ ...i, repo: "O/other" })) }, "not a managed");
    await bad({ issues: [] }, "at least one issue");
    await bad({ workbench: { name: "pair", create: true } }, "already exists");
    await bad({ workbench: { name: "gone", create: false } }, "headless");
    await bad({ setup: { grants: [GRANT], hosts: [], credentials: [{ name: "missing", envVar: "X" }] } }, "doesn't exist");
    await bad({ credentials: [{ name: "stored", description: "", envVar: "S", delivery: "injected", hosts: [], scope: "", value: "v" }] }, "already exists");
    expect(s.gh.calls).toEqual([]);
    expect(s.plans.proposalState(p.id)).toBeUndefined();
  });

  it("never lets a plan use the planner workbench", async () => {
    const s = setup();
    const p = propose(s);
    await expect(s.planner.accept(EMAIL, p.id, input(p, { workbench: { name: "planner", create: false } }))).rejects.toThrow("planner workbench");
    await expect(s.planner.accept(EMAIL, p.id, input(p, { workbench: { name: "planner", create: true } }))).rejects.toThrow("planner workbench");
    expect(s.gh.calls).toEqual([]);
    const { plan } = await s.planner.accept(EMAIL, p.id, input(p));
    await expect(s.ops.link(plan, "planner")).rejects.toThrow("planner workbench");
    s.plans.unlink(plan);
    await expect(s.ops.link(plan, "planner")).rejects.toThrow("planner workbench");
    await expect(s.ops.createPlan(EMAIL, { title: "P", body: "", repo: REPO, project: { title: "" }, workbench: { name: "planner", create: false }, setup: input(p).setup }))
      .rejects.toThrow("planner workbench");
  });
});

describe("rejecting a proposal", () => {
  it("marks it rejected, once", async () => {
    const s = setup();
    const p = propose(s);
    s.planner.reject(p.id);
    expect(s.planner.views()[0]).toMatchObject({ status: "rejected" });
    expect(s.log.audit.join()).toContain("rejected plan proposal: Cache");
    expect(() => s.planner.reject(p.id)).toThrow("already rejected");
    await expect(s.planner.accept(EMAIL, p.id, input(p))).rejects.toThrow("already rejected");
    expect(() => s.planner.draft("pp-ffffffff")).toThrow("no such proposal");
  });
});

describe("refining an existing plan", () => {
  /** A plan made by accepting a proposal, and a refinement proposal on it. */
  async function refined(s: ReturnType<typeof setup>, replaces = [`${REPO}#3`]) {
    const p = propose(s);
    const { plan } = await s.planner.accept(EMAIL, p.id, input(p));
    const t = await s.planner.targetOf(`${REPO}#1`);
    s.plans.saveTarget("20261130-200000-bbbb", t.target);
    const c = content();
    c.issues = replaces.map((r) => ({ key: `e${r.slice(-1)}`, title: "B better", body: "new b", repo: REPO, priority: "P1" as const, dependsOn: [], replaces: r }));
    s.proposals.splice(0, s.proposals.length, { id: "pp-00000002", run: "20261130-200000-bbbb", revision: 2, ts: "2026-11-30T20:00:00Z", proposal: c });
    return { plan, t, hash: proposalHash(c), revision: 2 };
  }
  const edit = (t: { target: { base: Record<string, { hash: string }> } }, ref: string, over = {}) =>
    ({ ref, hash: t.target.base[ref]!.hash, title: "B better", body: "new b", blockedBy: [`${REPO}#2`], priority: "P1" as const, ...over });

  it("is shown the approved text of the plan and its sub-issues", async () => {
    const s = setup();
    const p = propose(s);
    const { plan } = await s.planner.accept(EMAIL, p.id, input(p));
    const t = await s.planner.targetOf(`${REPO}#1`);
    expect(t).toMatchObject({ title: "Cache plan", repos: [REPO], target: { ref: `${REPO}#1`, plan } });
    expect(t.subIssues.map((i) => i.ref)).toEqual([`${REPO}#2`, `${REPO}#3`, `${REPO}#4`]);
    expect(Object.keys(t.target.base)).toHaveLength(4);
    const one = await s.planner.targetOf(`${REPO}#3`);
    expect(one.subIssues).toEqual([]);
    await expect(s.planner.targetOf(`${REPO}#99`)).rejects.toThrow(/isn't in a plan/);
  });

  it("accepting an edit saves the new approved version and audits it", async () => {
    const s = setup();
    const r = await refined(s);
    const out = await s.planner.acceptEdits("pp-00000002", { revision: 2, hash: r.hash, edits: [edit(r.t, `${REPO}#3`)], creates: [] }, EMAIL);
    expect(out.plan).toBe(r.plan);
    expect(s.issues.get(3)).toMatchObject({ title: "B better", body: "new b" });
    expect(s.plans.get(r.plan).records[`${REPO}#3`]!.approved!.content).toEqual({ title: "B better", body: "new b", blockedBy: [`${REPO}#2`] });
    expect(s.log.audit).toContain(`edited issue: ${REPO}#3`);
    expect(s.log.audit).toContain("accepted plan edits: Cache");
    expect(s.planner.views()[0]!.status).toBe("accepted");
    await expect(s.planner.acceptEdits("pp-00000002", { revision: 2, hash: r.hash, edits: [edit(r.t, `${REPO}#3`)], creates: [] }, EMAIL)).rejects.toThrow(/already accepted/);
  });

  it("edits the plan's own issue and adds new issues under it", async () => {
    const s = setup();
    const r = await refined(s, [`${REPO}#1`]);
    await s.planner.acceptEdits("pp-00000002", {
      revision: 2, hash: r.hash,
      edits: [{ ...edit(r.t, `${REPO}#1`), title: "Cache plan v2", body: "Why v2", blockedBy: [] }],
      creates: [{ key: "n", title: "New one", body: "n", repo: REPO, priority: "P0", dependsOn: [`${REPO}#2`] }],
    }, EMAIL);
    expect(s.issues.get(1)).toMatchObject({ title: "Cache plan v2", body: "Why v2" });
    const made = s.issues.get(5)!;
    expect(made).toMatchObject({ title: "New one", parent: `${REPO}#1`, deps: [s.issues.get(2)!.databaseId] });
    expect(s.plans.get(r.plan).records[`${REPO}#5`]!.approved).toBeTruthy();
  });

  it("refuses edits to an issue changed on GitHub since the proposal, and writes nothing", async () => {
    const s = setup();
    const r = await refined(s, [`${REPO}#3`, `${REPO}#4`]);
    s.issues.get(4)!.body = "someone else's edit";
    await expect(s.planner.acceptEdits("pp-00000002", {
      revision: 2, hash: r.hash, edits: [edit(r.t, `${REPO}#3`), edit(r.t, `${REPO}#4`)], creates: [],
    }, EMAIL)).rejects.toThrow(/changed on GitHub/);
    expect(s.issues.get(3)!.body).not.toBe("new b");
    expect(s.issues.get(4)!.body).toBe("someone else's edit");
    expect(s.plans.proposalState("pp-00000002")).toBeUndefined();
    expect(s.log.audit.some((a) => a.startsWith("edited issue"))).toBe(false);
  });

  it("refuses an edit the proposal doesn't hold, or one made from another version", async () => {
    const s = setup();
    const r = await refined(s);
    const run = (e: ReturnType<typeof edit>) => s.planner.acceptEdits("pp-00000002", { revision: 2, hash: r.hash, edits: [e], creates: [] }, EMAIL);
    await expect(run(edit(r.t, `${REPO}#4`))).rejects.toThrow(/isn't an edit in this proposal/);
    await expect(run(edit(r.t, `${REPO}#3`, { hash: "0".repeat(64) }))).rejects.toThrow(/changed since/);
    await expect(s.planner.acceptEdits("pp-00000002", { revision: 1, hash: r.hash, edits: [edit(r.t, `${REPO}#3`)], creates: [] }, EMAIL)).rejects.toThrow(/has changed since you opened/);
  });

  it("is not accepted as a new plan", async () => {
    const s = setup();
    const r = await refined(s);
    await expect(s.planner.accept(EMAIL, "pp-00000002", input(r))).rejects.toThrow(/refines an existing issue/);
  });

  it("allows 5 revisions of a proposal", async () => {
    const s = setup();
    const p = propose(s, "pp-00000001", 4);
    expect(s.planner.refinable(p.id).revision).toBe(4);
    propose(s, "pp-00000001", 5);
    expect(() => s.planner.refinable("pp-00000001")).toThrow(/5 revisions/);
  });
});
