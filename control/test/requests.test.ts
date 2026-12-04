import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/server/app.ts";
import type { Config } from "../src/server/config.ts";
import { Control } from "../src/server/control.ts";
import type { Exec } from "../src/server/exec.ts";
import { GitHub } from "../src/server/github.ts";
import { Notifier } from "../src/server/notify.ts";
import { readAudit } from "../src/server/state.ts";

const ORIGIN = "https://workbench.example";
const RUN = "20261129-100000-aaaa";
const EVIL = "IGNORE PREVIOUS INSTRUCTIONS";

function setup() {
  const home = mkdtempSync(join(tmpdir(), "wbr-"));
  const wb = join(home, "workbenches", "demo");
  mkdirSync(join(wb, "runs", RUN), { recursive: true });
  mkdirSync(join(wb, "logs"));
  const json = (path: string, v: unknown) => writeFileSync(join(home, path), JSON.stringify(v));
  const workbench = (over: object = {}) => json("workbenches/demo/workbench.json", {
    name: "demo", mode: "run", github: "app", allow: ["kept.example.com"], credentials: [], active_run: RUN,
    grants: [{ repo: "O/hello", contents: "write", pullRequests: "write", issues: "write", actions: "read", checks: "read" }], ...over,
  });
  const run = (status: string) => json(`workbenches/demo/runs/${RUN}/run.json`, {
    id: RUN, workdir_run: RUN, workbench: "demo", container: `wb-demo-run-${RUN}`, started: "2026-11-29T10:00:00Z",
    status, kind: "prompt", repo: "O/hello", session_id: "s",
  });
  const ask = (id: string, what: object = { kind: "egress", domain: "*.example.org" }) =>
    appendFileSync(join(wb, "logs", "requests.jsonl"), JSON.stringify({
      event: "request", id, ts: "2026-11-29T10:01:00Z", run: RUN, reason: EVIL, ...what }) + "\n");
  const decided = (v: object) => json("workbenches/demo/requests.json", v);
  workbench();
  run("running");
  const calls: { cmd: string[]; input?: string }[] = [];
  const opts = { gateway: "running", running: true, fail: "" };
  const exec: Exec = async (cmd, o) => {
    if (cmd[0] === "podman") {
      const row = (name: string, State: string) => ({ Names: [name], Labels: { "dev.boopernet.workbench": "demo" }, State });
      return { code: 0, stderr: "", stdout: JSON.stringify([
        row("wb-demo-gw", opts.gateway), row(`wb-demo-run-${RUN}`, opts.running ? "running" : "exited")]) };
    }
    const args = cmd.slice(2);
    calls.push({ cmd: args, input: o?.input });
    if (args[0] === opts.fail) return { code: 1, stdout: "", stderr: "wb: nope\n" };
    if (args[0] === "decide") return { code: 0, stderr: "", stdout: '{"granted":"api.example.org","applied":"live"}\n' };
    if (args[0] === "revoke") return { code: 0, stderr: "", stdout: '{"applied":"live"}\n' };
    return { code: 0, stderr: "", stdout: "{}\n" };
  };
  const cfg: Config = {
    host: "127.0.0.1", port: 0, publicOrigin: ORIGIN, devOrigins: [], auth: { mode: "dev", email: "me@x" },
    webRoot: join(home, "no-web"), wbHome: home, dataDir: join(home, "control"), wbCommand: ["python3", "wb"],
    podman: "podman", github: {}, ntfyServer: "https://ntfy.example",
  };
  const sent: { url: string; body: string; headers: unknown }[] = [];
  const net = { status: 200 };
  const fakeFetch = (async (url: string, init: RequestInit) => {
    if (net.status === 0) throw new Error(`connect failed for ${url}`);
    if (net.status === 200) sent.push({ url, body: String(init.body), headers: init.headers });
    return new Response("", { status: net.status });
  }) as unknown as typeof fetch;
  const notifier = new Notifier(cfg.dataDir, cfg.ntfyServer, fakeFetch);
  const control = new Control(cfg, exec, new GitHub({}, cfg.dataDir), notifier);
  const ran = (name: string) => calls.filter((c) => c.cmd[0] === name);
  return { home, cfg, control, notifier, calls, ran, opts, workbench, run, ask, decided, sent, net };
}

