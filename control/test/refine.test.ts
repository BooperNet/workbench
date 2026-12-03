import { describe, expect, it } from "vitest";
import type { ProposalView } from "../src/server/planner";
import { buildAcceptEdits, refineDraft, refineIgnored, refineProblems } from "../src/web/proposal";
import { proposals as mockProposals } from "../src/web/mock";

const base = { title: "Old", body: "old body", blockedBy: ["O/r#1"], hash: "h2" };
const refinement = (): ProposalView => {
  const p = structuredClone(mockProposals[0]!);
  p.target = { ref: "O/r#100", plan: "pl-1", base: { "O/r#2": base, "O/r#3": { ...base, title: "Three", hash: "h3" } } };
  p.content.issues = [
    { key: "e2", title: "New title", body: "new body", repo: "O/r", priority: "P0", dependsOn: ["n1", "e3"], replaces: "o/R#2" },
    { key: "e3", title: "Three", body: "old body", repo: "O/r", priority: "P1", dependsOn: [], replaces: "O/r#3" },
    { key: "n1", title: "Brand new", body: "b", repo: "O/r", priority: "P2", dependsOn: ["e2x", "O/r#1"] },
    { key: "bad", title: "Not shown", body: "", repo: "O/r", priority: "P2", dependsOn: [], replaces: "O/r#9" },
  ];
  return p;
};

describe("refinement review", () => {
  it("isn't used for a plan proposal", () => {
    expect(refineDraft(mockProposals[0]!)).toBeUndefined();
  });

  it("pairs each edit with the version the planner was shown, and maps edit keys to refs", () => {
    const d = refineDraft(refinement())!;
    expect(d.edits.map((e) => [e.ref, e.base.hash, e.blockedBy])).toEqual([["O/r#2", "h2", ["n1", "O/r#3"]], ["O/r#3", "h3", []]]);
    expect(d.creates.map((c) => c.key)).toEqual(["n1"]);
    expect(refineIgnored(refinement())).toEqual(["O/r#9"]);
  });

  it("sends only what is kept, with the shown version's hash", () => {
    const p = refinement();
    const d = refineDraft(p)!;
    d.edits[1]!.include = false;
    const input = buildAcceptEdits(p, d);
    expect(input).toMatchObject({ revision: p.revision, hash: p.hash });
    expect(input.edits).toEqual([{ ref: "O/r#2", hash: "h2", title: "New title", body: "new body", blockedBy: ["n1", "O/r#3"], priority: "P0" }]);
    expect(input.creates.map((c) => c.key)).toEqual(["n1"]);
  });

  it("refuses nothing, an empty title, or a dependency on a new issue left out", () => {
    const d = refineDraft(refinement())!;
    expect(refineProblems(d)).toEqual([]);
    d.creates[0]!.include = false;
    expect(refineProblems(d)).toEqual(["O/r#2 depends on a new issue you left out (n1)."]);
    d.edits[0]!.title = " ";
    expect(refineProblems(d)).toContain("Give O/r#2 a title.");
    expect(refineProblems({ edits: d.edits.map((e) => ({ ...e, include: false })), creates: [] })).toEqual(["Pick at least one change to apply."]);
  });
});
