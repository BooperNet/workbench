import { beforeEach, describe, expect, it } from "vitest";
import { actions, getState, resetState } from "../src/web/store";

const wb = (n: string) => getState().workbenches.find((w) => w.name === n);
const plan = (id: string) => getState().plans.find((p) => p.id === id)!;
const docsOnly = { grants: [{ repo: "BooperNet/docs", contents: "read" as const, pullRequests: "none" as const, issues: "read" as const, actions: "none" as const, checks: "none" as const }],
  hosts: [], credentials: [], logOnly: false };

describe("workbench ↔ plan links", () => {
  beforeEach(() => resetState());

  it("a linked workbench takes the plan's setup; an interactive one doesn't become the scheduler target", () => {
    actions.createWorkbench({ name: "cp-pair", mode: "interactive", grants: [], github: "app", allow: [], logOnly: false, credentials: [], plan: "pl-2" });
    expect(wb("cp-pair")!.plan).toBe("pl-2");
    expect(wb("cp-pair")!.repos).toEqual(["BooperNet/workbench", "BooperNet/docs"]);
    expect(plan("pl-2").workbench).toBe("cp");
  });

  it("a plan's setup change reaches every linked workbench", () => {
    actions.createWorkbench({ name: "cp-pair", mode: "interactive", grants: [], github: "app", allow: [], logOnly: false, credentials: [], plan: "pl-2" });
    actions.updatePlanSetup("pl-2", docsOnly);
    expect(wb("cp")!.repos).toEqual(["BooperNet/docs"]);
    expect(wb("cp-pair")!.repos).toEqual(["BooperNet/docs"]);
    expect(wb("pair")!.repos).toEqual(["BooperNet/hello"]); // standalone untouched
  });

  it("unlinking keeps the setup and frees the plan's scheduler slot", async () => {
    actions.unlinkWorkbench("cp");
    expect(wb("cp")!.plan).toBeUndefined();
    expect(wb("cp")!.repos).toEqual(["BooperNet/workbench", "BooperNet/docs"]);
    expect(plan("pl-2").workbench).toBe("");
    expect(await actions.runIssue("pl-2", "BooperNet/workbench#9")).toBeUndefined(); // nowhere to run
  });

  it("linking a standalone headless workbench replaces its setup and makes it the scheduler target", () => {
    actions.unlinkWorkbench("cp");
    actions.linkWorkbench("scratch", "pl-2");
    expect(wb("scratch")!.repos).toEqual(["BooperNet/workbench", "BooperNet/docs"]);
    expect(plan("pl-2").workbench).toBe("scratch");
  });
});
