// The control plane's operations. Workbench changes go through bin/wb (the
// one implementation of policy, gateway and container handling); this layer
// validates input, serializes changes, reads state back, and writes the audit
// log.
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  AuditEntry, Credential, EgressEntry, ManagedRepo, NetworkRule, PullRequest, Run, RunEvent, Workbench, WorkbenchSpec,
} from "../shared/types.ts";
import type { Config } from "./config.ts";
import { CommandError, Locks, wbError, type Exec } from "./exec.ts";
import type { GitHub, OpenIssue } from "./github.ts";
import { LABEL, StateReader, gatewayEvents, parseContainers, parseStream, readAudit, readJson, threadRun, toRun, type Container } from "./state.ts";

export const NAME_RE = /^[a-z][a-z0-9-]{0,19}$/;
export const CRED_RE = /^[a-z][a-z0-9-]{1,39}$/;
export const REPO_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
export const HOST_RE = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
export const RUN_RE = /^[0-9]{8}-[0-9]{6}-[0-9a-f]{4}$/;

export interface Snapshot {
  live: true;
  me: { email: string; github?: string; canConnect: boolean };
  workbenches: Workbench[];
  runs: Run[];
  credentials: Credential[];
  rules: NetworkRule[];
  repos: ManagedRepo[];
  pulls: PullRequest[];
  egress: EgressEntry[];
  audit: AuditEntry[];
  errors: string[];
}

export interface CredentialInput {
  name: string;
  description: string;
  envVar: string;
  delivery: "injected" | "exposed";
  hosts: string[];
  header?: string;
  scope: string;
}

function memMb(v: unknown, fallback: number): number {
  const m = /^(\d+)([mg])$/i.exec(String(v ?? ""));
  if (!m) return fallback;
  return Number(m[1]) * (m[2]!.toLowerCase() === "g" ? 1024 : 1);
}

export class Control {
  readonly state: StateReader;
  private locks = new Locks();

  private cfg: Config;
  private exec: Exec;
  readonly github: GitHub;

  constructor(cfg: Config, exec: Exec, github: GitHub) {
    this.cfg = cfg;
    this.exec = exec;
    this.github = github;
    this.state = new StateReader(cfg.wbHome);
    mkdirSync(cfg.dataDir, { recursive: true, mode: 0o700 });
  }

  // --- plumbing -------------------------------------------------------------

  private async wb(args: string[], input?: string, timeoutMs = 180_000): Promise<string> {
    const r = await this.exec([...this.cfg.wbCommand, ...args], { input, timeoutMs, env: { WB_HOME: this.cfg.wbHome } });
    if (r.code !== 0) {
      console.error(JSON.stringify({ level: 40, msg: "wb failed", cmd: args[0], error: wbError(r) }));
      throw new CommandError(wbError(r));
    }
    return r.stdout;
  }

  private async wbJson<T>(args: string[], input?: string): Promise<T> {
    const out = await this.wb(args, input);
    const line = out.trim().split("\n").pop() ?? "";
    try {
      return JSON.parse(line) as T;
    } catch {
      throw new CommandError(`unexpected output from wb ${args[0]}`, 500);
    }
  }

  async containers(): Promise<Container[]> {
    const r = await this.exec([this.cfg.podman, "ps", "-a", "--filter", `label=${LABEL}`, "--format", "json"], { timeoutMs: 30_000 });
    if (r.code !== 0) throw new CommandError(`podman: ${wbError(r)}`, 503);
    return parseContainers(r.stdout);
  }

  audit(action: string, target: string, detail?: string, actor = "you"): void {
    const e: AuditEntry = { ts: new Date().toISOString(), actor, action, target, ...(detail ? { detail } : {}) };
    appendFileSync(join(this.cfg.dataDir, "audit.jsonl"), JSON.stringify(e) + "\n", { mode: 0o600 });
  }

  private runMemoryMb(): number {
    return memMb(readJson<{ run_memory?: string }>(join(this.cfg.wbHome, "config.json"), {}).run_memory, 1024);
  }

