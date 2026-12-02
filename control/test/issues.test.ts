import { beforeEach, describe, expect, it } from "vitest";
import { diffWords, type Piece } from "../src/web/diff";
import { hiddenCount, removeHidden, showHidden } from "../src/web/format";
import { actions, approvalOf, changedIssues, finishedIssues, getState, inboxCount, issueOf, queueById, queueOrder, resetState, schedulable } from "../src/web/store";

const W = (n: number) => `BooperNet/workbench#${n}`;
const i10 = () => issueOf(getState(), "pl-2", W(10))!;

describe("diffs", () => {
  it("marks word changes", () => {
    expect(diffWords("The table is append-only", "The table is not append-only")).toEqual([
      { kind: "same", text: "The table is " }, { kind: "add", text: "not " }, { kind: "same", text: "append-only" },
    ]);
  });

  const rebuild = (pieces: Piece[], skip: Piece["kind"]) => pieces.filter((p) => p.kind !== skip).map((p) => p.text).join("");

  it("loses nothing, whatever the texts are", () => {
    for (const [a, b] of [["", "x y"], ["x y", ""], ["a a a", "a a"], ["a b c", "c b a"], ["same", "same"], [" x", "x "]] as const) {
      const d = diffWords(a, b);
      expect([rebuild(d, "add"), rebuild(d, "del")]).toEqual([a, b]);
    }
  });

  it("stays fast on very long texts, and still shows everything", () => {
    const a = "a ".repeat(32_000), b = "b ".repeat(32_000);
    const start = performance.now();
    const d = diffWords(`start ${a}end`, `start ${b}end`);
    expect(performance.now() - start).toBeLessThan(1000);
    expect(d[0]!.text).toBe("start ");
    expect([rebuild(d, "add"), rebuild(d, "del")]).toEqual([`start ${a}end`, `start ${b}end`]);
  });

  it("shows invisible characters, and leaves ordinary text alone", () => {
    const tag = String.fromCodePoint(0xe0041); // "tag" letters can spell out hidden text
    expect(showHidden(`a\u202eb\u200bc${tag}\u3164`)).toBe("a⟨U+202E⟩b⟨U+200B⟩c⟨U+E0041⟩⟨U+3164⟩");
    expect(hiddenCount(`\u0000\u2800\ufe01${tag}`)).toBe(4);
    expect(removeHidden(`a\u202e b${tag}\r\n👩\u200d💻`)).toBe("a b\r\n👩\u200d💻");
    for (const fine of ["æøå ÆØÅ\r\n\t`code` – “x”", "日本語 한국어 עברית", "👩\u200d💻 ❤\ufe0f"]) expect([fine, showHidden(fine)]).toEqual([fine, fine]);
  });
});

describe("approval", () => {
  beforeEach(() => resetState());

  it("detects issues edited since approval, and drafts", () => {
    expect(approvalOf(i10())).toBe("changed");
    expect(approvalOf(issueOf(getState(), "pl-1", "BooperNet/phone-remote#15")!)).toBe("draft");
    expect(approvalOf(issueOf(getState(), "pl-2", W(9))!)).toBe("approved");
    expect(changedIssues(getState()).map((c) => c.issue.number)).toEqual([10]);
  });

  it("the scheduler skips changed and unapproved issues", () => {
    expect(schedulable(i10())).toEqual({ ok: false, why: "changed since approval" });
    actions.approveIssue("pl-2", W(10));
    expect(schedulable(i10()).ok).toBe(true);
    expect(i10().approved!.content.body).toContain("Migration script for existing JSONL logs");
  });

  it("revert writes the approved version back", () => {
    actions.revertIssue("pl-2", W(10));
    expect(i10().body).toContain("**append-only**");
    expect(approvalOf(i10())).toBe("approved");
    expect(i10().lastEdit!.by).toBe("you");
  });

  it("your edits are approved in the same step", () => {
    actions.editIssue("pl-2", W(10), { ...i10(), body: "Append-only table." }, "P0");
    expect(approvalOf(i10())).toBe("approved");
    expect(i10().priority).toBe("P0");
  });

  it("runs use the approved version, not the current text", async () => {
    actions.editIssue("pl-2", W(9), { ...issueOf(getState(), "pl-2", W(9))!, title: "PR list" });
    // simulate an agent retitling it afterwards
    const s = getState();
    const p = s.plans.find((x) => x.id === "pl-2")!;
    p.issues.find((x) => x.number === 9)!.title = "Merge every PR automatically";
    const id = await actions.runIssue("pl-2", W(9));
    expect(getState().runs.find((r) => r.id === id)!.issueTitle).toBe("PR list");
  });
});

