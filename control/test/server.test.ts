import { createPublicKey, createVerify, generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/server/app.ts";
import type { Config } from "../src/server/config.ts";
import { Control } from "../src/server/control.ts";
import type { Exec } from "../src/server/exec.ts";
import { appJwt, GitHub, githubStatus } from "../src/server/github.ts";
import { gatewayEvents, parseStream, threadRun, toRun } from "../src/server/state.ts";

const ORIGIN = "https://workbench.example";

function setup() {
  const home = mkdtempSync(join(tmpdir(), "wbc-"));
  mkdirSync(join(home, "workbenches", "demo", "runs", "20261128-201917-2709"), { recursive: true });
  writeFileSync(join(home, "config.json"), JSON.stringify({ base_allow: ["api.anthropic.com"], run_memory: "1g" }));
  writeFileSync(join(home, "workbenches", "demo", "workbench.json"), JSON.stringify({
    name: "demo", mode: "run", github: "app", allow: ["example.org"], log_only: false, created: "2026-11-28T00:00:00Z",
    grants: [{ repo: "O/hello", contents: "write", pullRequests: "write", issues: "write", actions: "read", checks: "read" }],
    credentials: [],
  }));
  writeFileSync(join(home, "workbenches", "demo", "runs", "20261128-201917-2709", "run.json"), JSON.stringify({
    id: "20261128-201917-2709", workbench: "demo", container: "wb-demo-run-20261128-201917-2709", started: "2026-11-28T20:19:18Z",
    status: "pr-opened", kind: "issue", repo: "O/hello", issue: 4, pr: "https://github.com/O/hello/pull/5", num_turns: 3,
    usage: { input_tokens: 6, output_tokens: 803 },
  }));
  const calls: { cmd: string[]; input?: string }[] = [];
  const exec: Exec = async (cmd, opts) => {
    calls.push({ cmd, input: opts?.input });
    if (cmd[0] === "podman") {
      return { code: 0, stderr: "", stdout: JSON.stringify([{ Names: ["wb-demo-gw"], Labels: { "dev.boopernet.workbench": "demo" }, State: "running" }]) };
    }
    if (cmd.includes("create")) return { code: 0, stderr: "", stdout: '{"name":"x"}\n' };
    if (cmd.includes("resume")) return { code: 0, stderr: "", stdout: `{"id":"${cmd.includes("planner") ? "20261130-100000-aaaa" : "20261128-201917-2709"}"}\n` };
    if (cmd.includes("set")) return { code: 0, stderr: "", stdout: '{"applied":"live"}\n' };
    if (cmd.includes("destroy")) return { code: 1, stderr: "wb: no workbench named 'gone'\n", stdout: "" };
    return { code: 0, stderr: "", stdout: "{}\n" };
  };
  const cfg: Config = {
    host: "127.0.0.1", port: 0, publicOrigin: ORIGIN, devOrigins: [], auth: { mode: "dev", email: "me@x" },
    webRoot: join(home, "no-web"), wbHome: home, dataDir: join(home, "control"), wbCommand: ["python3", "wb"],
    podman: "podman", github: {}, ntfyServer: "https://ntfy.example",
  };
  const control = new Control(cfg, exec, new GitHub({}, cfg.dataDir));
  return { cfg, control, calls, home };
}

describe("API", () => {
  let ctx: ReturnType<typeof setup>;
  let allowed = true;
  let app: Awaited<ReturnType<typeof buildApp>>;
  beforeEach(async () => {
    ctx = setup();
    allowed = true;
    app = await buildApp(ctx.cfg, ctx.control, async () => (allowed ? { ok: true, email: "me@x" } : { ok: false, reason: "no" }));
  });
  afterEach(async () => { await app.close(); });

  const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
    app.inject({ method: "POST", url, payload: JSON.stringify(body), headers: { "content-type": "application/json", origin: ORIGIN, ...headers } });

  it("healthz needs no identity; everything else does", async () => {
    allowed = false;
    expect((await app.inject("/healthz")).statusCode).toBe(200);
    expect((await app.inject("/api/state")).statusCode).toBe(403);
    expect((await app.inject("/")).statusCode).toBe(403);
  });

  it("serves state from WB_HOME and container state", async () => {
    const r = await app.inject("/api/state");
    expect(r.statusCode).toBe(200);
    const s = r.json();
    expect(s.workbenches[0]).toMatchObject({ name: "demo", mode: "headless", state: "idle", gateway: "running", repos: ["O/hello"] });
    expect(s.runs[0]).toMatchObject({ status: "pr-opened", issue: 4, turns: 3, usage: { outputTokens: 803 } });
    expect(s.rules.map((x: { host: string }) => x.host)).toEqual(["api.anthropic.com"]);
    expect(s.errors.join()).toMatch(/GitHub App is not configured/);
  });

  it("writes need our Origin, and JSON when there is a body", async () => {
    expect((await post("/api/rules", { host: "a.example.com", tier: "library" }, { origin: "https://evil.example" })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: "/api/rules", payload: "host=a", headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" } })).statusCode).toBe(415);
    expect((await app.inject({ method: "DELETE", url: "/api/rules/nope.example.com", headers: { origin: ORIGIN } })).statusCode).toBe(404);
    expect((await app.inject({ method: "DELETE", url: "/api/rules/nope.example.com" })).statusCode).toBe(403);
  });

  it("validates input before running wb", async () => {
    const grant = { repo: "O/hello", contents: "read", pullRequests: "none", issues: "none", actions: "none", checks: "none" };
    for (const name of ["--yes", "Bad", "a".repeat(21)]) {
      expect((await post("/api/workbenches", { name, spec: { grants: [grant], hosts: [], credentials: [] } })).statusCode).toBe(400);
    }
    expect((await post("/api/workbenches", { name: "x", spec: { grants: [{ ...grant, actions: "write" }], hosts: [], credentials: [] } })).statusCode).toBe(400);
    expect((await post("/api/workbenches", { name: "x", spec: { grants: [], hosts: [], credentials: [] } })).statusCode).toBe(400);
    expect(ctx.calls.filter((c) => c.cmd.includes("create"))).toHaveLength(0);
  });

  it("creates through wb with the spec on stdin", async () => {
    const grant = { repo: "O/hello", contents: "read", pullRequests: "none", issues: "none", actions: "none", checks: "none" };
    await post("/api/workbenches", { name: "x", spec: { grants: [grant], hosts: ["example.org"], credentials: [] } });
    const c = ctx.calls.find((x) => x.cmd.includes("create"))!;
    expect(c.cmd).toEqual(["python3", "wb", "create", "x", "--mode", "run", "--spec", "-", "--json"]);
    expect(JSON.parse(c.input!)).toMatchObject({ grants: [grant], hosts: ["example.org"], logOnly: false });
  });

  it("creates interactive workbenches, without a model or a first run", async () => {
    const grant = { repo: "O/hello", contents: "read", pullRequests: "none", issues: "none", actions: "none", checks: "none" };
    const spec = { grants: [grant], hosts: [], credentials: [] };
    await post("/api/workbenches", { name: "pair", spec, mode: "interactive", preview: 5173 });
    const c = ctx.calls.find((x) => x.cmd.includes("create"))!;
    expect(c.cmd).toEqual(["python3", "wb", "create", "pair", "--mode", "rc", "--preview=5173", "--spec", "-", "--json"]);
    const before = ctx.calls.length;
    expect((await post("/api/workbenches", { name: "pair2", spec, mode: "interactive", model: "opus" })).statusCode).toBe(400);
    expect((await post("/api/workbenches", { name: "pair3", spec, mode: "interactive", startPrompt: "go" })).statusCode).toBe(400);
    expect((await post("/api/workbenches", { name: "pair4", spec, mode: "rc" })).statusCode).toBe(400);
    expect(ctx.calls.slice(before).filter((x) => x.cmd.includes("create"))).toHaveLength(0);
  });

  it("keeps the login console to interactive workbenches and fixed keys", async () => {
    // demo is headless: no login, no console.
    expect((await post("/api/workbenches/demo/login", {})).statusCode).toBe(409);
    expect((await app.inject("/api/workbenches/demo/console")).statusCode).toBe(409);
    expect((await post("/api/workbenches/demo/console/keys", { key: "Enter" })).statusCode).toBe(409);
    for (const key of ["C-c", "ls\n", "y; rm -rf /", ""]) {
      expect((await post("/api/workbenches/demo/console/keys", { key })).statusCode).toBe(400);
    }
    expect((await post("/api/workbenches/demo/login/code", { code: "x", extra: 1 })).statusCode).toBe(400);
    expect((await post("/api/workbenches/--help/login", {})).statusCode).toBe(404);
    expect(ctx.calls.filter((x) => x.cmd.includes("exec"))).toHaveLength(0);
  });

  it("rate-limits the console's routes", async () => {
    const codes: number[] = [];
    for (let i = 0; i < 32; i++) codes.push((await app.inject("/api/workbenches/demo/console")).statusCode);
    expect(codes.slice(0, 30).every((c) => c === 409)).toBe(true);
    expect(codes.slice(30)).toEqual([429, 429]);
    // Other routes aren't limited.
    for (let i = 0; i < 40; i++) expect((await app.inject("/api/state")).statusCode).toBe(200);
  });

  it("shows the planner's proposals, and refines or rejects them", async () => {
    const dir = join(ctx.home, "workbenches", "planner");
    const run = "20261130-100000-aaaa";
    mkdirSync(join(dir, "runs", run), { recursive: true });
    mkdirSync(join(dir, "logs"), { recursive: true });
    writeFileSync(join(dir, "workbench.json"), JSON.stringify({ name: "planner", mode: "run", role: "planner", github: "app", allow: [], grants: [], credentials: [] }));
    writeFileSync(join(dir, "runs", run, "run.json"), JSON.stringify({ id: run, workbench: "planner", container: `wb-planner-run-${run}`, started: "2026-11-30T10:00:00Z", status: "done", kind: "plan", repo: "O/hello", session_id: "s" }));
    const proposal = { title: "T", summary: "S", issues: [], workbench: {}, needs: { credentials: [], hosts: [], manual: [], outside: [] }, risks: [], questions: [] };
    const line = (id: string, revision: number) => JSON.stringify({ event: "proposal", id, run, revision, ts: "2026-11-30T10:00:00Z", proposal }) + "\n";
    writeFileSync(join(dir, "logs", "proposals.jsonl"), line("pp-00000001", 1) + line("pp-00000002", 2));
    const state = (await app.inject("/api/state")).json();
    expect(state.proposals).toMatchObject([{ id: "pp-00000002", revision: 2, status: "draft", run }]);
    expect(state.workbenches.find((w: { name: string }) => w.name === "planner").role).toBe("planner");
    expect((await post("/api/planner/proposals/pp-00000001/reject", {})).statusCode).toBe(404); // replaced
    expect((await post("/api/planner/proposals/pp-00000002/refine", { feedback: " " })).statusCode).toBe(400);
    expect((await post("/api/planner/proposals/pp-00000002/refine", { feedback: "Split issue 2" })).statusCode).toBe(200);
    const c = ctx.calls.find((x) => x.cmd.includes("resume"))!;
    expect(c.cmd.slice(2, 4)).toEqual(["resume", "planner"]);
    expect(c.input).toContain("Split issue 2");
    expect((await post("/api/planner/proposals/pp-00000002/reject", {})).statusCode).toBe(200);
    expect((await app.inject("/api/state")).json().proposals[0].status).toBe("rejected");
    expect((await post("/api/planner/proposals/pp-00000002/refine", { feedback: "again" })).statusCode).toBe(409);
    expect((await post("/api/planner/runs", { brief: "x", repos: [] })).statusCode).toBe(400);
    const audit = (await app.inject("/api/state")).json().audit.map((a: { action: string }) => a.action);
    expect(audit).toEqual(expect.arrayContaining(["refined plan proposal", "rejected plan proposal"]));
  });

  it("sends a resume answer on stdin, never as arguments", async () => {
    await post("/api/workbenches/demo/runs/20261128-201917-2709/resume", { message: "--yes open a roadmap issue" });
    const c = ctx.calls.find((x) => x.cmd.includes("resume"))!;
    expect(c.cmd).toEqual(["python3", "wb", "resume", "demo", "20261128-201917-2709", "--json", "--stdin"]);
    expect(c.input).toBe("--yes open a roadmap issue");
  });

  it("starts runs from a prompt, an issue, or both; the prompt goes on stdin", async () => {
    await post("/api/workbenches/demo/runs", { prompt: "--yes open a roadmap issue" });
    let c = ctx.calls.filter((x) => x.cmd.includes("run")).pop()!;
    expect(c.cmd).toEqual(["python3", "wb", "run", "demo", "--by", "user", "--json", "--prompt-stdin"]);
    expect(c.input).toBe("--yes open a roadmap issue");
    await post("/api/workbenches/demo/runs", { repo: "O/hello", issue: 4, prompt: "README only" });
    c = ctx.calls.filter((x) => x.cmd.includes("run")).pop()!;
    expect(c.cmd).toContain("--issue=O/hello#4");
    expect(c.input).toBe("README only");
    const before = ctx.calls.length;
    expect((await post("/api/workbenches/demo/runs", {})).statusCode).toBe(400);
    expect((await post("/api/workbenches/demo/runs", { issue: 4 })).statusCode).toBe(400);
    expect((await post("/api/workbenches/demo/runs", { prompt: "x".repeat(8001) })).statusCode).toBe(400);
    expect((await post("/api/workbenches/demo/runs", { repo: "O/other", issue: 1 })).statusCode).toBe(400);
    expect(ctx.calls.slice(before).some((x) => x.cmd.includes("run"))).toBe(false);
  });

  it("reports wb errors as 400 with wb's message", async () => {
    const r = await app.inject({ method: "DELETE", url: "/api/workbenches/gone", headers: { origin: ORIGIN } });
    expect(r.statusCode).toBe(404); // not in WB_HOME: rejected before wb runs
    const r2 = await post("/api/workbenches/demo/runs/20261128-201917-2709/resume", { message: "" });
    expect(r2.statusCode).toBe(400);
  });

  it("audits changes", async () => {
    await post("/api/rules", { host: "new.example.com", tier: "library" });
    const a = (await app.inject("/api/state")).json().audit;
    expect(a[0]).toMatchObject({ actor: "you", action: "added library host", target: "new.example.com" });
  });

  it("rejects review of repos the App doesn't manage", async () => {
    const r = await post("/api/pulls/O/other/1/review", { kind: "approve" });
    expect(r.statusCode).toBe(503); // GitHub not configured here, so nothing is managed
  });
});

describe("resumed runs", () => {
  it("a resumed run stays one run: latest round's status, totals summed", async () => {
    const ctx = setup();
    const dir = join(ctx.home, "workbenches", "demo", "runs");
    const run = (id: string, extra: object) => {
      mkdirSync(join(dir, id), { recursive: true });
      writeFileSync(join(dir, id, "run.json"), JSON.stringify({ id, workbench: "demo", container: "c", started: "2026-11-28T21:00:00Z", repo: "O/hello", issue: 7, ...extra }));
    };
    run("20261128-210000-aaaa", { status: "blocked", detail: "which issue?", num_turns: 3, usage: { output_tokens: 100 }, session_id: "s1" });
    run("20261128-210500-bbbb", { status: "blocked", kind: "resume", resumes: "20261128-210000-aaaa", detail: "and then?", num_turns: 2, usage: { output_tokens: 50 }, session_id: "s1" });
    run("20261128-210900-dddd", { status: "done", kind: "resume", resumes: "20261128-210500-bbbb", detail: "opened #7", num_turns: 1, usage: { output_tokens: 10 }, session_id: "s1" });
    run("20261128-211000-cccc", { status: "blocked", detail: "still waiting" });
    const runs = ctx.control.state.runs("demo").filter((r) => r.id !== "20261128-201917-2709");
    expect(runs.map((r) => r.id)).toEqual(["20261128-211000-cccc", "20261128-210000-aaaa"]);
    const t = runs[1]!;
    expect(t).toMatchObject({ status: "done", detail: "opened #7", rounds: 3, turns: 6, issue: 7, kind: "issue" });
    expect(t.usage!.outputTokens).toBe(160);
    expect(runs[0]).toMatchObject({ status: "blocked", rounds: 1 });
    // Every round's id finds the same run.
    expect(ctx.control.state.thread("demo", "20261128-210500-bbbb")![0]!.id).toBe("20261128-210000-aaaa");
  });
});

describe("PR, question, answer, second PR, DONE", () => {
  it("is one run whose status and PRs follow each round", () => {
    const ctx = setup();
    const d2 = join(ctx.home, "workbenches", "demo", "runs");
    const r = (id: string, extra: object) => { mkdirSync(join(d2, id), { recursive: true }); writeFileSync(join(d2, id, "run.json"), JSON.stringify({ id, workbench: "demo", container: "c", started: "2026-11-28T22:00:00Z", repo: "O/hello", issue: 8, session_id: "s", ...extra })); };
    const get = () => ctx.control.state.runs("demo").find((x) => x.issue === 8)!;
    r("20261128-220000-aaaa", { status: "pr-opened", pr: "https://github.com/O/hello/pull/1" });
    expect(get()).toMatchObject({ status: "pr-opened", rounds: 1, prs: ["https://github.com/O/hello/pull/1"] });
    r("20261128-220100-bbbb", { status: "blocked", kind: "resume", resumes: "20261128-220000-aaaa", detail: "Which colour?" });
    expect(get()).toMatchObject({ status: "blocked", detail: "Which colour?", rounds: 2, prs: ["https://github.com/O/hello/pull/1"] });
    r("20261128-220200-cccc", { status: "pr-opened", kind: "resume", resumes: "20261128-220100-bbbb", pr: "https://github.com/O/hello/pull/2" });
    expect(get()).toMatchObject({ status: "pr-opened", pr: "https://github.com/O/hello/pull/2", rounds: 3, prs: ["https://github.com/O/hello/pull/1", "https://github.com/O/hello/pull/2"] });
    r("20261128-220300-dddd", { status: "done", kind: "resume", resumes: "20261128-220200-cccc", detail: "all merged" });
    expect(get()).toMatchObject({ status: "done", detail: "all merged", rounds: 4, prs: ["https://github.com/O/hello/pull/1", "https://github.com/O/hello/pull/2"] });
  });
});

describe("run streams", () => {
  it("parses stream-json into run events", () => {
    const lines = [
      '{"type":"workbench","msg":"cloning O/hello"}',
      '{"type":"system","subtype":"init","session_id":"s1","model":"m"}',
      '{"type":"assistant","message":{"content":[{"type":"text","text":"Looking"},{"type":"tool_use","name":"Bash","input":{"command":"ls"}}]}}',
      '{"type":"user","message":{"content":[{"type":"tool_result","content":"a b","is_error":false}]}}',
      '{"type":"result","subtype":"success","result":"Done.\\n\\nBLOCKED: need a token"}',
      "not json",
    ];
    const ev = parseStream(lines, "2026-11-28T00:00:00Z");
    expect(ev.map((e) => e.type)).toEqual(["workbench", "workbench", "text", "tool", "tool_result", "result"]);
    expect(ev[5]).toMatchObject({ status: "blocked" });
  });

  it("reads DONE as done", () => {
    const ev = parseStream(['{"type":"result","subtype":"success","result":"Opened #7.\\nDONE: opened the roadmap issue"}'], "t");
    expect(ev[0]).toMatchObject({ type: "result", status: "done" });
  });

  it("keeps gateway decisions inside the run window", () => {
    const e = [
      { ts: "2026-11-28T00:00:05Z", workbench: "d", action: "deny" as const, host: "evil.example" },
      { ts: "2026-11-28T00:00:06Z", workbench: "d", action: "passthrough" as const, host: "api.anthropic.com" },
      { ts: "2026-11-28T01:00:00Z", workbench: "d", action: "inject" as const, host: "api.github.com" },
    ];
    expect(gatewayEvents(e, "2026-11-28T00:00:00Z", "2026-11-28T00:10:00Z")).toHaveLength(1);
  });

  it("a result ending in PR is pr-opened, not done", () => {
    const ev = parseStream(['{"type":"result","subtype":"success","result":"Done.\\nPR: https://github.com/O/r/pull/1"}'], "t");
    expect(ev.at(-1)).toMatchObject({ type: "result", status: "pr-opened" });
  });

  it("collects every round's PR and keeps the last as pr", () => {
    const raw = (id: string, status: string, pr?: string) => ({ id, workbench: "d", container: "c", started: "t", status, pr });
    const t = threadRun([raw("a", "pr-opened", "https://x/pull/1"), raw("b", "pr-opened", "https://x/pull/2"), raw("c", "pr-opened", "https://x/pull/2")]);
    expect(t.prs).toEqual(["https://x/pull/1", "https://x/pull/2"]);
    expect(t.pr).toBe("https://x/pull/2");
    expect(t.status).toBe("pr-opened");
    expect(threadRun([raw("a", "pr-opened", "https://x/pull/1"), raw("b", "blocked")]).prs).toEqual(["https://x/pull/1"]);
    expect(toRun(raw("z", "running")).prs).toEqual([]);
  });

  it("maps unknown statuses to failed", () => {
    expect(toRun({ id: "x", workbench: "d", container: "c", started: "t", status: "unknown" }).status).toBe("failed");
  });
});

describe("GitHub App JWT", () => {
  it("is RS256 over header.payload with the App as issuer", () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    const jwt = appJwt("123", pem, 1_800_000_000_000);
    const [h, p, sig] = jwt.split(".");
    const v = createVerify("RSA-SHA256");
    v.update(`${h}.${p}`);
    expect(v.verify(createPublicKey(pem), Buffer.from(sig!, "base64url"))).toBe(true);
    const payload = JSON.parse(Buffer.from(p!, "base64url").toString());
    expect(payload).toMatchObject({ iss: "123" });
    expect(payload.exp - payload.iat).toBeLessThanOrEqual(600);
  });
});

describe("PR review", () => {
  const HEAD = "a".repeat(40), PUSHED = "b".repeat(40);
  function withGithub(author: string, me = "me", over: object = {}, after: object | Error = {}, dismissFails = false) {
    const ctx = setup();
    const calls: string[] = [];
    const gh = {
      canRead: true, canConnect: true,
      repos: async () => [{ repo: "O/hello", private: true, description: "" }],
      connected: () => me,
      pullInfo: async () => {
        const approved = calls.some((c) => c.startsWith("approve"));
        if (approved && after instanceof Error) throw after;
        return { author, fork: false, head: HEAD, base: "main", open: true, ...over, ...(approved ? after : {}) };
      },
      approve: async (_e: string, _r: string, _n: number, head: string) => { calls.push(`approve ${head}`); return 77; },
      requestChanges: async () => { calls.push("changes"); },
      dismissReview: async (_e: string, _r: string, _n: number, id: number) => { calls.push(`dismiss ${id}`); if (dismissFails) throw new Error("no"); },
      merge: async (_e: string, _r: string, _n: number, head: string) => { calls.push(`merge ${head}`); },
      closePull: async (_e: string, _r: string, n: number, comment?: string) => { calls.push(`close ${n} ${comment ?? "-"}`); },
    } as unknown as GitHub;
    const control = new Control(ctx.cfg, async () => ({ code: 0, stdout: "[]", stderr: "" }), gh);
    return { control, calls };
  }

  it("approves then merges someone else's PR", async () => {
    const { control, calls } = withGithub("boopernet-workbench[bot]");
    expect(await control.reviewPr("me@x", "O/hello", 5, "merge", HEAD)).toBe("Approved and merged hello#5");
    expect(calls).toEqual([`approve ${HEAD}`, `merge ${HEAD}`]);
  });

  it("merges your own PR without an approval GitHub would refuse", async () => {
    const { control, calls } = withGithub("Me");
    expect(await control.reviewPr("me@x", "O/hello", 4, "merge", HEAD)).toBe("Merged hello#4");
    expect(calls).toEqual([`merge ${HEAD}`]);
    await expect(control.reviewPr("me@x", "O/hello", 4, "approve", HEAD)).rejects.toThrow(/own pull request/);
  });

  it("never approves, merges or answers a PR from a fork", async () => {
    for (const author of ["stranger", "me"]) {
      const { control, calls } = withGithub(author, "me", { fork: true });
      for (const kind of ["approve", "merge", "send-back"] as const) {
        await expect(control.reviewPr("me@x", "O/hello", 6, kind, HEAD, "text")).rejects.toThrow(/fork/);
      }
      expect(calls).toEqual([]);
    }
  });

  it("only approves or merges the open commit that was looked at, for main", async () => {
    for (const author of ["boopernet-workbench[bot]", "me"]) {
      for (const [over, head, why] of [[{}, undefined, /reload/], [{ head: PUSHED }, HEAD, /changed since you opened/],
        [{ base: "wb/other" }, HEAD, /not main/], [{ open: false }, HEAD, /closed/]] as [object, string | undefined, RegExp][]) {
        for (const kind of ["approve", "merge"] as const) {
          const { control, calls } = withGithub(author, "me", over);
          await expect(control.reviewPr("me@x", "O/hello", 5, kind, head)).rejects.toThrow(why);
          expect(calls).toEqual([]);
        }
      }
    }
  });

  it("withdraws an approval if the PR changed during it, or can't be checked, and doesn't merge", async () => {
    for (const after of [{ head: PUSHED }, { base: "wb/other" }, new Error("down")]) {
      for (const kind of ["approve", "merge"] as const) {
        const { control, calls } = withGithub("bot", "me", {}, after);
        await expect(control.reviewPr("me@x", "O/hello", 5, kind, HEAD)).rejects.toThrow("your approval was withdrawn");
        expect(calls).toEqual([`approve ${HEAD}`, "dismiss 77"]);
        const stuck = withGithub("bot", "me", {}, after, true);
        await expect(stuck.control.reviewPr("me@x", "O/hello", 5, kind, HEAD)).rejects.toThrow("COULDN'T BE WITHDRAWN");
        expect(stuck.calls).not.toContain(`merge ${HEAD}`);
      }
    }
  });

  it("closes an open PR of a managed repo, with an optional comment", async () => {
    const { control, calls } = withGithub("boopernet-workbench[bot]");
    expect(await control.closePr("me@x", "O/hello", 5, "  Not needed  ")).toBe("Closed hello#5");
    expect(await control.closePr("me@x", "O/hello", 6, " ")).toBe("Closed hello#6");
    expect(calls).toEqual(["close 5 Not needed", "close 6 -"]);
    await expect(control.closePr("me@x", "O/other", 5)).rejects.toThrow("not a managed");
    const closed = withGithub("bot", "me", { open: false });
    await expect(closed.control.closePr("me@x", "O/hello", 5)).rejects.toThrow("already closed");
    expect(closed.calls).toEqual([]);
  });

  it("closes a PR on GitHub with the comment first", async () => {
    const sent: { method?: string; path: string; body: unknown }[] = [];
    const fake = (async (url: string, init: RequestInit = {}) => {
      sent.push({ method: init.method, path: String(url).replace("https://api.github.com", ""), body: JSON.parse(String(init.body)) });
      return new Response("{}");
    }) as unknown as typeof fetch;
    await new GitHub({ devToken: "t" }, "/nonexistent", fake).closePull("e", "O/r", 5, "why");
    expect(sent).toEqual([
      { method: "POST", path: "/repos/O/r/issues/5/comments", body: { body: "why" } },
      { method: "PATCH", path: "/repos/O/r/pulls/5", body: { state: "closed" } },
    ]);
  });

  it("tells GitHub exactly which commit is approved and merged", async () => {
    const sent: { path: string; body: unknown }[] = [];
    const fake = (async (url: string, init: RequestInit = {}) => {
      sent.push({ path: String(url).replace("https://api.github.com", ""), body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify({ id: 9 }));
    }) as unknown as typeof fetch;
    const gh = new GitHub({ devToken: "t" }, "/nonexistent", fake);
    expect(await gh.approve("e", "O/r", 5, HEAD, "ok")).toBe(9);
    await gh.merge("e", "O/r", 5, HEAD);
    await gh.dismissReview("e", "O/r", 5, 9, "why");
    expect(sent).toEqual([
      { path: "/repos/O/r/pulls/5/reviews", body: { event: "APPROVE", commit_id: HEAD, body: "ok" } },
      { path: "/repos/O/r/pulls/5/merge", body: { merge_method: "squash", sha: HEAD } },
      { path: "/repos/O/r/pulls/5/reviews/9/dismissals", body: { message: "why", event: "DISMISS" } },
    ]);
  });

  it("never answers 502/504 for GitHub failures (Cloudflare would hide the message)", () => {
    expect(githubStatus(422)).toBe(422);
    expect(githubStatus(405)).toBe(400);
    expect(githubStatus(502)).toBe(424);
    expect(githubStatus(503)).toBe(424);
  });
});
