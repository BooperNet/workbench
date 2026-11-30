import { describe, expect, it } from "vitest";
import type { ProposalView } from "../src/server/planner";
import { diffWords } from "../src/web/diff";
import {
  addIssue, buildAccept, changedFields, dependencyLoop, diffRevisions, draftFromProposal, dropIssue, groupByPhase, mergeIssue,
  previousRevision, problems, proposedSetup, remember, resetField, setNeededHost, type DraftIssue,
} from "../src/web/proposal";
import { applyDecision, getState, initialState, inboxCount, openProposals, resetState, actions } from "../src/web/store";
import { proposals as mockProposals } from "../src/web/mock";

const clone = <T,>(v: T): T => structuredClone(v);
const view = (): ProposalView => clone(mockProposals[0]!);
const ctx = { repos: ["BooperNet/phone-remote", "BooperNet/docs"], stored: ["sentry"], workbenches: ["remote", "cp"], free: ["scratch"] };
const ready = (p = view()) => {
  const d = draftFromProposal(p, ctx);
  d.credentials["sentry-write"] = { value: "s3cret", later: false };
  d.ticked = ["manual:0", "outside:0"];
  return { p, d };
};

const issue = (key: string, dependsOn: string[] = [], extra: Partial<DraftIssue> = {}): DraftIssue =>
  ({ key, title: key, body: `body ${key}`, repo: "r/x", priority: "P1", estimate: 10, dependsOn, phase: "", ...extra });

describe("issues", () => {
  it("groups by phase in order, issues without one last", () => {
    const g = groupByPhase([issue("a", [], { phase: "" }), issue("b", [], { phase: "One" }), issue("c", [], { phase: "Two" }), issue("d", [], { phase: "One" })]);
    expect(g.map((x) => [x.phase, x.issues.map((i) => i.key)])).toEqual([["One", ["b", "d"]], ["Two", ["c"]], ["", ["a"]]]);
  });

  it("dropping removes the dependencies on it", () => {
    const out = dropIssue([issue("a"), issue("b", ["a"]), issue("c", ["a", "b"])], "a");
    expect(out.map((i) => [i.key, i.dependsOn])).toEqual([["b", []], ["c", ["b"]]]);
  });

  it("merging adds text and estimate and moves dependents", () => {
    const out = mergeIssue([issue("a", [], { estimate: 5 }), issue("b", ["a"], { estimate: 7 }), issue("c", ["a"]), issue("d", ["c", "b"])], "a", "b");
    expect(out.map((i) => i.key)).toEqual(["b", "c", "d"]);
    const b = out[0]!;
    expect(b.estimate).toBe(12);
    expect(b.body).toContain("body b");
    expect(b.body).toContain("body a");
    expect(b.dependsOn).toEqual([]);
    expect(out[1]!.dependsOn).toEqual(["b"]);
  });

  it("adds issues with a key that isn't taken", () => {
    const out = addIssue(addIssue([issue("new-2")], "r/x"), "r/x", "P");
    expect(new Set(out.map((i) => i.key)).size).toBe(3);
    expect(out[2]!.phase).toBe("P");
  });

  it("finds dependency loops", () => {
    expect(dependencyLoop([issue("a"), issue("b", ["a"])])).toBeUndefined();
    expect(dependencyLoop([issue("a", ["b"]), issue("b", ["c"]), issue("c", ["a"])])).toEqual(["a", "b", "c", "a"]);
    expect(dependencyLoop([issue("a", ["a"])])).toEqual(["a", "a"]);
  });
});

