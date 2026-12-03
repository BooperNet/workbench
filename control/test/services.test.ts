import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Exec } from "../src/server/exec.ts";
import type { GitHub } from "../src/server/github.ts";
import { groupContainers, serviceState, Services, type PsRow } from "../src/server/services.ts";

const LIVE = "a".repeat(40), NEW = "b".repeat(40);
const SELF = "5e1f00000000";

const ps: PsRow[] = [
  { Id: "h1", Names: ["hello_hello_1"], State: "running", Status: "Up 2 days", Image: "localhost/x", ImageID: "img-hello",
    Labels: { "com.docker.compose.project": "hello" } },
  { Id: SELF + "ffff", Names: ["control_workbench-control_1"], State: "running", Status: "Up (healthy)", Image: "localhost/wb", ImageID: "img-wb",
    Labels: { "com.docker.compose.project": "control" } },
  { Id: "cf", Names: ["podman_cloudflared_1"], State: "running", Status: "Up", Image: "docker.io/cloudflare/cloudflared:2026.11.0@sha256:" + "c".repeat(64),
    Labels: { "com.docker.compose.project": "podman", "com.docker.compose.project.working_dir": "/w/infra/podman" } },
  { Id: "rc", Names: ["workbench"], State: "exited", Status: "Exited (0)", Image: "localhost/rc", ImageID: "img-rc",
    Labels: { "com.docker.compose.project": "workbench" } },
  { Id: "w1", Names: ["wb-demo-gw"], State: "running", Labels: { "dev.boopernet.workbench": "demo" } },
  { Id: "t1", Names: ["release-candidate-hello"], State: "running", Labels: {} },
];

function setup(status?: object) {
  const home = mkdtempSync(join(tmpdir(), "svc-"));
  mkdirSync(join(home, "control"));
  if (status) {
    mkdirSync(join(home, "ops"));
    writeFileSync(join(home, "ops", "status.json"), JSON.stringify(status));
  }
  const calls: string[][] = [], audit: string[] = [];
  const exec: Exec = async (cmd) => {
    calls.push(cmd);
    return cmd[1] === "ps" ? { code: 0, stdout: JSON.stringify(ps), stderr: "" } : { code: 0, stdout: "", stderr: "" };
  };
  const github = {
    readToken: async () => "t",
    call: async (path: string) => {
      expect(path).toBe(`/repos/BooperNet/hello/compare/${LIVE}...main`);
      return { status: "ahead", ahead_by: 1, behind_by: 0, commits: [{ sha: NEW, commit: { message: "Fix it\n\nbody", author: { date: "2026-12-04T00:00:00Z" } } }] };
    },
  } as unknown as GitHub;
  const fetchImpl = (async () => new Response(JSON.stringify([
    { number: 7, html_url: "https://github.com/BooperNet/deploy/pull/7", title: "Release hello bbbbbbbbbbbb",
      user: { login: "boopernet-release[bot]" }, head: { ref: "release/hello-bbbbbbbbbbbb-1234567" } },
    { number: 8, html_url: "https://github.com/BooperNet/deploy/pull/8", title: "Release hello (honest)",
      user: { login: "someone" }, head: { ref: "release/hello-bbbbbbbbbbbb-1234567" } },
  ]))) as typeof fetch;
  const svc = new Services({ exec, podman: "podman", wbHome: home, dataDir: join(home, "control"), github,
    audit: (a, t) => audit.push(`${a} ${t}`), fetchImpl, selfId: SELF });
  return { home, svc, calls, audit };
}

const STATUS = {
  version: 1, at: "2026-12-04T00:00:00Z",
  apps: {
    hello: { commit: LIVE, since: "2026-12-01T00:00:00Z", image: "img-hello", project: "hello" },
    workbench: { commit: LIVE, since: "2026-12-01T00:00:00Z", image: "img-other", project: "control" },
  },
  failed: {}, approved: { hello: LIVE, workbench: LIVE }, auto: { paused: false, checked: "2026-12-04T00:00:00Z", waiting: [] },
};

