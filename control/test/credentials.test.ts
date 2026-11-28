import { describe, expect, it } from "vitest";
import { credentialHosts, envValue, envVarError, placeholder } from "../src/web/credentials";
import { recommendation } from "../src/web/grants";
import { CREDENTIALS, plans } from "../src/web/mock";
import { applyDecision, initialState } from "../src/web/store";

describe("credential env vars", () => {
  it("validates names", () => {
    expect(envVarError("CLOUDFLARE_API_TOKEN", [])).toBeUndefined();
    expect(envVarError("cloudflare", [])).toMatch(/Upper-case/);
    expect(envVarError("1TOKEN", [])).toMatch(/digit/);
    expect(envVarError("GH_TOKEN", [])).toMatch(/set by the workbench/);
    expect(envVarError("HTTPS_PROXY", [])).toMatch(/set by the workbench/);
    expect(envVarError("NPM_TOKEN", ["NPM_TOKEN"])).toMatch(/already uses/);
  });

  it("injected credentials only ever expose a placeholder", () => {
    const cf = CREDENTIALS.find((c) => c.name === "cloudflare-api")!;
    expect(envValue(cf)).toBe(placeholder("cloudflare-api"));
    const pg = CREDENTIALS.find((c) => c.name === "pg-staging")!;
    expect(envValue(pg)).not.toContain("placeholder");
  });

  it("brings its hosts into the allowlist", () => {
    expect(credentialHosts(["sentry", "npm-read"], CREDENTIALS)).toEqual(["sentry.io", "*.sentry.io", "registry.npmjs.org"]);
    expect(credentialHosts([], CREDENTIALS)).toEqual([]);
  });
});

describe("credential requests", () => {
  it("approving binds the credential to the workbench with an expiry", () => {
    const s = applyDecision(initialState(), "rq-4", { approve: true, expiry: "1h" });
    const cp = s.workbenches.find((w) => w.name === "cp")!;
    expect(cp.credentials).toHaveLength(1);
    expect(cp.credentials[0]).toMatchObject({ name: "cloudflare-api", envVar: "CLOUDFLARE_API_TOKEN", addedBy: "request", requestId: "rq-4" });
    expect(cp.credentials[0]!.expires).toBeDefined();
  });

  it("denying binds nothing", () => {
    const s = applyDecision(initialState(), "rq-4", { approve: false });
    expect(s.workbenches.find((w) => w.name === "cp")!.credentials).toEqual([]);
  });
});

describe("plan recommendations", () => {
  it("include credentials from the plan and the issue", () => {
    expect(recommendation("BooperNet/workbench", 8, plans).spec.credentials)
      .toEqual([{ name: "cloudflare-api", envVar: "CLOUDFLARE_API_TOKEN" }]);
    expect(recommendation("BooperNet/phone-remote", 15, plans).spec.credentials.map((c) => c.name)).toEqual(["sentry"]);
  });
});