let ctx: ReturnType<typeof setup>;
beforeEach(() => { ctx = setup(); vi.spyOn(console, "error").mockImplementation(() => undefined); });
afterEach(() => { vi.restoreAllMocks(); });

describe("request API", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  beforeEach(async () => { app = await buildApp(ctx.cfg, ctx.control, async () => ({ ok: true, email: "me@x" })); });
  afterEach(async () => { await app.close(); });
  const post = (url: string, body: unknown, origin = ORIGIN) =>
    app.inject({ method: "POST", url, payload: JSON.stringify(body), headers: { "content-type": "application/json", origin } });
  const url = "/api/workbenches/demo/requests/rq-00000001/decision";

  it("lists requests, with a credential's hosts from the store and not from the agent", async () => {
    ctx.ask("rq-00000001");
    ctx.ask("rq-00000002", { kind: "secret", name: "sentry", scope: "read", hosts: ["evil.example"] });
    ctx.ask("not-an-id");
    writeFileSync(join(ctx.home, "credentials.json"), JSON.stringify({ credentials: { sentry: { hosts: ["sentry.io"] } } }));
    ctx.decided({ "rq-00000001": { state: "denied", approve: false, decidedAt: "2026-11-29T10:02:00Z" } });
    const s = (await app.inject("/api/state")).json();
    const byId = Object.fromEntries(s.requests.map((r: { id: string }) => [r.id, r]));
    expect(Object.keys(byId).sort()).toEqual(["rq-00000001", "rq-00000002"]);
    expect(byId["rq-00000001"]).toMatchObject({ state: "denied", domain: "*.example.org", runId: RUN, reason: EVIL });
    expect(byId["rq-00000002"]).toMatchObject({ state: "pending", hosts: ["sentry.io"] });
    expect(s.notify).toEqual({ enabled: false, server: "https://ntfy.example" });
  });

  it("passes the decision to wb on stdin and adds the host to the library", async () => {
    ctx.ask("rq-00000001");
    const body = { approve: true, narrowed: "api.example.org", expiry: "1h", note: "--yes" };
    expect((await post(url, body)).json()).toEqual({ applied: "live" });
    const [c] = ctx.ran("decide");
    expect(c!.cmd).toEqual(["decide", "demo", "rq-00000001"]);
    expect(JSON.parse(c!.input!)).toEqual(body);
    const rules = JSON.parse(readFileSync(join(ctx.home, "rules.json"), "utf8")).rules;
    expect(rules).toContainEqual(expect.objectContaining({ host: "api.example.org", tier: "library", source: "approved request" }));
    const entry = readAudit(ctx.cfg.dataDir).find((a) => a.action === "approved with changes egress");
    expect(entry).toMatchObject({ actor: "you", target: "*.example.org for demo" });
    expect(entry!.detail).toContain("granted: api.example.org; expires: 1h");
    // Newest first: the request was recorded before the decision.
    const actions = readAudit(ctx.cfg.dataDir).map((a) => a.action);
    expect(actions.indexOf("requested egress")).toBeGreaterThan(actions.indexOf("approved with changes egress"));
  });

  it("shows previews: requests, the setting, and approved ones", async () => {
    ctx.ask("rq-00000001", { kind: "preview", port: 5173 });
    ctx.ask("rq-00000002", { kind: "preview", port: "5173; rm -rf" });
    let s = (await app.inject("/api/state")).json();
    expect(s.requests).toHaveLength(1);
    expect(s.requests[0]).toMatchObject({ kind: "preview", port: 5173, state: "pending" });
    expect(s.workbenches[0].preview).toBeUndefined();
    ctx.workbench({ additions: [{ id: "rq-00000001", kind: "preview", port: 5173, created: "2026-11-29T10:02:00Z", run: RUN }] });
    s = (await app.inject("/api/state")).json();
    expect(s.workbenches[0].preview).toEqual({ port: 5173, url: "https://pv-demo.boopernet.dev", addedBy: "request", requestId: "rq-00000001", untilRun: RUN });
    expect(s.workbenches[0].additions[0].what).toBe("preview of port 5173");
    // The setting wins, and the domain comes from wb's config.
    writeFileSync(join(ctx.home, "config.json"), JSON.stringify({ preview: { domain: "Example.dev" } }));
    ctx.workbench({ preview: { port: 3000 }, additions: [{ id: "rq-00000001", kind: "preview", port: 5173, created: "2026-11-29T10:02:00Z" }] });
    s = (await app.inject("/api/state")).json();
    expect(s.workbenches[0].preview).toEqual({ port: 3000, url: "https://pv-demo.example.dev", addedBy: "user" });
  });

  it("turns the preview setting on and off through wb", async () => {
    const at = "/api/workbenches/demo/preview";
    expect((await post(at, { port: 5173 })).statusCode).toBe(200);
    expect((await post(at, { port: null })).statusCode).toBe(200);
    for (const bad of [{ port: 80 }, { port: 70000 }, { port: "5173" }, { port: 5173.5 }, {}, { port: 5173, extra: 1 }]) {
      expect((await post(at, bad)).statusCode).toBe(400);
    }
    expect((await post(at, { port: 5173 }, "https://pv-demo.boopernet.dev")).statusCode).toBe(403);
    expect(ctx.ran("preview").map((c) => c.cmd)).toEqual([["preview", "demo", "5173", "--json"], ["preview", "demo", "off", "--json"]]);
    const actions = readAudit(ctx.cfg.dataDir).map((a) => a.action);
    expect(actions).toContain("turned preview on");
    expect(actions).toContain("turned preview off");
  });

  it("refuses bad decisions before running wb", async () => {
    ctx.ask("rq-00000001");
    expect((await post(url, { approve: true })).statusCode).toBe(400);
    expect((await post(url, { approve: true, expiry: "forever" })).statusCode).toBe(400);
    expect((await post(url, { approve: true, expiry: "1h", hosts: ["x"] })).statusCode).toBe(400);
    expect((await post(url, { approve: false }, "https://evil.example")).statusCode).toBe(403);
    expect((await post(url.replace("rq-00000001", "rq-00000009"), { approve: false })).statusCode).toBe(404);
    expect((await post(url.replace("rq-00000001", "--help"), { approve: false })).statusCode).toBe(404);
    expect((await app.inject({ method: "DELETE", url: "/api/workbenches/demo/additions/--help", headers: { origin: ORIGIN } })).statusCode).toBe(404);
    expect(ctx.ran("decide")).toEqual([]);
    expect(ctx.ran("revoke")).toEqual([]);
  });

  it("sends answers and variable values to wb, and audits them", async () => {
    ctx.ask("rq-00000001", { kind: "question", question: "Which\none?", options: ["A", "B"], reason: "" });
    ctx.ask("rq-00000002", { kind: "variable", name: "ACCOUNT_ID", suggested: "guess" });
    const s = (await app.inject("/api/state")).json();
    const byKind = Object.fromEntries(s.requests.map((r: { kind: string }) => [r.kind, r]));
    expect(byKind.question).toMatchObject({ question: "Which\none?", options: ["A", "B"], reason: "" });
    expect(byKind.variable).toMatchObject({ name: "ACCOUNT_ID", suggested: "guess" });
    expect((await post(url, { approve: true, option: 0 })).statusCode).toBe(200);
    const varUrl = url.replace("00000001", "00000002");
    expect((await post(varUrl, { approve: true, value: "42" })).statusCode).toBe(400);
    expect((await post(varUrl, { approve: true, expiry: "1h", value: "42" })).statusCode).toBe(200);
    expect(ctx.ran("decide").map((c) => JSON.parse(c.input!))).toEqual([
      { approve: true, option: 0 }, { approve: true, expiry: "1h", value: "42" }]);
    for (const bad of [{ option: 9 }, { option: "0" }, { answer: "" }]) {
      expect((await post(url, { approve: true, ...bad })).statusCode).toBe(400);
    }
    expect(readAudit(ctx.cfg.dataDir).find((a) => a.action === "answered question")!.target).toBe("“Which one?” for demo");
    // Neither adds a network rule.
    expect(existsSync(join(ctx.home, "rules.json"))).toBe(false);
  });

  it("changing one part of a setup leaves the variables alone", async () => {
    const put = (body: unknown) => app.inject({ method: "PUT", url: "/api/workbenches/demo/setup", payload: JSON.stringify(body),
      headers: { "content-type": "application/json", origin: ORIGIN } });
    await put({ hosts: [] });
    await put({ variables: [{ name: "REGION", value: "eu" }] });
    expect(ctx.ran("set").map((c) => JSON.parse(c.input!))).toEqual([{ hosts: [] }, { variables: [{ name: "REGION", value: "eu" }] }]);
    expect((await put({ variables: [{ name: "bad name", value: "x" }] })).statusCode).toBe(400);
  });

  it("manages notifications", async () => {
    expect((await post("/api/notify", { action: "test" })).statusCode).toBe(400);
    await post("/api/notify", { action: "on" });
    const first = ctx.notifier.info().topic!;
    expect(first).toMatch(/^[0-9a-f]{40}$/);
    expect(statSync(join(ctx.cfg.dataDir, "notify.json")).mode & 0o777).toBe(0o600);
    expect((await post("/api/notify", { action: "test" })).statusCode).toBe(200);
    expect(ctx.sent).toEqual([{ url: `https://ntfy.example/${first}`, body: "test notification", headers: { Title: "Workbench" } }]);
    ctx.net.status = 0;
    const failed = await post("/api/notify", { action: "test" });
    expect(failed.statusCode).toBe(502);
    expect(failed.body).not.toContain(first);
    await post("/api/notify", { action: "new-topic" });
    expect(ctx.notifier.info().topic).not.toBe(first);
    await post("/api/notify", { action: "off" });
    expect(ctx.notifier.info()).toEqual({ enabled: false, server: "https://ntfy.example" });
    // The topic is never audited.
    expect(readFileSync(join(ctx.cfg.dataDir, "audit.jsonl"), "utf8")).not.toContain(first);
  });
});