  workbenches(containers: Container[]): Workbench[] {
    const mem = this.runMemoryMb();
    return this.state.workbenchNames().map((n) => this.state.workbench(n, containers, mem)).filter((w): w is Workbench => !!w);
  }

  getWorkbench(name: string, containers: Container[]): Workbench {
    if (!NAME_RE.test(name)) throw new CommandError("no such workbench", 404);
    const w = this.state.workbench(name, containers, this.runMemoryMb());
    if (!w) throw new CommandError("no such workbench", 404);
    return w;
  }

  /** Runs whose record says running but whose container has exited: let wb collect them. */
  private async collectFinished(containers: Container[]): Promise<void> {
    const stale = new Set<string>();
    for (const n of this.state.workbenchNames()) {
      for (const r of this.state.rawRuns(n)) {
        if (r.status !== "running") continue;
        const c = containers.find((x) => x.name === r.container);
        if (!c || c.state !== "running") stale.add(n);
      }
    }
    await Promise.all([...stale].map((n) => this.locks.run(`wb:${n}`, () => this.wb(["runs", n]).catch(() => ""))));
  }

  prOrigin = (url: string) => {
    for (const n of this.state.workbenchNames()) {
      const t = this.state.threads(n).find((rounds) => rounds.some((x) => x.pr === url));
      if (t) return { workbench: n, runId: t[0]!.id };
    }
    return undefined;
  };

  async snapshot(email: string): Promise<Snapshot> {
    const errors: string[] = [];
    let containers: Container[] = [];
    try {
      containers = await this.containers();
      await this.collectFinished(containers);
    } catch (e) {
      errors.push((e as Error).message);
    }
    const workbenches = this.workbenches(containers);
    const runs = workbenches.flatMap((w) => this.state.runs(w.name)).sort((a, b) => b.started.localeCompare(a.started));
    let repos: ManagedRepo[] = [];
    let pulls: PullRequest[] = [];
    if (this.github.canRead) {
      try {
        repos = await this.github.repos();
        pulls = await this.github.pulls(repos.map((r) => r.repo), this.prOrigin);
      } catch (e) {
        errors.push((e as Error).message);
      }
    } else {
      errors.push("GitHub App is not configured: repositories and PRs are unavailable");
    }
    const egress = workbenches.flatMap((w) => this.state.egress(w.name, 200)).sort((a, b) => b.ts.localeCompare(a.ts)).slice(0, 400);
    return {
      live: true,
      me: { email, github: this.github.connected(email), canConnect: this.github.canConnect },
      workbenches,
      runs,
      credentials: this.state.credentials(workbenches),
      rules: this.rules(),
      repos,
      pulls,
      egress,
      audit: readAudit(this.cfg.dataDir),
      errors,
    };
  }

  /** A run's log: every round in order, your answers between them. */
  async runEvents(wb: string, id: string): Promise<{ run: Run; events: RunEvent[] }> {
    if (!NAME_RE.test(wb) || !RUN_RE.test(id)) throw new CommandError("no such run", 404);
    let rounds = this.state.thread(wb, id);
    if (!rounds) throw new CommandError("no such run", 404);
    const live = new Map<string, string[]>();
    const current = rounds[rounds.length - 1]!;
    if (current.status === "running") {
      const r = await this.exec([this.cfg.podman, "logs", current.container], { timeoutMs: 30_000 });
      live.set(current.id, r.stdout.split("\n"));
      if (r.code !== 0 || !(await this.containers()).some((c) => c.name === current.container && c.state === "running")) {
        await this.locks.run(`wb:${wb}`, () => this.wb(["runs", wb]).catch(() => ""));
        rounds = this.state.thread(wb, id) ?? rounds;
      }
    }
    const egress = this.state.egress(wb, 2000);
    const events: RunEvent[] = [];
    for (const raw of rounds) {
      const round = toRun(raw);
      if (raw.kind === "resume") {
        events.push({ t: round.started, type: "workbench", msg: "resumed" });
        if (raw.message) events.push({ t: round.started, type: "text", text: `You: ${raw.message}` });
      } else if (raw.prompt) {
        events.push({ t: round.started, type: "text", text: `You: ${raw.prompt}` });
      }
      const path = this.state.streamPath(wb, raw.id);
      const lines = live.get(raw.id) ?? (existsSync(path) ? readFileSync(path, "utf8").split("\n") : []);
      const own = parseStream(lines, round.started);
      // Gateway decisions during the round, before its result (streams have no timestamps).
      const gw = gatewayEvents(egress, round.started, round.finished);
      const result = own.findIndex((e) => e.type === "result");
      if (result >= 0) own.splice(result, 0, ...gw); else own.push(...gw);
      events.push(...own);
    }
    return { run: threadRun(rounds), events };
  }