describe("changed from plan", () => {
  it("starts with nothing changed, and the needs are part of the plan", () => {
    const { p, d } = ready();
    expect(changedFields(proposedSetup(p.content), d.spec)).toEqual([]);
    expect(d.spec.hosts).toContain("*.ingest.sentry.io");
    expect(d.spec.credentials.map((c) => c.name)).toContain("sentry-write");
  });

  it("names the fields that differ and resets one at a time", () => {
    const { p, d } = ready();
    const proposed = proposedSetup(p.content);
    const edited = { ...d.spec, hosts: [], logOnly: true, grants: [] };
    expect(changedFields(proposed, edited)).toEqual(["grants", "hosts", "logOnly"]);
    const back = resetField(proposed, edited, "hosts");
    expect(changedFields(proposed, back)).toEqual(["grants", "logOnly"]);
    expect(back.hosts).toEqual(proposed.hosts);
    // the reset copy isn't shared with the proposal
    back.hosts.push("x.example.com");
    expect(proposed.hosts).not.toContain("x.example.com");
  });

  it("ignores order", () => {
    const { p } = ready();
    const proposed = proposedSetup(p.content);
    expect(changedFields(proposed, { ...proposed, hosts: [...proposed.hosts].reverse() })).toEqual([]);
  });

  it("narrowing a needed host changes it in the setup, and switching it off removes it", () => {
    const { d } = ready();
    const n = setNeededHost(d, 0, { host: "o1.ingest.sentry.io" });
    expect(n.spec.hosts).toContain("o1.ingest.sentry.io");
    expect(n.spec.hosts).not.toContain("*.ingest.sentry.io");
    expect(setNeededHost(n, 0, { on: false }).spec.hosts).not.toContain("o1.ingest.sentry.io");
  });
});

describe("revisions", () => {
  it("diffs title, issues, setup and needs", () => {
    const a = view().content, b = clone(a);
    b.title = "Settings page with themes";
    b.issues[0]!.body += " Also high contrast.";
    b.issues.pop();
    b.issues.push({ key: "e", title: "Docs", body: "Write docs", repo: "BooperNet/docs", priority: "P2", estimateTokens: 5000, dependsOn: [], phase: "Page" });
    b.workbench = { ...b.workbench, logOnly: true };
    b.needs.hosts = [];
    const labels = diffRevisions(a, b).map((c) => `${c.kind}: ${c.label}`);
    expect(labels).toContain("changed: Title");
    expect(labels).toContain("changed: Issue a: body");
    expect(labels).toContain("removed: Issue d: Tag Sentry events with the theme");
    expect(labels).toContain("added: Issue e: Docs");
    expect(labels).toContain("changed: Log-only mode");
    expect(labels).toContain("removed: Host needed");
    const body = diffRevisions(a, b).find((c) => c.label === "Issue a: body")!;
    expect(diffWords(body.before!, body.after!).filter((x) => x.kind === "add").map((x) => x.text.trim()).join(" ")).toContain("high contrast.");
  });

  it("is empty for the same content", () => {
    expect(diffRevisions(view().content, view().content)).toEqual([]);
  });

  it("remembers revisions seen and finds the one before", () => {
    const a = view();
    const b = { ...view(), id: "pp-00000002", revision: 2 };
    let h = remember({}, [a]);
    expect(previousRevision(h, a)).toBeUndefined();
    h = remember(remember(h, [b]), [b]);
    expect(h[a.run]).toHaveLength(2);
    expect(previousRevision(h, b)?.id).toBe(a.id);
  });
});

