import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitHub } from "../src/server/github.ts";
import { PlanGitHub } from "../src/server/plan-github.ts";
import { statusOf } from "../src/server/schedule.ts";

interface Call { method: string; path: string; body?: Record<string, any> }

function setup(answer: (c: Call) => unknown, cfg: ConstructorParameters<typeof GitHub>[0] = { devToken: "t", trustedAuthors: ["bjornarfl"] }) {
  const calls: Call[] = [];
  const fake = (async (url: string, init: RequestInit = {}) => {
    const c: Call = { method: init.method ?? "GET", path: String(url).replace("https://api.github.com", ""), body: init.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(c);
    const a = answer(c);
    return a instanceof Response ? a : new Response(JSON.stringify(a ?? {}), { status: 200 });
  }) as unknown as typeof fetch;
  const gh = new GitHub(cfg, mkdtempSync(join(tmpdir(), "wbp-")), fake);
  return { gh, plans: new PlanGitHub(gh), calls };
}

/** As GraphQL does: an app's login comes without "[bot]". */
const actor = (login: string) => (login.endsWith("[bot]") ? { login: login.slice(0, -5), __typename: "Bot" } : { login, __typename: "User" });
const last = { hasNextPage: false, endCursor: null };
const open = { state: "OPEN", stateReason: null, timelineItems: { nodes: [] } };
const closed = (stateReason: string, login?: string) => ({ state: "CLOSED", stateReason, timelineItems: { nodes: [{ actor: login ? actor(login) : null }] } });
const node = (number: number, over: object = {}) => ({
  id: `I_${number}`, fullDatabaseId: `${4_000_000_000 + number}`, number, title: `T${number}`, body: "B", createdAt: "2026-11-29T10:00:00Z",
  lastEditedAt: null, author: actor("bjornarfl"), editor: null, repository: { nameWithOwner: "O/hello" },
  blockedBy: { totalCount: 0, nodes: [] }, ...open, ...over,
});
const parent = (nodes: unknown[], pageInfo: object = last) => ({ data: { node: {
  id: "I_p", number: 1, title: "Plan", body: "Why", state: "OPEN", repository: { nameWithOwner: "O/hello" }, subIssues: { pageInfo, nodes } } } });
const item = (id: string, issue?: string, priority?: string) => ({ id, content: issue ? { id: issue } : {}, priority: priority ? { name: priority } : null });
const project = (nodes: unknown[], pageInfo: object = last) => ({ data: { node: { id: "PVT", number: 3, title: "Board", url: "https://x", items: { pageInfo, nodes } } } });
const isProject = (c: Call) => String(c.body?.query).includes("on ProjectV2 {");

beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => undefined); });
afterEach(() => { vi.restoreAllMocks(); });

describe("reading one issue", () => {
  it("reads a standalone issue like a plan's sub-issue, with our priority", async () => {
    const { plans, calls } = setup(() => ({ data: { node: node(5, { blockedBy: { totalCount: 2, nodes: [{ number: 6, repository: { nameWithOwner: "O/hello" }, ...closed("COMPLETED", "bjornarfl") }] } }) } }));
    const i = await plans.readIssue("I_5", "P0");
    expect(i).toMatchObject({ ref: "O/hello#5", priority: "P0", position: 0, complete: false, blockedBy: [{ ref: "O/hello#6", closed: { reason: "COMPLETED", by: "bjornarfl" } }] });
    expect(calls[0]!.body!.variables).toEqual({ id: "I_5" });
  });

  it("refuses an ID that isn't an issue", async () => {
    for (const answer of [{ data: { node: null } }, { data: { node: {} } }]) {
      await expect(setup(() => answer).plans.readIssue("PVT_x", "P1")).rejects.toThrow("can't find the issue");
    }
  });
});