describe("services", () => {
  it("groups by Compose project and leaves out workbenches and test containers", () => {
    const g = groupContainers(ps);
    expect([...g.keys()].sort()).toEqual(["control", "hello", "podman", "workbench"]);
    expect(g.get("podman")!.containers[0]!.image).toBe("docker.io/cloudflare/cloudflared:2026.11.0");
    expect(serviceState([])).toBe("missing");
    expect(serviceState([{ name: "a", state: "running", status: "", image: "" }, { name: "b", state: "exited", status: "", image: "" }])).toBe("partial");
  });

  it("shows releases, the tunnel and itself with the right buttons", async () => {
    const { svc } = setup(STATUS);
    const v = await svc.view();
    const by = Object.fromEntries(v.services.map((s) => [s.id, s]));
    expect(v.services.map((s) => s.kind)).toEqual(["release", "release", "stack", "stack"]);
    expect(by.hello!.release!.live!.asRecorded).toBe(true);
    expect(by.hello!.release!.main!.recent[0]!.message).toBe("Fix it");
    expect(by.hello!.release!.prs.map((p) => p.number)).toEqual([7]); // not the outsider's PR
    expect(by.hello!.actions).toEqual(["stop", "restart"]);
    expect(by.control!).toMatchObject({ name: "workbench", self: true, actions: [] });
    expect(by.control!.release!.live!.asRecorded).toBe(false);
    expect(by.podman!).toMatchObject({ tunnel: true, actions: ["restart"] });
    expect(by.workbench!).toMatchObject({ kind: "stack", state: "stopped", actions: ["start"] });
  });

  it("acts through Podman, but never on itself or by stopping the tunnel", async () => {
    const { svc, calls, audit } = setup(STATUS);
    await svc.act("hello", "stop");
    expect(calls.at(-1)).toEqual(["podman", "stop", "-t", "20", "h1"]);
    await svc.act("workbench", "start");
    expect(calls.at(-1)).toEqual(["podman", "start", "rc"]);
    await expect(svc.act("control", "restart")).rejects.toThrow(/control plane itself/);
    await expect(svc.act("podman", "stop")).rejects.toThrow(/Tunnel/);
    await svc.act("podman", "restart");
    await expect(svc.act("wb-demo-gw", "stop")).rejects.toThrow(/no such service/);
    await expect(svc.act("../x", "stop")).rejects.toThrow(/no such service/);
    expect(audit).toEqual(["stopped service hello", "started service workbench", "restarted service podman"]);
  });

  it("asks the deployer for a release PR and reads its answer", async () => {
    const { svc, home, audit } = setup(STATUS);
    expect(() => svc.propose("nope")).toThrow(/isn't released/);
    expect(() => svc.propose("hello", "main")).toThrow(/full SHA/);
    const { id } = svc.propose("hello");
    const files = readdirSync(join(home, "ops", "requests"));
    expect(files).toEqual([`${id}.json`]);
    expect(JSON.parse(readFileSync(join(home, "ops", "requests", files[0]!), "utf8"))).toEqual({ action: "propose", app: "hello" });
    expect(() => svc.propose("hello")).toThrow(/already asked/);
    expect(svc.requests()[0]).toMatchObject({ app: "hello", queued: true, pending: true });

    mkdirSync(join(home, "ops", "results"));
    writeFileSync(join(home, "ops", "results", `${id}.json`), JSON.stringify({
      id, ok: true, message: "hello: proposed bbbb in https://github.com/BooperNet/deploy/pull/9", pr: "https://github.com/BooperNet/deploy/pull/9", at: "x" }));
    expect(svc.requests()[0]!.result).toMatchObject({ ok: true, pr: "https://github.com/BooperNet/deploy/pull/9" });
    svc.propose("hello", NEW); // answered, so it can ask again
    expect(audit).toEqual(["asked for a release PR hello", "asked for a release PR hello"]);
  });

  it("drops a PR link that isn't deploy's, and gives up waiting after a while", () => {
    const { svc, home } = setup(STATUS);
    const { id } = svc.propose("hello");
    mkdirSync(join(home, "ops", "results"));
    writeFileSync(join(home, "ops", "results", `${id}.json`), JSON.stringify({ id, ok: true, message: "m", pr: "https://evil.example/x", at: "x" }));
    expect(svc.requests()[0]!.result!.pr).toBeUndefined();
    const other = setup(STATUS);
    other.svc.propose("hello");
    expect(other.svc.requests(Date.now() + 16 * 60_000)[0]!.pending).toBe(false);
  });

  it("works before the deployer writes its status", async () => {
    const { svc, home } = setup();
    const v = await svc.view();
    expect(v.errors[0]).toMatch(/status\.json/);
    expect(v.services.every((s) => s.kind === "stack")).toBe(true);
    expect(() => svc.propose("hello")).toThrow(/install the updated deployer/);
    expect(existsSync(join(home, "ops"))).toBe(false);
  });
});
