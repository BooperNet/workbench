import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { withMarker } from "../src/server/planner.ts";
import { StateReader, within } from "../src/server/state.ts";

describe("paths from requests", () => {
  const home = mkdtempSync(join(tmpdir(), "wbh-"));
  const run = "20261202-101010-abcd";
  mkdirSync(join(home, "workbenches", "ok", "runs", run), { recursive: true });
  mkdirSync(join(home, "workbenches", "ok", "runs", "not-a-run"), { recursive: true });
  writeFileSync(join(home, "workbenches", "ok", "workbench.json"), JSON.stringify({ name: "ok" }));
  writeFileSync(join(home, "workbenches", "ok", "runs", run, "run.json"), JSON.stringify({ id: run }));
  writeFileSync(join(home, "workbenches", "ok", "runs", "not-a-run", "run.json"), JSON.stringify({ id: "x" }));
  const state = new StateReader(home);

  it("only reads workbenches and runs by their exact names", () => {
    expect(state.rawWorkbench("ok")).toEqual({ name: "ok" });
    expect(state.rawRuns("ok").map((r) => r.id)).toEqual([run]);
    expect(state.streamPath("ok", run)).toBe(join(home, "workbenches", "ok", "runs", run, "stream.jsonl"));
    for (const name of ["..", "../ok", "ok/../ok", "/etc", "OK", "", "a".repeat(21)]) {
      expect(() => state.rawWorkbench(name), name).toThrow("no such workbench");
      expect(() => state.requests(name), name).toThrow("no such workbench");
    }
    for (const id of ["..", "../../ok", run + "/..", "not-a-run"]) {
      expect(() => state.streamPath("ok", id), id).toThrow("no such run");
    }
  });

  it("never leaves the folder", () => {
    expect(within("/a/b", "c", "d")).toBe("/a/b/c/d");
    for (const parts of [[".."], ["c", "..", ".."], ["/etc"], ["."], [""]]) {
      expect(() => within("/a/b", ...parts), parts.join("|")).toThrow("no such file");
    }
  });
});

describe("text from agents", () => {
  it("trims trailing space quickly, even from long text", () => {
    const body = `a${" ".repeat(60_000)}b${" \n\t".repeat(1000)}`;
    const t = performance.now();
    const out = withMarker(body, "pp-00000000", "k");
    expect(performance.now() - t).toBeLessThan(50);
    expect(out.startsWith(`a${" ".repeat(60_000)}b\n\n<!--`)).toBe(true);
  });
});
