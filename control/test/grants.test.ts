import { describe, expect, it } from "vitest";
import {
  grantFor, grantWarnings, presetOf, recommendation, sameSpec, setAccess, summary, tokenGroups,
} from "../src/web/grants";
import { MANAGED_REPOS, plans } from "../src/web/mock";

const meta = (repo: string) => MANAGED_REPOS.find((m) => m.repo === repo);

describe("grants", () => {
  it("recognises presets and custom sets", () => {
    expect(presetOf(grantFor("a/b", "read"))).toBe("read");
    expect(presetOf(grantFor("a/b", "work"))).toBe("work");
    expect(presetOf(setAccess(grantFor("a/b", "work"), "issues", "read"))).toBe("custom");
  });

  it("never grants write on actions or checks", () => {
    expect(setAccess(grantFor("a/b"), "actions", "write").actions).toBe("read");
    expect(setAccess(grantFor("a/b"), "issues", "write").issues).toBe("write");
  });

  it("warns about combinations that won't work", () => {
    const noCode = { ...grantFor("BooperNet/docs", "read"), contents: "none" as const };
    expect(grantWarnings(noCode, meta("BooperNet/docs"))[0]).toContain("can't clone");
    expect(grantWarnings({ ...noCode, contents: "none" }, meta("BooperNet/hello"))).toEqual([]);
    const prNoPush = setAccess(grantFor("a/b"), "contents", "read");
    expect(grantWarnings(prNoPush)[0]).toContain("push a branch");
  });

  it("groups repos with identical permissions into one token", () => {
    const groups = tokenGroups([grantFor("o/a"), grantFor("o/b", "read"), grantFor("o/c")]);
    expect(groups.map((g) => g.repos)).toEqual([["o/a", "o/c"], ["o/b"]]);
  });

  it("summarises", () => {
    expect(summary({ repo: "x", contents: "none", pullRequests: "none", issues: "read", actions: "none", checks: "none" }))
      .toBe("read: issues");
  });
});

describe("recommendations", () => {
  it("uses the plan's setup plus the issue's additions", () => {
    const r = recommendation("BooperNet/workbench", 9, plans);
    expect(r.source?.plan.id).toBe("pl-2");
    expect(r.spec.grants.map((g) => g.repo)).toEqual(["BooperNet/workbench", "BooperNet/docs", "BooperNet/phone-remote"]);
    expect(r.spec.grants.find((g) => g.repo === "BooperNet/docs")!.pullRequests).toBe("none");
    const r8 = recommendation("BooperNet/workbench", 8, plans);
    expect(r8.spec.hosts).toEqual(["boopernet-auth.cloudflareaccess.com"]);
  });

  it("falls back to the issue's repo with read & write", () => {
    const r = recommendation("BooperNet/hello", 4, plans);
    expect(r.source).toBeUndefined();
    expect(r.spec.grants).toEqual([grantFor("BooperNet/hello")]);
  });

  it("detects edits regardless of order", () => {
    const a = { grants: [grantFor("o/a"), grantFor("o/b")], hosts: ["x.com", "y.com"], credentials: [] };
    const b = { grants: [grantFor("o/b"), grantFor("o/a")], hosts: ["y.com", "x.com"], credentials: [], logOnly: false };
    expect(sameSpec(a, b)).toBe(true);
    expect(sameSpec(a, { ...b, hosts: ["x.com"] })).toBe(false);
  });
});

describe("grant changes", () => {
  it("describes adds, removals and per-scope changes", async () => {
    const { grantChanges } = await import("../src/web/components/SetupEditor");
    const hello = { repo: "O/hello", contents: "write", pullRequests: "write", issues: "write", actions: "read", checks: "read" } as const;
    const docs = { repo: "O/docs", contents: "none", pullRequests: "none", issues: "read", actions: "none", checks: "none" } as const;
    expect(grantChanges([hello], [hello])).toEqual([]);
    expect(grantChanges([hello], [{ ...hello, issues: "read" }, docs])).toEqual([
      "hello: issues write → read", "Add docs (read: issues)",
    ]);
    expect(grantChanges([hello, docs], [docs])).toEqual(["Remove hello"]);
  });
});
