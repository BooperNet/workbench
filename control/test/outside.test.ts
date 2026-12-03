import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trustedAuthors } from "../src/server/config.ts";
import { GitHub } from "../src/server/github.ts";
import { PlanGitHub } from "../src/server/plan-github.ts";

const BOT = "boopernet-workbench[bot]";

function setup(answer: (path: string) => unknown, trusted = ["me", BOT]) {
  const paths: string[] = [];
  const fake = (async (url: string) => {
    const path = String(url).replace("https://api.github.com", "");
    paths.push(path);
    return new Response(JSON.stringify(answer(path)), { status: 200 });
  }) as unknown as typeof fetch;
  const gh = new GitHub({ devToken: "t", trustedAuthors: trusted }, mkdtempSync(join(tmpdir(), "wbo-")), fake);
  return { gh, plans: new PlanGitHub(gh), paths };
}
const issue = (number: number, login: string | null, over: object = {}) => ({
  id: number, node_id: `I_${number}`, number, title: `T${number}`, body: "B", state: "open",
  created_at: "2026-12-01T10:00:00Z", labels: [], user: login === null ? null : { login }, ...over,
});
const pull = (number: number, from: string | null, login = "someone") => ({
  number, title: `P${number}`, html_url: `https://github.com/O/hello/pull/${number}`, body: "", created_at: "2026-12-01T10:00:00Z",
  state: "open", base: { ref: "main", sha: "b".repeat(40) },
  head: { ref: "wb/x", sha: "abc", repo: from === null ? null : { full_name: from } }, user: { login },
});
const page = (path: string) => Number(/[?&]page=(\d+)/.exec(path)?.[1] ?? 1);

beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => undefined); });
afterEach(() => { vi.restoreAllMocks(); });

describe("trusted authors", () => {
  it("are the user, the App's bot and the configured logins", () => {
    expect(trustedAuthors({ git_name: BOT, trusted_authors: [" Friend ", "ME", ""] }, "me")).toEqual(["me", "friend", BOT]);
    expect(trustedAuthors({ git_name: "workbench", trusted_authors: "stranger" })).toEqual([]);
    expect(trustedAuthors({})).toEqual([]);
  });

  it("match whole logins, whatever the case, and never a missing one", () => {
    const { gh } = setup(() => []);
    expect(["me", "ME", BOT].map((l) => gh.trusts(l))).toEqual([true, true, true]);
    // The bot's name without "[bot]" is a login a person could take.
    expect(["me2", "boopernet-workbench", "dependabot[bot]", "ghost", "", undefined].map((l) => gh.trusts(l)))
      .toEqual([false, false, false, false, false, false]);
    expect(new GitHub({}, "/tmp").trusts("me")).toBe(false);
  });
});

describe("issues", () => {
  const mixed = [issue(1, "Me"), issue(2, BOT), issue(3, "stranger"), issue(4, null), issue(5, "boopernet-workbench"),
    issue(6, "me", { pull_request: {} })];

  it("only lists those by trusted authors", async () => {
    const { gh, plans } = setup(() => mixed);
    expect((await gh.openIssues("O/hello")).map((i) => i.number)).toEqual([1, 2]);
    expect((await plans.openIssues("O/hello")).map((i) => i.number)).toEqual([1, 2]);
  });

  it("can't be pushed off the list by a flood", async () => {
    const { gh, plans } = setup((p) => (page(p) <= 3
      ? Array.from({ length: 100 }, (_, n) => issue(page(p) * 1000 + n, "stranger")) : [issue(1, "me")]));
    expect((await gh.openIssues("O/hello")).map((i) => i.number)).toEqual([1]);
    expect((await plans.openIssues("O/hello")).map((i) => i.number)).toEqual([1]);
  });

  it("gives an error instead of a partial list", async () => {
    const { plans, paths } = setup(() => Array.from({ length: 100 }, (_, n) => issue(n + 1, "me")));
    await expect(plans.openIssues("O/hello")).rejects.toThrow(/more than 1000/);
    expect(paths).toHaveLength(10);
  });

  it("can't be used directly either", async () => {
    for (const login of ["stranger", null]) {
      const { gh, plans } = setup(() => issue(3, login));
      await expect(plans.issue("O/hello", 3)).rejects.toThrow(/trusted author/);
      await expect(gh.issueTitle("O/hello", 3)).rejects.toThrow(/trusted author/);
    }
    const { gh, plans } = setup(() => issue(1, "me"));
    expect((await plans.issue("O/hello", 1)).issue.number).toBe(1);
    expect(await gh.issueTitle("O/hello", 1)).toBe("T1");
  });
});