  async openIssues(repo: string): Promise<OpenIssue[]> {
    if (!REPO_RE.test(repo)) throw new CommandError("bad repository", 400);
    return this.github.openIssues(repo);
  }

  // --- workbenches ----------------------------------------------------------

  async createWorkbench(input: { name: string; spec: WorkbenchSpec; startIssue?: { repo: string; number: number }; startPrompt?: string }): Promise<Workbench> {
    const { name, spec } = input;
    if (!NAME_RE.test(name)) throw new CommandError("name: lower-case letters, digits and dashes, max 20");
    await this.checkRepos(spec.grants.map((g) => g.repo));
    await this.locks.run(`wb:${name}`, () => this.wb(["create", name, "--mode", "run", "--spec", "-", "--json"], JSON.stringify(spec)));
    this.audit("created workbench", name, describeSpec(spec));
    if (input.startIssue || input.startPrompt) {
      await this.startRun(name, { repo: input.startIssue?.repo, issue: input.startIssue?.number, prompt: input.startPrompt });
    }
    return this.getWorkbench(name, await this.containers());
  }

  /** Only repositories the App can reach may be granted. */
  private async checkRepos(repos: string[]): Promise<void> {
    for (const r of repos) if (!REPO_RE.test(r)) throw new CommandError(`bad repository ${r}`);
    if (!this.github.canRead) return;
    const known = new Set((await this.github.repos()).map((r) => r.repo.toLowerCase()));
    const missing = repos.filter((r) => !known.has(r.toLowerCase()));
    if (missing.length) throw new CommandError(`the GitHub App is not installed on ${missing.join(", ")}`);
  }

  async setSetup(name: string, spec: Partial<WorkbenchSpec>, what?: string): Promise<string> {
    if (!NAME_RE.test(name)) throw new CommandError("no such workbench", 404);
    if (spec.grants) await this.checkRepos(spec.grants.map((g) => g.repo));
    const out = await this.locks.run(`wb:${name}`, () =>
      this.wbJson<{ applied: string }>(["set", name, "--spec", "-", "--json"], JSON.stringify(spec)));
    this.audit("changed workbench setup", name, [what ?? describeSpec(spec), appliedNote(out.applied)].filter(Boolean).join("; "));
    return out.applied;
  }

  async setPower(name: string, on: boolean): Promise<void> {
    this.getWorkbench(name, []);
    await this.locks.run(`wb:${name}`, () => this.wb([on ? "start" : "stop", name]));
    this.audit(on ? "started workbench" : "stopped workbench", name);
  }

  async setLogOnly(name: string, logOnly: boolean): Promise<void> {
    this.getWorkbench(name, []);
    await this.locks.run(`wb:${name}`, () => this.wb(["policy", name, logOnly ? "log" : "enforce"]));
    this.audit(logOnly ? "set gateway log-only" : "set gateway enforcing", name);
  }

  async destroy(name: string): Promise<void> {
    this.getWorkbench(name, []);
    await this.locks.run(`wb:${name}`, () => this.wb(["destroy", name, "-y", "--keep-logs"]));
    this.audit("destroyed workbench", name, "logs archived");
  }

