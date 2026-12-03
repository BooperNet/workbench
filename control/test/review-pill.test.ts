import { describe, expect, it } from "vitest";
import type { PullRequest } from "../src/shared/types";
import { prReviewLabel, pullFor } from "../src/web/components/status";

const pull = (over: Partial<PullRequest> = {}): PullRequest => ({
  repo: "BooperNet/workbench", number: 46, title: "t", branch: "wb/x", author: "a[bot]", created: "2026-12-02T16:52:05Z",
  checks: "success", checkSummary: "", additions: 0, deletions: 0, files: 0, reviewState: "review-needed",
  head: "h", base: "main", baseSha: "b", ...over,
});

describe("plan issue review label", () => {
  it("says 'Your review' only while the PR needs a review", () => {
    expect(prReviewLabel(pull(), false)?.[1]).toBe("Your review");
    expect(prReviewLabel(pull({ reviewState: "changes-requested" }), false)?.[1]).toBe("Changes requested");
  });

  it("tells an approved PR in a paused plan apart from one being merged", () => {
    const approved = pull({ reviewState: "approved", automerge: { needsUser: false, why: "Waiting for result." } });
    expect(prReviewLabel(approved, true)?.[1]).toBe("Approved · plan paused");
    expect(prReviewLabel(approved, false)).toEqual(["info", "Approved · merging", "Waiting for result."]);
    expect(prReviewLabel({ ...approved, automerge: { needsUser: true, why: "x" } }, false)?.[1]).toBe("Approved · needs you");
    expect(prReviewLabel({ ...approved, automerge: undefined }, false)?.[1]).toBe("Approved · not merged");
  });

  it("keeps the plain label when the PR isn't open", () => {
    expect(prReviewLabel(undefined, false)).toBeUndefined();
  });

  it("finds the PR from its URL", () => {
    const ps = [pull({ number: 45 }), pull()];
    expect(pullFor(ps, "https://github.com/boopernet/Workbench/pull/46")?.number).toBe(46);
    expect(pullFor(ps, "https://github.com/BooperNet/hello/pull/46")).toBeUndefined();
    expect(pullFor(ps, undefined)).toBeUndefined();
  });
});