describe("pull requests", () => {
  const answer = (path: string) => {
    if (path.includes("/check-runs")) return { check_runs: [] };
    if (path.includes("/reviews")) return [];
    const one = /\/pulls\/(\d+)$/.exec(path);
    const all = [pull(1, "O/hello"), pull(2, "stranger/hello"), pull(3, null), pull(4, "o/HELLO", "dependabot[bot]"), pull(5, "me/hello", "me")];
    return one ? all.find((p) => p.number === Number(one[1])) : all;
  };

  it("only lists those from the repository itself, not from forks", async () => {
    const { gh, paths } = setup(answer);
    expect((await gh.pulls(["O/hello"], () => undefined)).map((p) => p.number).sort()).toEqual([1, 4]);
    expect(paths.some((p) => /\/pulls\/[235]\b/.test(p))).toBe(false);
  });

  it("describes one commit, even if there's a push while it's being read", async () => {
    const NEW = "n".repeat(40);
    const { gh, paths } = setup((path) => {
      const one = /\/pulls\/1$/.test(path);
      if (one || /\/pulls\?/.test(path)) {
        const p = { ...pull(1, "O/hello"), additions: one ? 500 : 1 };
        return one ? { ...p, head: { ...p.head, sha: NEW } } : [p];
      }
      return path.includes("/check-runs") ? { check_runs: [] } : [];
    });
    expect(await gh.pulls(["O/hello"], () => undefined)).toMatchObject([{ head: NEW, additions: 500, base: "main", baseSha: "b".repeat(40) }]);
    expect(paths.filter((p) => p.includes("/check-runs"))).toEqual([expect.stringContaining(NEW)]);
  });

  it("needs a review again after new commits, and says since which one", async () => {
    const OLD = "c".repeat(40), HEAD = "abc";
    const review = (state: string, commit: string, login = "me") => ({ state, commit_id: commit, user: { login } });
    const read = async (reviews: unknown[]) => {
      const { gh } = setup((path) => {
        if (path.includes("/reviews")) return reviews;
        if (path.includes("/check-runs")) return { check_runs: [] };
        return /\/pulls\/1$/.test(path) ? pull(1, "O/hello") : [pull(1, "O/hello")];
      });
      const [p] = await gh.pulls(["O/hello"], () => undefined);
      return { reviewState: p!.reviewState, reviewedEarlier: p!.reviewedEarlier };
    };
    expect(await read([review("CHANGES_REQUESTED", OLD)])).toEqual({ reviewState: "review-needed", reviewedEarlier: { state: "changes-requested", commit: OLD } });
    expect(await read([review("APPROVED", OLD)])).toEqual({ reviewState: "review-needed", reviewedEarlier: { state: "approved", commit: OLD } });
    expect(await read([review("CHANGES_REQUESTED", HEAD)])).toEqual({ reviewState: "changes-requested", reviewedEarlier: undefined });
    expect(await read([review("CHANGES_REQUESTED", OLD), review("APPROVED", HEAD)])).toEqual({ reviewState: "approved", reviewedEarlier: undefined });
    // A comment isn't a decision; an earlier request still is.
    expect(await read([review("CHANGES_REQUESTED", OLD), review("COMMENTED", HEAD)])).toMatchObject({ reviewState: "review-needed", reviewedEarlier: { commit: OLD } });
    expect(await read([])).toEqual({ reviewState: "review-needed", reviewedEarlier: undefined });
  });

  it("knows a fork, also when it was deleted", async () => {
    const { gh } = setup(answer);
    expect(await Promise.all([1, 2, 3, 5].map(async (n) => (await gh.pullInfo("O/hello", n)).fork))).toEqual([false, true, true, true]);
  });
});
