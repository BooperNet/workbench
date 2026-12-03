// Services: every Compose stack on the Podman machine, live or not, with
// stop/start/restart through the Podman socket, and release PRs for the apps
// the deployer runs.
//
// The control plane never holds the release bot's key and never writes to
// BooperNet/deploy. To ask for a release PR it drops a file in
// WB_HOME/ops/requests; the deployer on the Mac runs `propose` for it and
// answers in ops/results. Merging that PR is still the approval. The deployer
// also writes ops/status.json (what is live, what failed), which is read here.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import type { ServiceAction, ServiceContainer, ServiceRelease, ServiceRequest, ServicesView, ServiceView } from "../shared/types.ts";
import { CommandError, Locks, wbError, type Exec } from "./exec.ts";
import type { GitHub } from "./github.ts";
import { LABEL, NAME_RE, readJson } from "./state.ts";

const PROJECT = "com.docker.compose.project";
const WORKDIR = "com.docker.compose.project.working_dir";
const COMMIT_RE = /^[0-9a-f]{40}$/;
const REQUEST_ID_RE = /^[0-9a-f]{16}$/;
/** Only the release bot's own PRs: deploy is public, so anyone can open one. */
const RELEASE_BOT = "boopernet-release[bot]";
const OWNER = "BooperNet";
const DEPLOY = `${OWNER}/deploy`;
const KEEP_REQUESTS = 50;
/** A request with no answer by then has no answer coming (the deployer isn't installed or running). */
const ANSWER_WITHIN_MS = 15 * 60_000;

export interface DeployStatus {
  version: 1;
  at: string;
  apps: Record<string, { commit: string; since: string; image: string; project: string }>;
  failed: Record<string, string>;
  approved: Record<string, string>;
  auto: { paused: boolean; checked?: string | null; waiting: string[] };
}

export interface PsRow {
  Id?: string; Names?: string[]; State?: string; Status?: string; Image?: string; ImageID?: string;
  Labels?: Record<string, string> | null; Created?: number;
}

interface RequestRecord { id: string; app: string; commit?: string; at: string }
interface RequestResult { id: string; ok: boolean; message: string; pr?: string | null; at: string }

export interface ServicesDeps {
  exec: Exec;
  podman: string;
  wbHome: string;
  dataDir: string;
  github: GitHub;
  audit: (action: string, target: string, detail?: string) => void;
  fetchImpl?: typeof fetch;
  /** This container's id prefix (Podman sets the hostname to it). */
  selfId?: string;
}

function health(status: string): ServiceContainer["health"] {
  if (/\(healthy\)/.test(status)) return "healthy";
  if (/\(unhealthy\)/.test(status)) return "unhealthy";
  if (/\(starting\)/.test(status)) return "starting";
  return undefined;
}

/** Group containers into services by Compose project, leaving out workbenches and deploy's test containers. */
export function groupContainers(rows: PsRow[]): Map<string, { containers: (ServiceContainer & { id: string; imageId: string })[]; workdir?: string }> {
  const out = new Map<string, { containers: (ServiceContainer & { id: string; imageId: string })[]; workdir?: string }>();
  for (const r of rows) {
    const labels = r.Labels ?? {};
    const name = r.Names?.[0] ?? "";
    if (labels[LABEL] !== undefined || name.startsWith("release-candidate-")) continue;
    const project = labels[PROJECT] ?? name;
    if (!project) continue;
    const g = out.get(project) ?? { containers: [], workdir: labels[WORKDIR] };
    const status = r.Status ?? "";
    g.containers.push({
      id: r.Id ?? "", imageId: r.ImageID ?? "", name, state: r.State ?? "unknown", status,
      health: health(status), image: (r.Image ?? "").replace(/@sha256:[0-9a-f]{64}$/, ""),
    });
    out.set(project, g);
  }
  return out;
}

export function serviceState(cs: ServiceContainer[]): ServiceView["state"] {
  if (cs.length === 0) return "missing";
  const running = cs.filter((c) => c.state === "running");
  if (running.length === 0) return "stopped";
  if (running.length < cs.length) return "partial";
  if (running.some((c) => c.health === "unhealthy")) return "unhealthy";
  if (running.some((c) => c.health === "starting")) return "starting";
  return "live";
}

const sameImage = (a: string, b: string) => !!a && !!b && (a.startsWith(b) || b.startsWith(a));

export class Services {
  private locks = new Locks();
  private cache = new Map<string, { at: number; value: unknown }>();
  private d: ServicesDeps;
  private fetchImpl: typeof fetch;

  constructor(deps: ServicesDeps) {
    this.d = deps;
    this.fetchImpl = deps.fetchImpl ?? fetch;
  }

  private get ops() { return join(this.d.wbHome, "ops"); }
  private get selfId() { return this.d.selfId ?? hostname(); }