  /** A run on an issue, from a prompt, or both (the prompt then adds to the issue). */
  async startRun(name: string, t: { repo?: string; issue?: number; prompt?: string }): Promise<Run> {
    const w = this.getWorkbench(name, await this.containers());
    if (w.mode !== "headless") throw new CommandError("runs need a headless workbench");
    const prompt = t.prompt?.trim() ?? "";
    if (prompt.length > 8000) throw new CommandError("the prompt is longer than 8000 characters");
    const args = ["run", name, "--by", "user", "--json"];
    let title: string | undefined;
    if (t.issue !== undefined) {
      const repo = t.repo ?? "";
      if (!REPO_RE.test(repo) || !Number.isInteger(t.issue) || t.issue < 1) throw new CommandError("bad issue");
      if (!w.repos.some((r) => r.toLowerCase() === repo.toLowerCase())) throw new CommandError(`${repo} is not one of ${name}'s repositories`);
      title = (this.github.canRead && (await this.github.issueTitle(repo, t.issue))) || undefined;
      args.push(`--issue=${repo}#${t.issue}`);
      if (title) args.push(`--title=${title.slice(0, 300)}`);
    } else if (!prompt) {
      throw new CommandError("write a prompt or pick an issue");
    }
    // The prompt goes on stdin, never into arguments.
    if (prompt) args.push("--prompt-stdin");
    const raw = await this.locks.run(`wb:${name}`, () => this.wbJson<{ id: string }>(args, prompt || undefined));
    const target = t.issue !== undefined ? `${(t.repo ?? "").split("/")[1]}#${t.issue}` : "prompt";
    this.audit("started run", `${name} · ${target}`, [title, prompt && `prompt: ${prompt.slice(0, 300)}`].filter(Boolean).join(" · ") || undefined);
    return this.findRun(name, raw.id);
  }