describe("reading a plan", () => {
  it("joins issues with their Project items, across pages", async () => {
    const { plans, calls } = setup((c) => {
      const after = c.body!.variables.after;
      if (isProject(c)) return after ? project([item("PI_2", "I_2", "P0")]) : project([item("draft"), item("PI_3", "I_3", "Urgent")], { hasNextPage: true, endCursor: "x" });
      return after ? parent([node(3), node(4)]) : parent([node(2)], { hasNextPage: true, endCursor: "y" });
    });
    const p = await plans.readPlan("I_p", "PVT");
    expect(p.parent).toMatchObject({ repo: "O/hello", number: 1, open: true });
    expect(p.issues.map((i) => [i.ref, i.priority, i.position, i.itemId])).toEqual([
      ["O/hello#2", "P0", 2, "PI_2"],
      ["O/hello#3", "P2", 1, "PI_3"],
      ["O/hello#4", "P2", Number.MAX_SAFE_INTEGER, undefined],
    ]);
    expect(p.issues[0]).not.toHaveProperty("estimate");
    expect(calls.every((c) => !String(c.body?.query).includes("Estimate"))).toBe(true);
    expect(p.issues[0]!.databaseId).toBe(4_000_000_002);
    expect(calls).toHaveLength(4);
  });

  it("keeps why, and by whom, issues and dependencies were closed", async () => {
    const dep = (number: number, how: object, repo = "O/hello") => ({ number, repository: { nameWithOwner: repo }, ...how });
    const { plans } = setup((c) => (isProject(c) ? project([]) : parent([
      node(2, { blockedBy: { totalCount: 3, nodes: [dep(5, open), dep(5, closed("COMPLETED", "app[bot]"), "O/docs"), dep(6, closed("NOT_PLANNED", "bjornarfl"))] } }),
      node(3, closed("COMPLETED")),
    ])));
    const [a, b] = (await plans.readPlan("I_p", "PVT")).issues;
    expect(a!.blockedBy).toEqual([
      { ref: "O/hello#5", closed: undefined },
      { ref: "O/docs#5", closed: { reason: "COMPLETED", by: "app[bot]" } },
      { ref: "O/hello#6", closed: { reason: "NOT_PLANNED", by: "bjornarfl" } },
    ]);
    // A deleted account closed it: unknown, so not done.
    expect(statusOf(b!, undefined, "bjornarfl").state).toBe("closed");
  });

  it("doesn't mistake an app with the user's name for the user", async () => {
    const { plans } = setup((c) => (isProject(c) ? project([]) : parent([
      node(2, { ...closed("COMPLETED", "bjornarfl[bot]"), author: actor("bjornarfl[bot]") }), node(3, closed("COMPLETED", "bjornarfl"))])));
    const [app, me] = (await plans.readPlan("I_p", "PVT")).issues;
    expect([app!.author, app!.closed!.by]).toEqual(["bjornarfl[bot]", "bjornarfl[bot]"]);
    expect(statusOf(app!, undefined, "bjornarfl").state).toBe("closed");
    expect(statusOf(me!, undefined, "bjornarfl").state).toBe("done");
  });

  it("marks an issue incomplete if GitHub hides one of its dependencies", async () => {
    const { plans } = setup((c) => (isProject(c) ? project([]) : parent([
      node(2, { blockedBy: { totalCount: 1, nodes: [null] } }), node(3, { blockedBy: { totalCount: 51, nodes: [] } }), node(4)])));
    expect((await plans.readPlan("I_p", "PVT")).issues.map((i) => i.complete)).toEqual([false, false, true]);
  });

  it("fails instead of returning part of a plan", async () => {
    const read = (issues: unknown, items: unknown = project([])) => setup((c) => (isProject(c) ? items : issues)).plans.readPlan("I_p", "PVT");
    await expect(read({ ...parent([node(2)]), errors: [{ type: "FORBIDDEN", message: "no" }] })).rejects.toMatchObject({ message: "GitHub: no", status: 403 });
    await expect(read({ data: { node: null } })).rejects.toThrow("can't find");
    await expect(read({ data: { node: {} } })).rejects.toThrow("can't find");
    await expect(read({ data: null })).rejects.toThrow("no data");
    await expect(read(parent([node(2), null]))).rejects.toThrow("hid part");
    await expect(read(parent([]), project([null]))).rejects.toThrow("hid part");
    await expect(read(parent([], { hasNextPage: true, endCursor: "again" }))).rejects.toThrow("too large");
    await expect(read(parent([], { hasNextPage: true, endCursor: null }))).rejects.toThrow("too large");
  });
});

