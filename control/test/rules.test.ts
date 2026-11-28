import { beforeEach, describe, expect, it } from "vitest";
import { actions, applyDecision, baseHosts, credentialUsers, getState, hostUsers, initialState, resetState } from "../src/web/store";

const wb = (name: string) => getState().workbenches.find((w) => w.name === name)!;

describe("network rules", () => {
  beforeEach(() => resetState());

  it("renaming a rule renames it in every workbench using it", () => {
    expect(hostUsers(getState(), "cdn.jsdelivr.net")).toEqual(["remote"]);
    actions.updateRule("cdn.jsdelivr.net", { host: "fastly.jsdelivr.net" });
    expect(wb("remote").allow.map((a) => a.host)).toEqual(["fastly.jsdelivr.net"]);
    expect(getState().rules.some((r) => r.host === "cdn.jsdelivr.net")).toBe(false);
  });

  it("refuses to rename onto an existing rule", () => {
    actions.updateRule("cdn.jsdelivr.net", { host: "proxy.golang.org" });
    expect(wb("remote").allow.map((a) => a.host)).toEqual(["cdn.jsdelivr.net"]);
  });

  it("deleting a rule removes it from all workbenches", () => {
    actions.deleteRule("cdn.jsdelivr.net");
    expect(wb("remote").allow).toEqual([]);
    expect(getState().audit[0]).toMatchObject({ action: "deleted network rule", detail: "removed from remote" });
  });

  it("moving a base rule to the library can keep it on everywhere", () => {
    actions.updateRule("pypi.org", { tier: "library" }, true);
    expect(baseHosts(getState())).not.toContain("pypi.org");
    for (const w of getState().workbenches) expect(w.allow.some((a) => a.host === "pypi.org")).toBe(true);
    resetState();
    actions.updateRule("pypi.org", { tier: "library" }, false);
    expect(hostUsers(getState(), "pypi.org")).toEqual([]);
  });

  it("base rules count as used by every workbench", () => {
    expect(hostUsers(getState(), "api.anthropic.com")).toHaveLength(getState().workbenches.length);
  });

  it("allowing a new host on a workbench adds it to the library", () => {
    actions.allowHost("cp", "api.stripe.com");
    expect(getState().rules.find((r) => r.host === "api.stripe.com")).toMatchObject({ tier: "library", source: "added by you" });
  });

  it("an approved egress request adds the host to the library", () => {
    const s = applyDecision(initialState(), "rq-3", { approve: true, narrowed: "boopernet-auth.cloudflareaccess.com" });
    expect(s.rules.filter((r) => r.host === "boopernet-auth.cloudflareaccess.com")).toHaveLength(1);
  });
});

describe("credential management", () => {
  beforeEach(() => resetState());

  it("deleting a credential detaches it everywhere", () => {
    expect(credentialUsers(getState(), "sentry")).toEqual([{ workbench: "remote", envVar: "SENTRY_AUTH_TOKEN" }]);
    actions.deleteCredential("sentry");
    expect(wb("remote").credentials).toEqual([]);
    expect(getState().credentials.some((c) => c.name === "sentry")).toBe(false);
  });

  it("editing keeps workbench variable names", () => {
    actions.updateCredential("cloudflare-api", { envVar: "CF_TOKEN", hosts: ["api.cloudflare.com", "dash.cloudflare.com"] });
    expect(wb("scratch").credentials[0]!.envVar).toBe("CF_API_TOKEN");
    expect(getState().credentials.find((c) => c.name === "cloudflare-api")!.hosts).toContain("dash.cloudflare.com");
  });

  it("replacing a value records when, never what", () => {
    actions.rotateCredential("npm-read", "npm_secret_value");
    expect(getState().credentials.find((c) => c.name === "npm-read")!.rotated).toBeDefined();
    expect(JSON.stringify(getState())).not.toContain("npm_secret_value");
  });
});