  async resume(name: string, runId: string, message: string): Promise<Run> {
    if (!NAME_RE.test(name) || !RUN_RE.test(runId)) throw new CommandError("no such run", 404);
    const msg = message.trim().slice(0, 4000);
    if (!msg) throw new CommandError("write an answer first");
    const rounds = this.state.thread(name, runId);
    if (!rounds) throw new CommandError("no such run", 404);
    // Resume continues the latest round's session.
    const prev = rounds[rounds.length - 1]!;
    if (prev.status === "running") throw new CommandError("the run is still running");
    // On stdin, so the answer is never parsed as arguments.
    const raw = await this.locks.run(`wb:${name}`, () => this.wbJson<{ id: string }>(["resume", name, prev.id, "--json", "--stdin"], msg));
    this.audit("resumed run", `${name} · ${rounds[0]!.issue ? `${(prev.repo ?? "").split("/")[1]}#${prev.issue}` : rounds[0]!.id}`, msg.slice(0, 300));
    return this.findRun(name, raw.id);
  }

  async stopRun(name: string, runId: string): Promise<void> {
    const rounds = NAME_RE.test(name) && RUN_RE.test(runId) ? this.state.thread(name, runId) : undefined;
    if (!rounds) throw new CommandError("no such run", 404);
    await this.wb(["stop", name, "--run", rounds[rounds.length - 1]!.id]);
    this.audit("stopped run", `${name} · ${runId}`);
  }

  private findRun(name: string, id: string): Run {
    const t = this.state.thread(name, id);
    if (!t) throw new CommandError("run did not start", 500);
    return threadRun(t);
  }

  // --- network rules (rules.json, shared with wb) --------------------------

  rules(): NetworkRule[] {
    return this.state.rules(this.state.baseFromConfig());
  }

  private saveRules(rules: NetworkRule[]): void {
    const path = join(this.cfg.wbHome, "rules.json");
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, JSON.stringify({ rules }, null, 2) + "\n", { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  }

  private async applyAll(): Promise<void> {
    await this.wb(["apply", "--json"]);
  }

  async addRule(host: string, tier: NetworkRule["tier"], note?: string): Promise<void> {
    host = normHost(host);
    await this.locks.run("rules", async () => {
      const rules = this.rules();
      if (rules.some((r) => r.host === host)) throw new CommandError(`${host} already has a rule`);
      this.saveRules([...rules, { host, tier, note, source: "added by you", created: new Date().toISOString() }]);
      if (tier === "base") await this.applyAll();
    });
    this.audit(tier === "base" ? "added base host" : "added library host", host, tier === "base" ? "every workbench, live" : undefined);
  }

  async updateRule(host: string, patch: { host?: string; tier?: NetworkRule["tier"]; note?: string }, keepOn: boolean): Promise<void> {
    host = normHost(host);
    const to = patch.host ? normHost(patch.host) : host;
    await this.locks.run("rules", async () => {
      const rules = this.rules();
      const rule = rules.find((r) => r.host === host);
      if (!rule) throw new CommandError("no such rule", 404);
      if (to !== host && rules.some((r) => r.host === to)) throw new CommandError(`${to} already has a rule`);
      const wasBase = rule.tier === "base";
      this.saveRules(rules.map((r) => (r.host === host ? { ...r, host: to, tier: patch.tier ?? r.tier, note: patch.note ?? r.note } : r)));
      // Rename in allowlists; base -> library can keep it on everywhere.
      for (const w of this.workbenches([])) {
        const hosts = w.allow.map((a) => a.host);
        let next = hosts.map((h) => (h === host ? to : h));
        if (wasBase && patch.tier === "library" && keepOn && !next.includes(to)) next = [...next, to];
        if (next.join() !== hosts.join()) await this.locks.run(`wb:${w.name}`, () => this.wb(["set", w.name, "--spec", "-"], JSON.stringify({ hosts: next })));
      }
      await this.applyAll();
    });
    this.audit("edited network rule", host, [to !== host && `host → ${to}`, patch.tier && `tier → ${patch.tier}`].filter(Boolean).join(", ") || undefined);
  }

  async deleteRule(host: string): Promise<void> {
    host = normHost(host);
    const users: string[] = [];
    await this.locks.run("rules", async () => {
      const rules = this.rules();
      if (!rules.some((r) => r.host === host)) throw new CommandError("no such rule", 404);
      this.saveRules(rules.filter((r) => r.host !== host));
      for (const w of this.workbenches([])) {
        if (!w.allow.some((a) => a.host === host)) continue;
        users.push(w.name);
        await this.locks.run(`wb:${w.name}`, () => this.wb(["set", w.name, "--spec", "-"], JSON.stringify({ hosts: w.allow.map((a) => a.host).filter((h) => h !== host) })));
      }
      await this.applyAll();
    });
    this.audit("deleted network rule", host, users.length ? `removed from ${users.join(", ")}` : undefined);
  }

  /** A host typed into a workbench's checklist joins the library. */
  async ensureLibraryRule(host: string): Promise<void> {
    host = normHost(host);
    await this.locks.run("rules", async () => {
      const rules = this.rules();
      if (rules.some((r) => r.host === host)) return;
      this.saveRules([...rules, { host, tier: "library", source: "added by you", created: new Date().toISOString() }]);
    });
  }

  ensureRulesFile(): void {
    if (!existsSync(join(this.cfg.wbHome, "rules.json"))) this.saveRules(this.rules().map((r) => ({ ...r, created: r.created || new Date().toISOString() })));
  }

  // --- credentials ------------------------------------------------------------

  async createCredential(c: CredentialInput, value: string): Promise<void> {
    if (!CRED_RE.test(c.name) || c.name === "github") throw new CommandError("name: lower-case letters, digits and dashes (2-40), not github");
    const meta = credMeta(c);
    await this.locks.run("creds", () => this.wb(["cred", "add", c.name, `--meta=${JSON.stringify(meta)}`], value));
    this.audit("stored credential", c.name, `${c.delivery}${c.hosts.length ? `, ${c.hosts.join(", ")}` : ""}`);
  }

  async updateCredential(name: string, patch: Partial<CredentialInput>): Promise<void> {
    if (!CRED_RE.test(name)) throw new CommandError("no such credential", 404);
    const cur = this.state.credentials([]).find((x) => x.name === name);
    if (!cur) throw new CommandError("no such credential", 404);
    const meta = credMeta({ ...cur, ...patch, name });
    await this.locks.run("creds", () => this.wb(["cred", "edit", name, `--meta=${JSON.stringify(meta)}`]));
    this.audit("edited credential", name, Object.keys(patch).join(", "));
  }

  async rotateCredential(name: string, value: string): Promise<void> {
    if (!CRED_RE.test(name)) throw new CommandError("no such credential", 404);
    await this.locks.run("creds", () => this.wb(["cred", "rotate", name], value));
    this.audit("replaced credential value", name);
  }

  async deleteCredential(name: string): Promise<void> {
    if (!CRED_RE.test(name)) throw new CommandError("no such credential", 404);
    const out = await this.locks.run("creds", () => this.wbJson<{ workbenches: string[] }>(["cred", "rm", name]));
    this.audit("deleted credential", name, out.workbenches.length ? `detached from ${out.workbenches.join(", ")}` : undefined);
  }

  // --- pull requests ------------------------------------------------------------

  async reviewPr(email: string, repo: string, number: number, kind: "approve" | "merge" | "send-back", comment?: string): Promise<string> {
    if (!REPO_RE.test(repo) || !Number.isInteger(number)) throw new CommandError("bad pull request");
    const managed = (await this.github.repos()).some((r) => r.repo.toLowerCase() === repo.toLowerCase());
    if (!managed) throw new CommandError(`${repo} is not a managed repository`, 403);
    const target = `${repo.split("/")[1]}#${number}`;
    if (kind === "approve" || kind === "merge") {
      // GitHub doesn't let you approve your own PR; merging it is still yours to do.
      const me = this.github.connected(email);
      const own = !!me && (await this.github.pullAuthor(repo, number)).toLowerCase() === me.toLowerCase();
      if (own && kind === "approve") throw new CommandError("GitHub doesn't let you approve your own pull request; merge it instead");
      if (!own) {
        await this.github.review(email, repo, number, "APPROVE", comment);
        this.audit("approved PR", target, comment, "you (GitHub)");
      }
      if (kind === "merge") {
        await this.github.merge(email, repo, number);
        this.audit("merged PR", target, "squash", "you (GitHub)");
        return own ? `Merged ${target}` : `Approved and merged ${target}`;
      }
      return `Approved ${target}`;
    }
    const text = comment?.trim();
    if (!text) throw new CommandError("say what should change");
    await this.github.review(email, repo, number, "REQUEST_CHANGES", text);
    this.audit("requested changes on PR", target, text.slice(0, 300), "you (GitHub)");
    const o = this.prOrigin(`https://github.com/${repo}/pull/${number}`);
    if (o) {
      await this.resume(o.workbench, o.runId, `The user reviewed your PR ${repo}#${number} and asked for changes:\n\n${text}\n\nPush the fixes to the same branch.`);
      return `Sent ${target} back to ${o.workbench}`;
    }
    return `Requested changes on ${target}`;
  }
}

export function normHost(h: string): string {
  const host = h.trim().toLowerCase().replace(/\.$/, "");
  if (!HOST_RE.test(host)) throw new CommandError(`not a host name or *.domain: ${h}`);
  return host;
}

function credMeta(c: Partial<CredentialInput>) {
  return {
    description: c.description ?? "", scope: c.scope ?? "", delivery: c.delivery ?? "injected",
    envVar: c.envVar ?? "", hosts: (c.hosts ?? []).map(normHost),
    ...(c.delivery !== "exposed" ? { header: c.header || "Authorization" } : {}),
  };
}

function appliedNote(a: string): string | undefined {
  return { live: "live", restarted: "gateway restarted", pending: "applies when started", "next-run": "applies after the current run" }[a];
}

export function describeSpec(s: Partial<WorkbenchSpec>): string {
  const parts: string[] = [];
  if (s.grants) {
    parts.push(s.grants.map((g) => `${g.repo} (${(["contents", "pullRequests", "issues", "actions", "checks"] as const)
      .filter((k) => g[k] !== "none").map((k) => `${k} ${g[k]}`).join(", ") || "metadata"})`).join("; "));
  }
  if (s.hosts) parts.push(s.hosts.length ? `hosts: ${s.hosts.join(", ")}` : "no extra hosts");
  if (s.credentials) parts.push(s.credentials.length ? `credentials: ${s.credentials.map((c) => `${c.name} as ${c.envVar}`).join(", ")}` : "no credentials");
  if (s.logOnly !== undefined) parts.push(s.logOnly ? "log-only" : "enforcing");
  return parts.join(", ");
}