describe("tokens", () => {
  it("background reads are read-only, and only plans need Projects", async () => {
    const key = join(mkdtempSync(join(tmpdir(), "wbk-")), "key.pem");
    writeFileSync(key, generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }));
    const { gh, calls } = setup((c) => (c.body!.permissions.organization_projects
      ? new Response('{"message":"not granted"}', { status: 422 })
      : { token: "ro", expires_at: new Date(Date.now() + 3_600_000).toISOString() }), { appId: "1", installationId: "2", appKeyFile: key });
    await expect(gh.planToken()).rejects.toThrow("not granted");
    expect(await gh.readToken()).toBe("ro");
    expect(await gh.readToken()).toBe("ro");
    expect(calls).toHaveLength(2); // the second readToken is cached
    for (const c of calls) expect(new Set(Object.values(c.body!.permissions))).toEqual(new Set(["read"]));
    expect(calls[1]!.body!.permissions).not.toHaveProperty("organization_projects");
  });
});

describe("writing", () => {
  const par = { repo: "O/hello", number: 1 };
  const refuse = (c: Call) => c.method === "POST"
    ? new Response(JSON.stringify({ message: "Validation Failed", errors: ["Sub issue may only have one parent"] }), { status: 422 }) : undefined;

  it("accepts an issue that is already a sub-issue of the plan's parent", async () => {
    const { plans } = setup((c) => refuse(c) ?? [{ id: 7 }]);
    await expect(plans.addSubIssue("e", par, 7)).resolves.toBeUndefined();
  });

  it("says so if the issue belongs to another parent", async () => {
    const { plans } = setup((c) => refuse(c) ?? [{ id: 8 }]);
    await expect(plans.addSubIssue("e", par, 7)).rejects.toThrow(/another parent/);
  });

  it("takes an issue from another parent only when asked to", async () => {
    const { plans, calls } = setup(() => ({}));
    await plans.addSubIssue("e", par, 7);
    await plans.addSubIssue("e", par, 7, true);
    expect(calls.map((c) => c.body)).toEqual([{ sub_issue_id: 7 }, { sub_issue_id: 7, replace_parent: true }]);
  });

  it("reads an issue's parent and dependencies, also in other repositories", async () => {
    const api = "https://api.github.com/repos";
    const issue = { id: 7, node_id: "I_7", number: 7, title: "T", body: null, state: "open", created_at: "", user: { login: "bjornarfl" }, labels: [] };
    const read = (over: object) => setup(() => ({ ...issue, ...over })).plans.issue("O/hello", 7);
    expect((await read({ parent_issue_url: `${api}/O/docs/issues/12` })).issue.parent).toBe("O/docs#12");
    expect((await read({})).issue.parent).toBeUndefined();
    expect((await read({ parent_issue_url: null })).issue.parent).toBeUndefined();
    const { plans } = setup(() => [{ id: 9, number: 3, repository_url: `${api}/O/docs` }]);
    expect(await plans.dependencies("e", { repo: "O/hello", number: 7 })).toEqual([{ ref: "O/docs#3", databaseId: 9 }]);
  });

  it("adds dependencies before removing any", async () => {
    const { plans, calls } = setup((c) => (c.method === "GET" ? [{ id: 1 }, { id: 2 }] : {}));
    await plans.setDependencies("me", { repo: "O/hello", number: 7 }, [2, 3]);
    const path = "/repos/O/hello/issues/7/dependencies/blocked_by";
    expect(calls.slice(1)).toEqual([
      { method: "POST", path, body: { issue_id: 3 } }, { method: "DELETE", path: `${path}/1`, body: undefined }]);
  });

  it("keeps the old dependencies if adding one fails (e.g. a loop)", async () => {
    const { plans, calls } = setup((c) => (c.method === "GET" ? [{ id: 1 }]
      : c.method === "POST" ? new Response('{"message":"would create a cycle"}', { status: 422 }) : {}));
    await expect(plans.setDependencies("me", { repo: "O/hello", number: 7 }, [3])).rejects.toThrow("cycle");
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  const options = ["P0", "P1", "P2", "Later"].map((name) => ({ id: `opt-${name}`, name }));
  const good = { priority: { name: "Priority", id: "F_p", options } };
  // An Estimate field left from before is the user's: it is neither used nor removed.
  const oldEstimate = { name: "Estimate", id: "F_e", dataType: "NUMBER" };
  const title = { name: "Title", id: "F_t", dataType: "TITLE" };
  const fieldList = (...nodes: unknown[]) => ({ data: { node: { id: "PVT", fields: { pageInfo: last, nodes: [title, ...nodes] } } } });
  /** As GitHub does: looking up a field that doesn't exist is an error. */
  const lookup = (c: Call) => (String(c.body!.query).includes("field(name:")
    ? { data: null, errors: [{ type: "NOT_FOUND", message: "Could not resolve to a field" }] } : undefined);

  it("creates missing Project fields and uses existing ones", async () => {
    let made = 0;
    const { plans } = setup((c) => {
      if (String(c.body!.query).startsWith("mutation")) { made++; return { data: { createProjectV2Field: {} } }; }
      return lookup(c) ?? (made ? fieldList(good.priority, oldEstimate) : fieldList());
    });
    const f = await plans.ensureFields("me", "PVT");
    expect(f).toEqual({ priority: { id: "F_p", options: { P0: "opt-P0", P1: "opt-P1", P2: "opt-P2", Later: "opt-Later" } } });
    expect(made).toBe(1);
    await plans.ensureFields("me", "PVT");
    expect(made).toBe(1);
  });

  it("never changes a field that doesn't fit", async () => {
    for (const bad of [
      { ...good, priority: { ...good.priority, options: options.slice(1) } },
      { ...good, priority: { name: "Priority", id: "F_p", dataType: "TEXT" } },
    ]) {
      const { plans, calls } = setup((c) => lookup(c) ?? fieldList(bad.priority, { ...oldEstimate, dataType: "TEXT" }));
      await expect(plans.ensureFields("me", "PVT")).rejects.toThrow("field must be");
      expect(calls.some((c) => String(c.body!.query).startsWith("mutation"))).toBe(false);
    }
  });

  it("creates no fields if it can't see all of them", async () => {
    for (const fields of [{ pageInfo: last, nodes: [title, null] }, { pageInfo: { hasNextPage: true, endCursor: "x" }, nodes: [title] }]) {
      const { plans, calls } = setup(() => ({ data: { node: { id: "PVT", fields } } }));
      await expect(plans.ensureFields("me", "PVT")).rejects.toThrow("hid some");
      expect(calls).toHaveLength(1);
    }
  });

  it("sends only the fields that change, and moves to the top without afterId", async () => {
    const { plans, calls } = setup(() => ({ data: {} }));
    // Saved by an older version: the estimate field is ignored.
    const fields = { priority: { id: "F_p", options: { P0: "a", P1: "b", P2: "c" } }, estimate: { id: "F_e" } };
    await plans.setFields("me", "PVT", "PI", fields, { priority: "P1" });
    await plans.setFields("me", "PVT", "PI", fields, {});
    await plans.moveItem("me", "PVT", "PI");
    expect(calls.map((c) => c.body!.variables)).toEqual([
      { p: "PVT", i: "PI", f: "F_p", v: { singleSelectOptionId: "b" } },
      { p: "PVT", i: "PI", a: null },
    ]);
  });

  it("closes issues as the user, with the reason that decides whether it's done", async () => {
    const { plans, calls } = setup(() => ({}));
    await plans.closeIssue("me", "O/hello", 7, "completed");
    await plans.closeIssue("me", "O/hello", 8, "not_planned");
    expect(calls).toEqual([
      { method: "PATCH", path: "/repos/O/hello/issues/7", body: { state: "closed", state_reason: "completed" } },
      { method: "PATCH", path: "/repos/O/hello/issues/8", body: { state: "closed", state_reason: "not_planned" } },
    ]);
  });
});