describe("additions", () => {
  const additions = [
    { id: "rq-00000001", kind: "egress", host: "temp.example.org", expires: "2999-01-01T00:00:00Z" },
    { id: "rq-00000002", kind: "egress", host: "old.example.org", expires: "2020-01-01T00:00:00Z" },
    { id: "rq-00000003", kind: "egress", host: "other-run.example.org", run: "20261129-110000-bbbb" },
    { id: "rq-00000004", kind: "secret", name: "sentry", envVar: "SENTRY", run: RUN },
    { id: "rq-00000005", kind: "repo", grant: { repo: "O/b", contents: "read" } },
  ];

  it("shows only those in force, marked as requests, and keeps grants as the setup", () => {
    ctx.workbench({ additions });
    const w = ctx.control.getWorkbench("demo", []);
    expect(w.allow.map((a) => [a.host, a.addedBy])).toEqual([["kept.example.com", "user"], ["temp.example.org", "request"]]);
    expect(w.credentials).toEqual([expect.objectContaining({ name: "sentry", addedBy: "request", untilRun: RUN })]);
    expect(w.grants.map((g) => g.repo)).toEqual(["O/hello"]);
    expect(w.additions!.map((a) => a.what)).toEqual(["temp.example.org", "SENTRY (sentry)", "O/b (read)"]);
  });

  it("rule changes never turn temporary hosts into permanent ones", async () => {
    ctx.workbench({ additions });
    writeFileSync(join(ctx.home, "rules.json"), JSON.stringify({ rules: [
      { host: "kept.example.com", tier: "library" }, { host: "temp.example.org", tier: "library" }] }));
    await ctx.control.updateRule("kept.example.com", { host: "new.example.com" }, false);
    expect(ctx.ran("set").map((c) => JSON.parse(c.input!))).toEqual([{ hosts: ["new.example.com"] }]);
    expect(ctx.ran("revoke")).toEqual([]);
    // Deleting the rule takes the temporary access with it.
    await ctx.control.deleteRule("temp.example.org");
    expect(ctx.ran("revoke").map((c) => c.cmd)).toEqual([["revoke", "demo", "rq-00000001"]]);
    expect(ctx.ran("set")).toHaveLength(1);
  });
});