describe("before Create", () => {
  it("is ready when everything is answered", () => {
    const { p, d } = ready();
    expect(problems(p, d, ctx)).toEqual([]);
  });

  it("asks for each credential value or 'later', and ticks", () => {
    const p = view();
    const d = draftFromProposal(p, ctx);
    const out = problems(p, d, ctx);
    expect(out.some((x) => x.includes("sentry-write"))).toBe(true);
    expect(out.filter((x) => x.startsWith("Tick"))).toHaveLength(2);
    d.credentials["sentry-write"] = { value: "", later: true };
    expect(problems(p, d, ctx).some((x) => x.includes("sentry-write"))).toBe(false);
  });

  it("checks titles, estimates, repos, dependencies and loops", () => {
    const { p, d } = ready();
    d.issues[0]!.title = " ";
    d.issues[1]!.estimate = 0;
    d.issues[2]!.dependsOn = ["zzz"];
    d.issues[0]!.dependsOn = ["b"];
    const out = problems(p, d, ctx).join("\n");
    expect(out).toContain("Give issue a a title");
    expect(out).toContain("an estimate");
    expect(out).toContain("zzz, which isn't in the plan");
    expect(out).toContain("loop");
  });

  it("needs the issues' repos in the setup and a workbench that fits", () => {
    const { p, d } = ready();
    d.spec = { ...d.spec, grants: d.spec.grants.filter((g) => g.repo !== "BooperNet/phone-remote") };
    expect(problems(p, d, ctx).join("\n")).toContain("can't reach");
    const ok = ready();
    ok.d.workbench = { name: "cp", create: true };
    expect(problems(ok.p, ok.d, ctx).join("\n")).toContain("exists");
    ok.d.workbench = { name: "remote", create: false };
    expect(problems(ok.p, ok.d, ctx).join("\n")).toContain("no plan uses");
    ok.d.workbench = { name: "scratch", create: false };
    expect(problems(ok.p, ok.d, ctx)).toEqual([]);
  });

  it("only lets a host be narrowed", () => {
    const { p, d } = ready();
    expect(problems(p, setNeededHost(d, 0, { host: "o1.ingest.sentry.io" }), ctx)).toEqual([]);
    expect(problems(p, setNeededHost(d, 0, { host: "evil.com" }), ctx).join("\n")).toContain("within");
    expect(problems(p, setNeededHost(d, 0, { host: "evil.com", on: false }), ctx)).toEqual([]);
  });

  it("builds the request: later credentials leave the setup, typed ones are sent", () => {
    const { p, d } = ready();
    const typed = buildAccept(p, d);
    expect(typed.credentials).toMatchObject([{ name: "sentry-write", value: "s3cret", envVar: "SENTRY_AUTH_TOKEN", delivery: "injected" }]);
    expect(typed.setup.credentials.map((c) => c.name)).toContain("sentry-write");
    expect(typed.hosts).toEqual(["*.ingest.sentry.io"]);
    expect(typed).toMatchObject({ revision: 1, hash: p.hash, project: { title: p.content.title }, workbench: { name: "settings-page-with-d", create: true } });
    d.credentials["sentry-write"] = { value: "", later: true };
    const later = buildAccept(p, d);
    expect(later.credentials).toEqual([]);
    expect(later.setup.credentials.map((c) => c.name)).not.toContain("sentry-write");
  });
});

describe("mock store", () => {
  it("lists the proposal in the inbox until it is decided", () => {
    resetState();
    expect(openProposals(getState())).toHaveLength(1);
    const before = inboxCount(initialState());
    expect(before).toBe(inboxCount(getState()));
    return actions.rejectProposal("pp-1a2b3c4d").then(() => {
      expect(openProposals(getState())).toHaveLength(0);
      expect(inboxCount(getState())).toBe(before - 1);
    });
  });

  it("refining keeps the old revision for the diff", async () => {
    resetState();
    await actions.refineProposal("pp-1a2b3c4d", "split the page");
    const s = getState();
    const now = s.proposals[0]!;
    expect(now.revision).toBe(2);
    expect(previousRevision(s.proposalHistory, now)?.id).toBe("pp-1a2b3c4d");
    expect(diffRevisions(previousRevision(s.proposalHistory, now)!.content, now.content).length).toBeGreaterThan(0);
  });

  it("accepting creates the plan and marks the proposal", async () => {
    resetState();
    const { p, d } = ready(getState().proposals[0]!);
    const plan = await actions.acceptProposal(p.id, buildAccept(p, d));
    const s = getState();
    expect(s.plans.find((x) => x.id === plan)?.title).toBe(p.content.title);
    expect(s.proposals[0]).toMatchObject({ status: "accepted", plan });
    expect(s.credentials.some((c) => c.name === "sentry-write")).toBe(true);
    expect(s.rules.some((r) => r.host === "*.ingest.sentry.io" && r.source === "plan")).toBe(true);
    void applyDecision;
  });
});
