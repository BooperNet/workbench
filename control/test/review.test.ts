import { describe, expect, it } from "vitest";
import { diffUrl, reviewGate } from "../src/web/review.ts";

const X = "a".repeat(40), Y = "b".repeat(40), BASE = "0".repeat(40);
const pr = (over = {}) => ({ repo: "O/r", number: 7, head: X, base: "main", baseSha: BASE, ...over });

describe("reviewing a PR", () => {
  it("shows a diff between two fixed commits", () => {
    expect(diffUrl(pr())).toBe(`https://github.com/O/r/compare/${BASE}...${X}`);
  });

  it("allows approving without opening the diff, and says when it changed after opening it", () => {
    expect(reviewGate(pr(), undefined)).toEqual({ ok: true });
    expect(reviewGate(pr(), X)).toEqual({ ok: true });
    // The page refreshed to a new commit after the diff was opened.
    expect(reviewGate(pr({ head: Y }), X)).toMatchObject({ ok: true, changed: true, why: expect.stringContaining("bbbbbbb") });
    expect(reviewGate(pr({ head: Y }), Y)).toEqual({ ok: true });
  });

  it("never allows a PR for another branch", () => {
    expect(reviewGate(pr({ base: "wb/other" }), X)).toMatchObject({ ok: false, why: expect.stringContaining("wb/other, not main") });
  });
});