  status(): DeployStatus | undefined {
    const s = readJson<DeployStatus | undefined>(join(this.ops, "status.json"), undefined);
    return s?.version === 1 && s.apps && typeof s.apps === "object" ? s : undefined;
  }

  private async ps(): Promise<PsRow[]> {
    const r = await this.d.exec([this.d.podman, "ps", "-a", "--format", "json"], { timeoutMs: 30_000 });
    if (r.code !== 0) throw new CommandError(`podman: ${wbError(r)}`, 503);
    return JSON.parse(r.stdout || "[]") as PsRow[];
  }

  private async cached<T>(key: string, ttlMs: number, f: () => Promise<T>): Promise<T> {
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < ttlMs) return hit.value as T;
    const value = await f();
    this.cache.set(key, { at: Date.now(), value });
    return value;
  }

  /** Open release PRs by the bot, per app. deploy is public, so no token is needed. */
  private releasePrs(): Promise<Record<string, { number: number; url: string; title: string }[]>> {
    return this.cached("release-prs", 120_000, async () => {
      const res = await this.fetchImpl(`https://api.github.com/repos/${DEPLOY}/pulls?state=open&per_page=100`, {
        headers: { Accept: "application/vnd.github+json", "User-Agent": "boopernet-workbench-control" },
      });
      if (!res.ok) throw new Error(`GitHub ${res.status} listing release PRs`);
      const prs = await res.json() as { number: number; html_url: string; title: string; user?: { login?: string }; head?: { ref?: string } }[];
      const out: Record<string, { number: number; url: string; title: string }[]> = {};
      for (const pr of prs) {
        const m = /^release\/([a-z][a-z0-9-]{0,30})-[0-9a-f]{12}-[0-9a-f]{7}$/.exec(pr.head?.ref ?? "");
        if (pr.user?.login !== RELEASE_BOT || !m) continue;
        (out[m[1]!] ??= []).push({ number: pr.number, url: pr.html_url, title: pr.title.slice(0, 120) });
      }
      return out;
    });
  }

  /** What main has that the live release doesn't. Commit messages are agent-written. */
  private changes(app: string, live: string): Promise<ServiceRelease["main"]> {
    return this.cached(`compare:${app}:${live}`, 60_000, async () => {
      const tok = await this.d.github.readToken();
      const c = await this.d.github.call<{
        status: string; ahead_by: number; behind_by: number;
        commits: { sha: string; commit: { message: string; author?: { date?: string } } }[];
      }>(`/repos/${OWNER}/${app}/compare/${live}...main`, tok);
      const newest = c.commits.at(-1);
      return {
        ahead: c.ahead_by, behind: c.behind_by,
        recent: c.commits.slice(-5).reverse().map((x) => ({
          sha: x.sha, message: x.commit.message.split("\n")[0]!.slice(0, 200), date: x.commit.author?.date,
        })),
        head: newest?.sha,
      };
    });
  }

  async view(): Promise<ServicesView> {
    const errors: string[] = [];
    const [rows, status] = [await this.ps(), this.status()];
    const groups = groupContainers(rows);
    if (!status) errors.push("The deployer hasn't written ops/status.json yet, so live releases aren't shown. Install the updated deployer.");

    let prs: Awaited<ReturnType<Services["releasePrs"]>> = {};
    try { prs = await this.releasePrs(); } catch (e) { errors.push(`Release PRs: ${(e as Error).message}`); }
    const requests = this.requests();

    const apps = Object.entries(status?.apps ?? {});
    const appByProject = new Map(apps.map(([name, a]) => [a.project || name, name]));
    for (const name of Object.keys(status?.approved ?? {})) if (!apps.some(([n]) => n === name)) appByProject.set(name, name);

    const services: ServiceView[] = [];
    const projects = new Set([...groups.keys(), ...appByProject.keys()]);
    for (const project of projects) {
      const g = groups.get(project) ?? { containers: [] };
      const app = appByProject.get(project);
      const self = g.containers.some((c) => !!c.id && c.id.startsWith(this.selfId));
      const tunnel = g.containers.some((c) => /cloudflare\/cloudflared/.test(c.image));
      const state = serviceState(g.containers);
      const actions: ServiceAction[] = self ? [] : tunnel ? ["restart"]
        : state === "stopped" ? ["start"] : state === "missing" ? [] : state === "partial" ? ["start", "stop", "restart"] : ["stop", "restart"];
      const view: ServiceView = {
        id: project, name: app ?? project, kind: app ? "release" : "stack", state, self, tunnel, actions,
        workdir: g.workdir,
        containers: g.containers.map(({ id: _id, imageId: _img, ...c }) => c),
      };
      if (app && status) {
        const live = status.apps[app];
        const rel: ServiceRelease = {
          live: live && {
            commit: live.commit, since: live.since,
            asRecorded: g.containers.some((c) => c.state === "running" && sameImage(c.imageId, live.image)),
          },
          approved: status.approved?.[app],
          failed: status.failed?.[app],
          waiting: (status.auto?.waiting ?? []).includes(app),
          prs: prs[app] ?? [],
          request: requests.find((r) => r.app === app),
        };
        const base = live?.commit ?? status.approved?.[app];
        if (base && COMMIT_RE.test(base)) {
          try { rel.main = await this.changes(app, base); } catch (e) { rel.mainError = (e as Error).message.slice(0, 200); }
        }
        view.release = rel;
      }
      services.push(view);
    }
    const order = (s: ServiceView) => (s.kind === "release" ? 0 : 1);
    services.sort((a, b) => order(a) - order(b) || a.name.localeCompare(b.name));
    return {
      services,
      deploy: status && { at: status.at, paused: !!status.auto?.paused, checked: status.auto?.checked ?? undefined },
      errors,
    };
  }

  /** Stop, start or restart every container of one service. */
  async act(id: string, action: ServiceAction): Promise<void> {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/.test(id)) throw new CommandError("no such service", 404);
    await this.locks.run(`service:${id}`, async () => {
      const g = groupContainers(await this.ps()).get(id);
      if (!g || g.containers.length === 0) throw new CommandError("no such service", 404);
      if (g.containers.some((c) => c.id.startsWith(this.selfId))) {
        throw new CommandError("This is the control plane itself; restart it from the Mac", 409);
      }
      const tunnel = g.containers.some((c) => /cloudflare\/cloudflared/.test(c.image));
      if (tunnel && action !== "restart") {
        throw new CommandError("Stopping the Tunnel would cut off this page; only restart is allowed", 409);
      }
      const ids = g.containers.map((c) => c.id).filter(Boolean);
      const cmd = action === "start" ? ["start", ...ids] : [action, "-t", "20", ...ids];
      const r = await this.d.exec([this.d.podman, ...cmd], { timeoutMs: 120_000 });
      if (r.code !== 0) throw new CommandError(`podman ${action}: ${wbError(r)}`, 500);
    });
    this.d.audit({ stop: "stopped service", start: "started service", restart: "restarted service" }[action], id);
  }

  /** Ask the deployer for a release PR. The answer shows up in view(). */
  propose(app: string, commit?: string): { id: string } {
    if (!NAME_RE.test(app)) throw new CommandError("no such app", 404);
    const status = this.status();
    if (!status) throw new CommandError("The deployer hasn't written its status yet; install the updated deployer first", 409);
    if (!status.apps[app] && !status.approved?.[app]) throw new CommandError(`${app} isn't released through deploy`, 404);
    if (commit !== undefined && !COMMIT_RE.test(commit)) throw new CommandError("commit must be a full SHA");
    const pending = this.requests().find((r) => r.app === app && r.pending);
    if (pending) throw new CommandError(`A release PR for ${app} was already asked for; wait for the answer`, 409);

    const id = randomBytes(8).toString("hex");
    const dir = join(this.ops, "requests");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = join(dir, `.${id}.tmp`);
    writeFileSync(tmp, JSON.stringify({ action: "propose", app, ...(commit ? { commit } : {}) }), { mode: 0o600 });
    renameSync(tmp, join(dir, `${id}.json`));

    const log = readJson<RequestRecord[]>(join(this.d.dataDir, "service-requests.json"), []);
    log.unshift({ id, app, ...(commit ? { commit } : {}), at: new Date().toISOString() });
    writeFileSync(join(this.d.dataDir, "service-requests.json"), JSON.stringify(log.slice(0, KEEP_REQUESTS)), { mode: 0o600 });
    this.d.audit("asked for a release PR", app, commit ? `commit ${commit.slice(0, 12)}` : "newest commit that passed CI");
    this.cache.delete("release-prs");
    return { id };
  }

  /** Our requests, newest first, with the deployer's answers. */
  requests(now = Date.now()): ServiceRequest[] {
    const log = readJson<RequestRecord[]>(join(this.d.dataDir, "service-requests.json"), []);
    const inbox = join(this.ops, "requests");
    const queued = new Set(existsSync(inbox) ? readdirSync(inbox).map((f) => f.replace(/\.json$/, "")) : []);
    return log.filter((r) => REQUEST_ID_RE.test(r.id)).map((r) => {
      const res = readJson<RequestResult | undefined>(join(this.ops, "results", `${r.id}.json`), undefined);
      const result = res && res.id === r.id ? {
        ok: !!res.ok,
        message: String(res.message ?? "").slice(0, 800),
        pr: typeof res.pr === "string" && res.pr.startsWith(`https://github.com/${DEPLOY}/pull/`) ? res.pr : undefined,
        at: res.at,
      } : undefined;
      const pending = !result && now - Date.parse(r.at) < ANSWER_WITHIN_MS;
      return { id: r.id, app: r.app, commit: r.commit, at: r.at, queued: queued.has(r.id), pending, result };
    });
  }
}