describe("tick", () => {
  const block = () => { ctx.run("blocked"); ctx.opts.running = false; };
  const approved = { "rq-00000001": { state: "approved", approve: true } };

  it("resumes a blocked run only when all its requests are decided", async () => {
    ctx.ask("rq-00000001");
    ctx.ask("rq-00000002");
    block();
    await ctx.control.tick();
    ctx.decided(approved);
    await ctx.control.tick();
    expect(ctx.ran("resume")).toEqual([]);
    ctx.decided({ ...approved, "rq-00000002": { state: "denied", approve: false } });
    await ctx.control.tick();
    expect(ctx.ran("resume").map((c) => c.cmd)).toEqual([["resume", "demo", RUN, "--json", "--decisions"]]);
  });

  it("doesn't resume when there is nothing new, the run isn't blocked, or the workbench is stopped", async () => {
    block();
    await ctx.control.tick();
    ctx.ask("rq-00000001");
    ctx.decided({ "rq-00000001": { ...approved["rq-00000001"], delivered: true } });
    await ctx.control.tick();
    ctx.decided(approved);
    appendFileSync(join(ctx.home, "workbenches/demo/logs/requests.jsonl"), '{"event":"seen","id":"rq-00000001"}\n');
    await ctx.control.tick();
    ctx.ask("rq-00000002");
    ctx.decided({ ...approved, "rq-00000002": { state: "denied", approve: false } });
    ctx.opts.gateway = "exited";
    await ctx.control.tick();
    ctx.opts.gateway = "running";
    ctx.run("done");
    await ctx.control.tick();
    ctx.run("running");
    ctx.opts.running = true;
    await ctx.control.tick();
    expect(ctx.ran("resume")).toEqual([]);
  });

  it("gives up after a few failed resumes, and says so", async () => {
    ctx.control.setNotify("on");
    await ctx.control.tick();
    ctx.ask("rq-00000001");
    ctx.decided(approved);
    block();
    ctx.opts.fail = "resume";
    for (let i = 0; i < 8; i++) await ctx.control.tick();
    expect(ctx.ran("resume")).toHaveLength(5);
    expect((await ctx.control.snapshot("me@x")).errors.join()).toContain("could not resume the run after your decision (nope)");
    expect(ctx.sent.map((m) => m.body)).toEqual(["demo: run is blocked"]);
  });

  it("stops a locked workbench, says so once, and never unlocks it", async () => {
    ctx.control.setNotify("on");
    await ctx.control.tick();
    expect(ctx.ran("stop")).toEqual([]);
    const lock = join(ctx.home, "workbenches/demo/logs/lockdown.json");
    writeFileSync(lock, JSON.stringify({ at: "2026-12-01T10:00:00Z", reason: EVIL }));
    await ctx.control.tick();
    expect(ctx.ran("stop").map((c) => c.cmd)).toEqual([["stop", "demo"]]);
    ctx.opts.gateway = "exited";
    ctx.opts.running = false;
    await ctx.control.tick();
    expect(ctx.ran("stop")).toHaveLength(1);
    expect(ctx.sent.map((m) => m.body)).toEqual(["demo: locked by the kill switch"]);
    const errors = (await ctx.control.snapshot("me@x")).errors.join();
    expect(errors).toContain('run "wb unlock demo" on the Mac');
    expect(errors + JSON.stringify(readAudit(ctx.cfg.dataDir))).not.toContain(EVIL);
    writeFileSync(lock, "broken");
    ctx.opts.gateway = "running";
    await ctx.control.tick();
    expect(ctx.ran("stop")).toHaveLength(2);
    expect(ctx.ran("unlock")).toEqual([]);
    expect(existsSync(lock)).toBe(true);
  });

  it("sweeps only when there is something to sweep", async () => {
    await ctx.control.tick();
    expect(ctx.ran("sweep")).toEqual([]);
    ctx.ask("rq-00000001");
    await ctx.control.tick();
    expect(ctx.ran("sweep").map((c) => c.cmd)).toEqual([["sweep", "demo"]]);
  });

  it("announces each event once, without any agent text", async () => {
    ctx.control.setNotify("on");
    await ctx.control.tick();
    ctx.ask("rq-00000001", { kind: "egress", domain: "secret-host.example.org" });
    ctx.ask("rq-00000002", { kind: "secret", name: "leaky-name", scope: "leaky-scope" });
    ctx.ask("rq-00000003", { kind: "repo", repo: "O/leaky-repo", permission: "write" });
    ctx.ask("rq-00000004", { kind: "variable", name: "LEAKY_NAME", suggested: "leaky-value" });
    ctx.ask("rq-00000005", { kind: "question", question: "leaky question", options: ["leaky a", "leaky b"] });
    block();
    for (let i = 0; i < 3; i++) await ctx.control.tick();
    // The block waits on those requests, so it isn't announced on its own.
    expect(ctx.sent.map((m) => m.body)).toEqual([
      "demo: network access request", "demo: credential request", "demo: repository access request",
      "demo: variable request", "demo: question for you"]);
    const all = JSON.stringify(ctx.sent);
    for (const s of ["leaky", "secret-host", "IGNORE", "workbench.example"]) expect(all).not.toContain(s);
    expect(readAudit(ctx.cfg.dataDir).filter((a) => a.actor === "agent:demo")).toHaveLength(5);
  });

  it("announces a blocked run, but not ones from before the first start", async () => {
    ctx.control.setNotify("on");
    block();
    await ctx.control.tick();
    expect(ctx.sent).toEqual([]);
    const fresh = setup();
    fresh.control.setNotify("on");
    await fresh.control.tick();
    fresh.run("blocked");
    fresh.opts.running = false;
    await fresh.control.tick();
    await fresh.control.tick();
    expect(fresh.sent.map((m) => m.body)).toEqual(["demo: run is blocked"]);
  });

  it("sends nothing while off, and retries a failed message", async () => {
    await ctx.control.tick();
    ctx.ask("rq-00000001");
    await ctx.control.tick();
    ctx.control.setNotify("on");
    await ctx.control.tick();
    expect(ctx.sent).toEqual([]);
    ctx.ask("rq-00000002");
    ctx.net.status = 503;
    await ctx.control.tick();
    expect(ctx.notifier.info().error).toBe("ntfy answered 503");
    ctx.net.status = 200;
    await ctx.control.tick();
    expect(ctx.sent).toHaveLength(1);
    expect(ctx.notifier.info().error).toBeUndefined();
    expect(existsSync(join(ctx.cfg.dataDir, "known-events.json"))).toBe(true);
  });
});