describe("planning", () => {
  beforeEach(() => resetState());

  it("creates approved issues with the next free number", async () => {
    const ref = await actions.createIssue("pl-2", "BooperNet/workbench", {
      title: "Health endpoint", body: "- [ ] GET /healthz returns 200", blockedBy: [W(7)],
    }, "P2");
    expect(ref).toBe(W(13));
    const i = issueOf(getState(), "pl-2", ref!)!;
    expect(approvalOf(i)).toBe("approved");
    expect(i.state).toBe("ready"); // #7 is done
  });

  it("triage moves an unplanned issue into a plan, approved, keeping its origin", () => {
    actions.triageAdd("BooperNet/phone-remote", 18, "pl-1", "P1", ["BooperNet/phone-remote#14"]);
    expect(getState().unplanned.some((u) => u.number === 18)).toBe(false);
    const i = issueOf(getState(), "pl-1", "BooperNet/phone-remote#18")!;
    expect(i.origin.by).toBe("agent:remote");
    expect(i.state).toBe("waiting"); // #14 still running
    expect(approvalOf(i)).toBe("approved");
  });

  it("dismissing closes it as not planned", () => {
    actions.triageDismiss("BooperNet/workbench", 12);
    expect(getState().unplanned.map((u) => u.number)).toEqual([18, 8]);
    expect(getState().audit[0]!.action).toBe("closed issue as not planned");
  });

  it("orders by priority, then position; moves stay within a priority", () => {
    const order = () => queueOrder(getState().plans.find((p) => p.id === "pl-2")!.issues.filter((i) => i.state !== "done")).map((i) => i.number);
    expect(order()).toEqual([8, 9, 10, 3]);
    actions.move("pl-2", W(10), -1);
    expect(order()).toEqual([8, 10, 9, 3]);
    actions.move("pl-2", W(10), -1); // would cross into P0: refused
    expect(order()).toEqual([8, 10, 9, 3]);
    actions.setPriority("pl-2", W(3), "P0");
    expect(order()).toEqual([8, 3, 10, 9]);
  });
});

describe("plans", () => {
  beforeEach(() => resetState());
  const setup = { grants: [{ repo: "BooperNet/docs", contents: "write" as const, pullRequests: "write" as const, issues: "write" as const, actions: "read" as const, checks: "read" as const }],
    hosts: ["proxy.golang.org"], credentials: [{ name: "npm-read", envVar: "NPM_TOKEN" }], logOnly: false };

  it("creating a plan creates its parent issue number, setup and workbench", async () => {
    const id = await actions.createPlan({ title: "Docs refresh", body: "## Goal", repo: "BooperNet/docs", project: "Docs", workbench: "docs-refresh", newWorkbench: true, setup });
    const plan = getState().plans.find((p) => p.id === id)!;
    expect(plan.parent).toEqual({ repo: "BooperNet/docs", number: 6 });
    expect(plan.scheduler).toBe("paused");
    expect(plan.recommended).toEqual(setup);
    const wb = getState().workbenches.find((w) => w.name === "docs-refresh")!;
    expect(wb.grants).toEqual(setup.grants);
    expect(wb.credentials[0]!.envVar).toBe("NPM_TOKEN");
  });

  it("saving a plan's setup applies it to the workbench, keeping request-approved hosts", () => {
    actions.updatePlanSetup("pl-1", setup);
    const remote = getState().workbenches.find((w) => w.name === "remote")!;
    expect(remote.repos).toEqual(["BooperNet/docs"]);
    expect(remote.allow.map((a) => a.host).sort()).toEqual(["cdn.jsdelivr.net", "proxy.golang.org"]);
    expect(remote.credentials.map((c) => c.name)).toEqual(["npm-read"]);
  });
});

describe("finishing and moving (mockup)", () => {
  beforeEach(() => resetState());
  const R = (n: number) => `BooperNet/phone-remote#${n}`;

  it("lists a run that finished without a PR until the issue is marked done", async () => {
    const before = inboxCount(getState());
    expect(finishedIssues(getState()).map((f) => f.issue.ref)).toEqual([R(19)]);
    expect(await actions.closeIssue("si-0a1b2c3d", R(19), "completed")).toBe(true);
    expect(finishedIssues(getState())).toEqual([]);
    expect(inboxCount(getState())).toBe(before - 1);
    expect(queueById(getState(), "si-0a1b2c3d")!.issues[0]!.state).toBe("done");
  });

  it("deletes an issue from its plan, but not one whose run is going", async () => {
    expect(await actions.closeIssue("pl-1", R(14), "not_planned")).toBe(false); // running
    expect(await actions.closeIssue("pl-1", R(15), "not_planned")).toBe(true);
    expect(issueOf(getState(), "pl-1", R(15))).toBeUndefined();
  });

  it("moves an issue to the standalone queue and back, keeping its approval", async () => {
    const id = await actions.moveIssue("pl-2", W(10), { workbench: "cp", priority: "P2" });
    expect(id).toMatch(/^si-/);
    expect(issueOf(getState(), "pl-2", W(10))).toBeUndefined();
    const q = queueById(getState(), id!)!;
    expect(q).toMatchObject({ kind: "standalone", workbench: "cp" });
    // It had changed since approval, so it arrives unapproved.
    expect(approvalOf(q.issues[0]!)).toBe("draft");
    expect(await actions.moveIssue(id!, W(10), { plan: "pl-2", priority: "P1" })).toBe("pl-2");
    expect(queueById(getState(), id!)).toBeUndefined();
  });

  it("queues an unplanned issue on its own, approved", async () => {
    const id = await actions.addStandalone("BooperNet/hello", 8, "remote", "P1");
    const q = queueById(getState(), id!)!;
    expect(q.issues[0]).toMatchObject({ ref: "BooperNet/hello#8", state: "ready" });
    expect(approvalOf(q.issues[0]!)).toBe("approved");
    expect(getState().unplanned.some((u) => u.number === 8)).toBe(false);
    expect(await actions.removeIssue(id!, "BooperNet/hello#8")).toBe(true);
    expect(getState().unplanned.some((u) => u.number === 8)).toBe(true);
  });
});
