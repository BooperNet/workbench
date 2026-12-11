// The control plane's operations. Workbench changes go through bin/wb (the
// one implementation of policy, gateway and container handling); this layer
// validates input, serializes changes, reads state back, and writes the audit
// log.
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  AgentRequest, AuditEntry, Credential, Decision, EgressEntry, ManagedRepo, NetworkRule, NotifyInfo, PullRequest, Run, RunEvent, Workbench, WorkbenchMode, WorkbenchSpec,
} from "../shared/types.ts";
import { parseAutomerge, parseReleaseReview, type Automerge, type Config, type ReleaseReviewConfig } from "./config.ts";
import { loadJob, ReleaseReview, type JobDefinition } from "./jobs.ts";
import { ReviewGitHub } from "./review-github.ts";
import { CommandError, Locks, wbError, type Exec } from "./exec.ts";
import type { GitHub, OpenIssue } from "./github.ts";
import { DEPS_PERMISSIONS, MergeGitHub } from "./merge-github.ts";
import { DependabotMerger, Merger } from "./merger.ts";
import { KEYS, LoginConsole, type ConsoleKey, type Spawner } from "./login.ts";
import { Notifier } from "./notify.ts";
import { PlanGitHub } from "./plan-github.ts";
import { PlanOps, type Actor, type PlanView, type StandaloneView, type UnplannedView, type UsageView } from "./plan-ops.ts";
import { Planner, PROPOSAL_RE, type AcceptEditsInput, type AcceptInput, type ProposalView } from "./planner.ts";
import { Plans, type RunInfo, type StartInput } from "./plans.ts";
import { Lab } from "./lab.ts";
import { Services } from "./services.ts";
import type { Reading } from "./schedule.ts";
import { MODEL_RE, PREVIEW_PORT_MAX, PREVIEW_PORT_MIN } from "../shared/types.ts";
import { LABEL, NAME_RE, REQUEST_RE, RUN_RE, StateReader, gatewayEvents, parseContainers, parseStream, readAudit, readJson, threadRun, toRun, type Container } from "./state.ts";

export { NAME_RE, RUN_RE };
export const CRED_RE = /^[a-z][a-z0-9-]{1,39}$/;
export const REPO_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
export const HOST_RE = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

export interface Snapshot {
  live: true;
  me: { email: string; github?: string; canConnect: boolean };
  workbenches: Workbench[];
  runs: Run[];
  requests: AgentRequest[];
  notify: NotifyInfo;
  credentials: Credential[];
  rules: NetworkRule[];
  repos: ManagedRepo[];
  pulls: PullRequest[];
  egress: EgressEntry[];
  audit: AuditEntry[];
  plans: PlanView[];
  standalone: StandaloneView[];
  proposals: ProposalView[];
  planner: { workbench: string; exists: boolean; repos: string[] };
  unplanned: UnplannedView[];
  usage: UsageView;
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

/** Resuming after a decision is retried on the next ticks, this many times. */
const MAX_RESUME_TRIES = 5;
const MAX_KNOWN = 2000;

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
  readonly notifier: Notifier;
  readonly plans: Plans;
  readonly ops: PlanOps;
  readonly planner: Planner;
  readonly merger: Merger;
  readonly releaseReview: ReleaseReview;
  readonly depsMerger: DependabotMerger;
  readonly services: Services;
  readonly lab: Lab;
  readonly plannerName: string;
  private ticking = false;
  private scheduling = false;
  private readonly login: LoginConsole;
  private loginsCheckedAt = 0;
  /** Failed automatic resumes, by the blocked round's id. */
  private resumeFailures = new Map<string, { tries: number; error: string; workbench: string }>();

  constructor(cfg: Config, exec: Exec, github: GitHub, notifier = new Notifier(cfg.dataDir, cfg.ntfyServer), spawner?: Spawner) {
    this.cfg = cfg;
    this.login = new LoginConsole(cfg.podman, spawner);
    this.exec = exec;
    this.github = github;
    this.state = new StateReader(cfg.wbHome);
    this.notifier = notifier;
    this.plannerName = cfg.plannerWorkbench ?? "planner";
    mkdirSync(cfg.dataDir, { recursive: true, mode: 0o700 });
    this.services = new Services({
      exec, podman: cfg.podman, wbHome: cfg.wbHome, dataDir: cfg.dataDir, github,
      audit: (action, target, detail) => this.audit(action, target, detail),
    });

    this.lab = new Lab({
      wbHome: cfg.wbHome, dataDir: cfg.dataDir,
      audit: (action, target, detail) => this.audit(action, target, detail),
    });

    const planGithub = new PlanGitHub(github);
    const userLogin = cfg.github.allowedLogin ?? "";
    const reading = () => readJson<Reading | undefined>(join(cfg.wbHome, "usage.json"), undefined);
    const audit = this.audit.bind(this);
    this.plans = new Plans(cfg.dataDir, {
      userLogin, github: planGithub, reading, audit,
      runs: (name) => this.planRuns(name),
      available: (name) => this.available(name),
      start: (input) => this.startPlanRun(input),
      checkUsage: async () => { await this.locks.run("usage", () => this.wb(["usage", "--check", "--json"])); },
      now: () => Date.now(),
      jobs: { running: () => this.releaseReview?.running() ?? 0, waiting: () => !!this.releaseReview?.waiting && !!this.reviewConfig() },
    });
    this.merger = new Merger({
      plans: this.plans, audit, user: userLogin,
      github: new MergeGitHub(github, () => {
        const a = this.automerge();
        return a && cfg.github.mergeKeyFile ? { appId: a.appId, installationId: a.installationId, keyFile: cfg.github.mergeKeyFile } : undefined;
      }),
      config: () => this.automerge(),
      available: (name) => this.available(name),
      sendBack: async (name, runId, message) => { await this.resume(name, runId, message, "merge bot"); },
      notify: (name) => this.notifier.add(name, "merge"),
      now: () => Date.now(),
    });
    // The release review: its own App, which can only write checks in deploy.
    const reviewOwner = this.reviewConfig()?.owner ?? "BooperNet";
    this.releaseReview = new ReleaseReview(cfg.dataDir, {
      api: new ReviewGitHub(github, () => {
        const r = this.reviewConfig();
        return r && cfg.github.reviewKeyFile ? { appId: r.appId, installationId: r.installationId, keyFile: cfg.github.reviewKeyFile } : undefined;
      }, `${reviewOwner}/deploy`),
      job: () => loadJob(cfg.jobsDir!, "release-review"),
      facts: () => ({
        owner: reviewOwner, user: userLogin, mergeBot: this.automerge()?.login, depsBot: this.automerge()?.dependabot?.login,
        mergeRecord: (repo, pr) => this.plans.mergeRecord(repo, pr),
      }),
      ensureWorkbench: (job) => this.ensureJobWorkbench(job),
      canStart: async (name) => {
        if (this.state.workbench(name, [], 0) && !(await this.available(name))) return { ok: false, why: `${name} is busy` };
        return this.plans.canStartJob();
      },
      startRun: async (name, text) => (await this.locks.run(`wb:${name}`,
        () => this.wbJson<{ id: string }>(["run", name, "--brief", "-", "--by", "scheduler", "--json"], text))).id,
      stopRun: async (name, run) => { await this.wb(["stop", name, "--run", run]); },
      runState: (name, run) => {
        const r = this.state.runs(name).find((x) => x.id === run);
        if (!r) return undefined;
        const finished = !["queued", "running"].includes(r.status);
        return { status: r.status, finished, result: finished ? this.state.jobResult(name, run) : undefined };
      },
      audit: (action, target, detail) => this.audit(action, target, detail, "release review"),
      notify: () => this.notifier.add("release-review", "review"),
      now: () => Date.now(),
    });
    // Its own App and key: only it may bypass the protected-files ruleset.
    this.depsMerger = new DependabotMerger({
      github: new MergeGitHub(github, () => {
        const d = this.dependabot();
        return d && cfg.github.depsKeyFile
          ? { appId: d.appId, installationId: d.installationId, keyFile: cfg.github.depsKeyFile, permissions: DEPS_PERMISSIONS } : undefined;
      }),
      config: () => this.dependabot(),
      audit,
      notify: () => this.notifier.add("dependabot", "merge"),
      now: () => Date.now(),
    });
    this.ops = new PlanOps({
      plans: this.plans, github: planGithub, userLogin, reading, audit,
      owner: () => github.installationOwner(),
      repos: async () => (await github.repos()).map((r) => r.repo),
      createWorkbench: async (name, setup) => {
        for (const h of setup.hosts) await this.ensureLibraryRule(h);
        await this.createWorkbench({ name, spec: wholeSetup(setup) });
      },
      applySetup: async (name, setup) => {
        for (const h of setup.hosts) await this.ensureLibraryRule(h);
        await this.applySetup(name, wholeSetup(setup), "from its plan");
      },
      isHeadless: (name) => this.getWorkbench(name, []).mode === "headless",
      workbenchRepos: (name) => { try { return this.getWorkbench(name, []).repos; } catch { return undefined; } },
      isPlanner: (name) => this.isPlanner(name),
      actor: (login, at, repo, number) => this.actor(login, at, repo, number),
      prOf: (name, id) => { const t = this.state.thread(name, id); return t && threadRun(t).pr; },
    });
    this.planner = new Planner({
      plans: this.plans, ops: this.ops, github: planGithub,
      proposals: () => this.state.proposals(this.plannerName),
      owner: () => github.installationOwner(),
      repos: async () => (await github.repos()).map((r) => r.repo),
      workbenchExists: (name) => !!this.state.workbench(name, [], 0),
      isHeadless: (name) => this.getWorkbench(name, []).mode === "headless",
      createWorkbench: async (name, setup) => {
        for (const h of setup.hosts) await this.ensureLibraryRule(h);
        await this.createWorkbench({ name, spec: wholeSetup(setup) });
      },
      normHost,
      addRule: (host) => this.ensureLibraryRule(host, "plan"),
      credentialExists: (name) => this.state.credentials([]).some((c) => c.name === name),
      createCredential: (c, value) => this.createCredential(c, value),
      audit, now: () => Date.now(),
    });
  }

  // --- the planner ------------------------------------------------------------

  /** The planner, or a job workbench: neither may be used by plans or for issues. */
  isPlanner(name: string): boolean {
    const role = this.state.workbench(name, [], 0)?.role;
    return name === this.plannerName || role === "planner" || role === "job";
  }

  /** Reuses the planner workbench, or creates it. Its repos become the ones picked. */
  private async ensurePlanner(repos: string[]): Promise<void> {
    await this.checkRepos(repos);
    const name = this.plannerName;
    const grants = repos.map((repo) => ({ repo, contents: "read", pullRequests: "read", issues: "read", actions: "none", checks: "none" }) as const);
    const cur = this.state.workbench(name, await this.containers(), 0);
    if (!cur) {
      await this.createWorkbench({ name, role: "planner", spec: { grants: [...grants], hosts: [], credentials: [], variables: [], logOnly: false } });
      return;
    }
    if (cur.role !== "planner") throw new CommandError(`${name} exists and isn't a planner workbench`, 409);
    if (cur.gateway !== "running") await this.setPower(name, true);
    const same = cur.repos.length === repos.length && repos.every((r) => cur.repos.some((c) => c.toLowerCase() === r.toLowerCase()));
    if (!same) await this.applySetup(name, { grants: [...grants] }, "repositories picked for a plan");
  }

  /** Start a planner run that refines an existing issue or plan. Its proposal holds edits. */
  async startRefinement(brief: string, ref: string): Promise<Run> {
    const text = brief.trim();
    if (!text) throw new CommandError("say what should change");
    if (text.length > 20_000) throw new CommandError("the brief is longer than 20000 characters");
    const t = await this.planner.targetOf(ref);
    const repos = [...new Map([...t.repos, t.target.ref.replace(/#.*/, "")].map((r) => [r.toLowerCase(), r])).values()];
    await this.checkRepos(repos);
    const name = this.plannerName;
    const raw = await this.locks.run("planner", async () => {
      await this.ensurePlanner(repos);
      if (!(await this.available(name))) throw new CommandError("the planner is busy with another run", 409);
      const stdin = JSON.stringify({ title: t.title, body: t.body, subIssues: t.subIssues });
      return this.locks.run(`wb:${name}`, () => this.wbJson<{ id: string }>(
        ["run", name, "--target", t.target.ref, "--approved-stdin", "--brief", text, "--by", "user", "--json"], stdin));
    });
    // The run is known by its first round's ID: that's what its proposals carry.
    this.plans.saveTarget(raw.id, t.target);
    this.audit("started planner refinement", name, `${t.target.ref} · brief: ${text.slice(0, 300)}`);
    return this.findRun(name, raw.id);
  }

  async startPlannerRun(brief: string, repos: string[]): Promise<Run> {
    const text = brief.trim();
    if (!text) throw new CommandError("write what to plan");
    if (text.length > 20_000) throw new CommandError("the brief is longer than 20000 characters");
    const list = [...new Map(repos.map((r) => [r.toLowerCase(), r])).values()];
    if (!list.length || list.some((r) => !REPO_RE.test(r))) throw new CommandError("pick at least one repository");
    const name = this.plannerName;
    const raw = await this.locks.run("planner", async () => {
      await this.ensurePlanner(list);
      if (!(await this.available(name))) throw new CommandError("the planner is busy with another run", 409);
      return this.locks.run(`wb:${name}`, () => this.wbJson<{ id: string }>(["run", name, "--brief", "-", "--by", "user", "--json"], text));
    });
    this.audit("started planner run", name, `${list.join(", ")} · brief: ${text.slice(0, 300)}`);
    return this.findRun(name, raw.id);
  }

  /** Send feedback to the agent. It answers with a new revision (and a new ID). */
  async refineProposal(pid: string, feedback: string): Promise<Run> {
    const text = feedback.trim();
    if (!text) throw new CommandError("say what should change");
    const e = this.planner.refinable(pid);
    const run = await this.resume(this.plannerName, e.run,
      `The user reviewed your proposal ${pid} (revision ${e.revision}) and asks for changes:\n\n${text}\n\n`
      + "Call propose_plan again with the updated plan and end with PROPOSED: <proposal id>.");
    this.audit("refined plan proposal", e.proposal.title, `${pid}: ${text.slice(0, 300)}`);
    return run;
  }

  async acceptProposal(email: string, pid: string, input: AcceptInput): Promise<{ plan: string }> {
    if (!PROPOSAL_RE.test(pid)) throw new CommandError("no such proposal", 404);
    return this.planner.accept(email, pid, input);
  }

  async acceptEdits(email: string, pid: string, input: AcceptEditsInput): Promise<{ plan: string }> {
    if (!PROPOSAL_RE.test(pid)) throw new CommandError("no such proposal", 404);
    return this.planner.acceptEdits(pid, input, email);
  }

  rejectProposal(pid: string): void {
    this.planner.reject(pid);
  }

  // --- plans ------------------------------------------------------------------

  private planRuns(name: string): RunInfo[] {
    return this.state.runs(name).map((r) => ({
      id: r.id, plan: r.planId, repo: r.repo, issue: r.issue, started: r.started, status: r.status,
      outputTokens: r.usage?.outputTokens ?? 0, rounds: r.rounds ?? 1, pr: r.pr, prs: r.prs,
    }));
  }

  /** Read every time, so that changing config.json works at once. */
  private automerge(): Automerge | undefined {
    if (!this.cfg.github.mergeKeyFile) return undefined;
    try {
      return parseAutomerge(JSON.parse(readFileSync(join(this.cfg.wbHome, "config.json"), "utf8")));
    } catch {
      return undefined; // missing or broken: off
    }
  }

  /** Dependabot merges: off without their own key, or if config.json doesn't list repositories for them. */
  private dependabot() {
    return this.cfg.github.depsKeyFile ? this.automerge()?.dependabot : undefined;
  }

  /** The release review: off without its App, key and jobs folder. */
  private reviewConfig(): ReleaseReviewConfig | undefined {
    if (!this.cfg.github.reviewKeyFile || !this.cfg.jobsDir) return undefined;
    try {
      return parseReleaseReview(JSON.parse(readFileSync(join(this.cfg.wbHome, "config.json"), "utf8")));
    } catch {
      return undefined;
    }
  }

  /** The job's own workbench: read-only access to the job's repositories, nothing else. */
  private async ensureJobWorkbench(job: JobDefinition): Promise<void> {
    const cur = this.state.workbench(job.workbench, [], 0);
    if (cur) {
      if (cur.role !== "job") throw new CommandError(`${job.workbench} exists and isn't a job workbench`, 409);
      return;
    }
    await this.createWorkbench({ name: job.workbench, role: "job", spec: {
      grants: job.repos.map((repo) => ({ repo, contents: "read", pullRequests: "read", issues: "read", actions: "none", checks: "read" })),
      hosts: [], credentials: [], variables: [], logOnly: false } });
    this.audit("created workbench", job.workbench, `job ${job.name}: read-only ${job.repos.join(", ")}`, "release review");
  }

  /** One round of jobs. Separate from tick: GitHub and starting runs can be slow. */
  async jobsRound(): Promise<void> {
    if (!this.reviewConfig()) return;
    await this.releaseReview.round().catch((e) => logError("release review", e));
  }

  /** One round of automatic merging. Separate from tick: GitHub can be slow. */
  async mergeRound(): Promise<void> {
    if (!this.automerge()) return;
    await this.merger.round().catch((e) => logError("merge", e));
    if (this.dependabot()) await this.depsMerger.round().catch((e) => logError("dependabot merge", e));
  }

  private async available(name: string): Promise<boolean> {
    const containers = await this.containers();
    const w = this.state.workbench(name, containers, 0);
    // Any running container counts, also one whose record isn't there yet.
    return !!w && w.mode === "headless" && w.gateway === "running" && !w.currentRunId
      && !containers.some((c) => c.workbench === name && c.state === "running" && c.name.startsWith(`wb-${name}-run-`));
  }

  /** Runs the approved text: it goes on stdin, and wb never reads the issue. */
  private async startPlanRun(i: StartInput): Promise<{ id: string }> {
    const w = this.getWorkbench(i.workbench, []);
    if (!REPO_RE.test(i.repo) || !Number.isInteger(i.number) || i.number < 1) throw new CommandError("bad issue");
    if (!w.repos.some((r) => r.toLowerCase() === i.repo.toLowerCase())) {
      throw new CommandError(`${i.repo} is not one of ${i.workbench}'s repositories`);
    }
    return this.locks.run(`wb:${i.workbench}`, () => this.wbJson<{ id: string }>(
      ["run", i.workbench, `--issue=${i.repo}#${i.number}`, "--approved-stdin", `--plan=${i.plan}`,
        `--by=${i.startedBy}`, "--json"],
      JSON.stringify({ title: i.content.title, body: i.content.body })));
  }

  /** One round of scheduling. Separate from tick: a usage check can take a while. */
  async schedule(): Promise<void> {
    if (this.scheduling) return;
    this.scheduling = true;
    try {
      await this.plans.schedule();
    } catch (e) {
      logError("schedule", e);
    } finally {
      this.scheduling = false;
    }
  }

  /**
   * Who acted on GitHub. Every agent acts as the App, so which one is a guess:
   * the only workbench whose gateway passed a matching write at that time.
   */
  private actor(login: string, at: string, repo: string, number: number): Actor {
    const me = this.cfg.github.allowedLogin;
    if (me && login.toLowerCase() === me.toLowerCase()) return { by: "you", at };
    const bot = readJson<{ github?: { git_name?: string } }>(join(this.cfg.wbHome, "config.json"), {}).github?.git_name;
    if (!bot?.endsWith("[bot]") || login !== bot) return { by: `github:${login || "unknown"}`, at };
    const t = Date.parse(at);
    const near = this.state.workbenchNames().filter((n) => this.state.issueWrites(n).some((w) =>
      Math.abs(w.at - t) <= 5000 && (!w.repo || w.repo === repo.toLowerCase()) && (!w.number || w.number === number)));
    if (near.length !== 1) return { by: "agent", at };
    const run = this.state.runs(near[0]!).find((r) =>
      Date.parse(r.started) <= t + 5000 && (!r.finished || Date.parse(r.finished) >= t - 5000));
    return { by: `agent:${near[0]}`, at, runId: run?.id };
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
      const t = this.state.threads(n).find((rounds) => rounds.some((x) => x.pr === url || x.prs?.includes(url)));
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
        pulls = (await this.github.pulls(repos.map((r) => r.repo), this.prOrigin))
          .map((x) => ({ ...x, automerge: this.merger.handling(x.repo, x.number) ?? this.depsMerger.handling(x.repo, x.number) }));
      } catch (e) {
        errors.push((e as Error).message);
      }
    } else {
      errors.push("GitHub App is not configured: repositories and PRs are unavailable");
    }
    for (const w of workbenches) {
      if (this.state.lockedAt(w.name)) errors.push(`${w.name} is locked after repeated blocked attempts. Check its egress log, then run "wb unlock ${w.name}" on the Mac.`);
    }
    for (const f of this.resumeFailures.values()) {
      if (f.tries >= MAX_RESUME_TRIES) errors.push(`${f.workbench}: could not resume the run after your decision (${f.error}). Resume it by hand.`);
    }
    const requests = workbenches.flatMap((w) => this.state.requests(w.name))
      .map(({ delivered: _, ...r }) => r as AgentRequest)
      .sort((a, b) => b.created.localeCompare(a.created)).slice(0, 200);
    const unplanned = this.github.canRead ? await this.ops.unplanned().catch((e) => {
      errors.push(`Unplanned issues: ${(e as Error).message}`);
      return [];
    }) : [];
    const egress = workbenches.flatMap((w) => this.state.egress(w.name, 200)).sort((a, b) => b.ts.localeCompare(a.ts)).slice(0, 400);
    return {
      live: true,
      me: { email, github: this.github.connected(email), canConnect: this.github.canConnect },
      workbenches,
      runs,
      requests,
      notify: this.notifier.info(),
      credentials: this.state.credentials(workbenches),
      rules: this.rules(),
      repos,
      pulls,
      egress,
      audit: readAudit(this.cfg.dataDir),
      plans: this.ops.views(),
      standalone: this.ops.singles(),
      proposals: this.planner.views(),
      planner: { workbench: this.plannerName, exists: !!workbenches.find((w) => w.name === this.plannerName),
        repos: workbenches.find((w) => w.name === this.plannerName)?.repos ?? [] },
      unplanned,
      usage: this.ops.usage(),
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
    const reports = this.state.statusEvents(wb, rounds[0]!.id);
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
      const end = round.finished ? Date.parse(round.finished) + 1000 : Infinity;
      const gw = [
        ...gatewayEvents(egress, round.started, round.finished),
        ...reports.filter((e) => Date.parse(e.t) >= Date.parse(round.started) - 1000 && Date.parse(e.t) <= end),
      ].sort((a, b) => Date.parse(a.t) - Date.parse(b.t));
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

  async createWorkbench(input: { name: string; spec: WorkbenchSpec; mode?: WorkbenchMode; role?: "planner" | "job"; model?: string; preview?: number; startIssue?: { repo: string; number: number }; startPrompt?: string }): Promise<Workbench> {
    const { name, spec } = input;
    if (!NAME_RE.test(name)) throw new CommandError("name: lower-case letters, digits and dashes, max 20");
    const interactive = input.mode === "interactive";
    if (interactive && (input.role || input.model || input.startIssue || input.startPrompt)) {
      throw new CommandError("an interactive workbench has no role, model or first run: it uses your claude.ai login and Remote Control");
    }
    const model = checkModel(input.model);
    await this.checkRepos(spec.grants.map((g) => g.repo));
    const preview = input.preview === undefined ? undefined : checkPort(input.preview);
    await this.locks.run(`wb:${name}`, () => this.wb(["create", name, "--mode", interactive ? "rc" : "run", ...(input.role ? ["--role", input.role] : []),
      ...(model ? [`--model=${model}`] : []), ...(preview ? [`--preview=${preview}`] : []), "--spec", "-", "--json"], JSON.stringify(spec)));
    this.audit("created workbench", name, [interactive && "interactive", describeSpec(spec), model && `model ${model}`, preview && `preview of port ${preview}`].filter(Boolean).join(", "));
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

  async setSetup(name: string, spec: Partial<WorkbenchSpec>): Promise<string> {
    if (this.plans.list().some((p) => p.workbench === name)) {
      throw new CommandError(`${name} gets its setup from its plan; change it there, or unlink it first`, 409);
    }
    return this.applySetup(name, spec);
  }

  private async applySetup(name: string, spec: Partial<WorkbenchSpec>, what?: string): Promise<string> {
    if (!NAME_RE.test(name)) throw new CommandError("no such workbench", 404);
    if (spec.grants) await this.checkRepos(spec.grants.map((g) => g.repo));
    const out = await this.locks.run(`wb:${name}`, () =>
      this.wbJson<{ applied: string }>(["set", name, "--spec", "-", "--json"], JSON.stringify(spec)));
    this.audit("changed workbench setup", name, [what, describeSpec(spec), appliedNote(out.applied)].filter(Boolean).join("; "));
    return out.applied;
  }

  async setPower(name: string, on: boolean): Promise<void> {
    this.getWorkbench(name, []);
    await this.locks.run(`wb:${name}`, () => this.wb([on ? "start" : "stop", name]));
    this.audit(on ? "started workbench" : "stopped workbench", name);
  }

  /** For the next runs; a run that is going keeps its model. Undefined: Claude Code's default. */
  async setModel(name: string, model: string | undefined): Promise<void> {
    this.getWorkbench(name, []);
    const m = checkModel(model);
    await this.locks.run(`wb:${name}`, () => this.wb(["model", name, m ?? "default", "--json"]));
    this.audit("changed model", name, m ?? "Claude Code's default");
  }

  /**
   * Close a plan and its open issues on GitHub ("completed" or, to delete it,
   * "not_planned"), forget it, and destroy its workbench if asked.
   */
  async closePlan(email: string, id: string, reason: "completed" | "not_planned" | "forget", destroyWorkbench: boolean): Promise<{ message: string }> {
    const { workbench, closed } = await this.ops.closePlan(email, id, reason);
    const what = reason === "forget" ? "Plan removed; nothing changed on GitHub"
      : `${reason === "completed" ? "Plan completed" : "Plan deleted"}: closed ${closed} issue${closed === 1 ? "" : "s"}`;
    if (!destroyWorkbench || !workbench) return { message: what };
    try {
      // A run started by hand, or for a standalone issue, would be cut off.
      const busy = (await this.containers()).some((c) => c.workbench === workbench && c.state === "running" && c.name.startsWith(`wb-${workbench}-run-`));
      if (busy) throw new CommandError(`${workbench} has a run going`, 409);
      await this.destroy(workbench);
    } catch (e) {
      throw new CommandError(`${what}, but ${workbench} wasn't destroyed: ${(e as Error).message}. Destroy it from its settings.`, 424);
    }
    return { message: `${what} and destroyed ${workbench}` };
  }

  // --- interactive workbenches: login console ---------------------------------

  /** An interactive workbench whose rc container runs and that isn't locked. */
  private async liveRc(name: string): Promise<Workbench> {
    const w = this.getWorkbench(name, await this.containers());
    if (w.mode !== "interactive") throw new CommandError(`${name} is headless: it uses the stored token, not a login`, 409);
    if (this.state.lockedAt(name)) throw new CommandError(`${name} is locked`, 423);
    if (w.state === "stopped") throw new CommandError(`${name} isn't running; start it first`, 409);
    return w;
  }

  async startLogin(name: string): Promise<{ url: string }> {
    await this.liveRc(name);
    await this.endLoginProcess(name);
    const url = await this.login.start(name);
    this.audit("started claude.ai login", name);
    return { url };
  }

  async submitLogin(name: string, code: string): Promise<{ loggedIn: boolean }> {
    await this.liveRc(name);
    try {
      await this.login.submit(name, code);
    } finally {
      await this.endLoginProcess(name);
    }
    const loggedIn = await this.checkLogin(name);
    this.audit(loggedIn ? "logged in to claude.ai" : "claude.ai login failed", name);
    if (!loggedIn) throw new CommandError("claude.ai didn't accept that code; start the login again", 422);
    return { loggedIn };
  }

  async cancelLogin(name: string): Promise<void> {
    if (!NAME_RE.test(name)) return;
    this.login.cancel(name);
    if (this.state.workbench(name, [], 0)?.mode === "interactive") await this.endLoginProcess(name);
  }

  /** Stopping `podman exec` can leave the login running in the container. */
  private async endLoginProcess(name: string): Promise<void> {
    await this.exec([this.cfg.podman, "exec", `wb-${name}-rc`, "pkill", "-KILL", "-f", "^claude auth login"], { timeoutMs: 15_000 });
  }

  /** What `claude auth status` says. Only the boolean is used: the container is the agent's. */
  private async checkLogin(name: string): Promise<boolean> {
    const r = await this.exec([this.cfg.podman, "exec", `wb-${name}-rc`, "claude", "auth", "status"], { timeoutMs: 60_000 });
    let ok = false;
    try { ok = r.code === 0 && (JSON.parse(r.stdout) as { loggedIn?: unknown }).loggedIn === true; } catch { ok = false; }
    this.state.logins.set(name, ok);
    return ok;
  }

  /** Remote Control's screen (its tmux pane), as untrusted text. */
  async consoleScreen(name: string): Promise<{ screen: string; loggedIn: boolean }> {
    const w = await this.liveRc(name);
    const r = await this.exec([this.cfg.podman, "exec", `wb-${name}-rc`, "tmux", "capture-pane", "-p", "-t", "rc", "-S", "-40"], { timeoutMs: 15_000 });
    if (r.code !== 0) throw new CommandError("Couldn't read Remote Control's screen", 502);
    return { screen: r.stdout.replace(/\s+$/, "").slice(-4000), loggedIn: !!w.loggedIn };
  }

  /** One key from a fixed set, for Remote Control's first-run prompts. Never text. */
  async consoleKey(name: string, key: ConsoleKey): Promise<void> {
    if (!(KEYS as readonly string[]).includes(key)) throw new CommandError("not an allowed key");
    await this.liveRc(name);
    const r = await this.exec([this.cfg.podman, "exec", `wb-${name}-rc`, "tmux", "send-keys", "-t", "rc", key], { timeoutMs: 15_000 });
    if (r.code !== 0) throw new CommandError("Couldn't send the key", 502);
    this.audit("answered Remote Control prompt", name, key);
  }

  /** Every 30 s: whether each running interactive workbench has a login (a file test, no claude start). */
  private async refreshLogins(containers: Container[]): Promise<void> {
    if (Date.now() - this.loginsCheckedAt < 30_000) return;
    this.loginsCheckedAt = Date.now();
    for (const w of this.workbenches(containers)) {
      if (w.mode !== "interactive") continue;
      if (!containers.some((c) => c.name === `wb-${w.name}-rc` && c.state === "running")) continue;
      const r = await this.exec([this.cfg.podman, "exec", `wb-${w.name}-rc`, "test", "-s", "/home/agent/.claude/.credentials.json"], { timeoutMs: 15_000 });
      this.state.logins.set(w.name, r.code === 0);
    }
  }

  /** The preview setting: a port, or null for off. Approved requests are separate (revoke them). */
  async setPreview(name: string, port: number | null): Promise<{ url?: string; running: boolean }> {
    this.getWorkbench(name, []);
    const p = port === null ? null : checkPort(port);
    const out = await this.locks.run(`wb:${name}`, () =>
      this.wbJson<{ url: string | null; running: boolean }>(["preview", name, p === null ? "off" : String(p), "--json"]));
    this.audit(p === null ? "turned preview off" : "turned preview on", name, p === null ? undefined : `port ${p}, ${out.url}`);
    return { url: out.url ?? undefined, running: out.running };
  }

  async setLogOnly(name: string, logOnly: boolean): Promise<void> {
    this.getWorkbench(name, []);
    await this.locks.run(`wb:${name}`, () => this.wb(["policy", name, logOnly ? "log" : "enforce"]));
    this.audit(logOnly ? "set gateway log-only" : "set gateway enforcing", name);
  }

  async destroy(name: string): Promise<void> {
    this.getWorkbench(name, []);
    // First, so the scheduler can't start a run in it meanwhile.
    for (const p of this.plans.list()) if (p.workbench === name) this.ops.unlink(p.id);
    this.plans.workbenchGone(name);
    await this.locks.run(`wb:${name}`, () => this.wb(["destroy", name, "-y", "--keep-logs"]));
    this.audit("destroyed workbench", name, "logs archived");
  }

  /** A run on an issue, from a prompt, or both (the prompt then adds to the issue). */
  async startRun(name: string, t: { repo?: string; issue?: number; prompt?: string; model?: string }): Promise<Run> {
    const w = this.getWorkbench(name, await this.containers());
    if (w.mode !== "headless") throw new CommandError("runs need a headless workbench");
    if (w.role === "planner") throw new CommandError("a planner takes a brief: start it from the planner page");
    if (w.role === "job") throw new CommandError("a job workbench only runs its job");
    const prompt = t.prompt?.trim() ?? "";
    if (prompt.length > 8000) throw new CommandError("the prompt is longer than 8000 characters");
    const model = checkModel(t.model);
    const args = ["run", name, "--by", "user", "--json", ...(model ? [`--model=${model}`] : [])];
    let title: string | undefined;
    if (t.issue !== undefined) {
      const repo = t.repo ?? "";
      if (!REPO_RE.test(repo) || !Number.isInteger(t.issue) || t.issue < 1) throw new CommandError("bad issue");
      if (!w.repos.some((r) => r.toLowerCase() === repo.toLowerCase())) throw new CommandError(`${repo} is not one of ${name}'s repositories`);
      // Otherwise it would run the current text, and the scheduler could run it too.
      const queued = this.plans.queueOf(repo, t.issue);
      if (queued) throw new CommandError(`that issue is ${queued.id.startsWith("si-") ? "a standalone issue" : "in a plan"}; run it from there`, 409);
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
    this.audit("started run", `${name} · ${target}`, [title, model && `model ${model}`, prompt && `prompt: ${prompt.slice(0, 300)}`].filter(Boolean).join(" · ") || undefined);
    return this.findRun(name, raw.id);
  }

  async resume(name: string, runId: string, message: string, actor?: string): Promise<Run> {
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
    this.audit("resumed run", `${name} · ${rounds[0]!.issue ? `${(prev.repo ?? "").split("/")[1]}#${prev.issue}` : rounds[0]!.id}`, msg.slice(0, 300), actor);
    return this.findRun(name, raw.id);
  }

  async stopRun(name: string, runId: string): Promise<void> {
    const rounds = NAME_RE.test(name) && RUN_RE.test(runId) ? this.state.thread(name, runId) : undefined;
    if (!rounds) throw new CommandError("no such run", 404);
    await this.wb(["stop", name, "--run", rounds[rounds.length - 1]!.id]);
    this.audit("stopped run", `${name} · ${runId}`);
  }

  // --- agent requests -------------------------------------------------------

  /** wb checks the decision again and applies it; see `wb decide`. */
  async decide(name: string, id: string, d: Decision): Promise<{ applied: string }> {
    this.getWorkbench(name, []);
    const find = () => (REQUEST_RE.test(id) ? this.state.requests(name).find((r) => r.id === id) : undefined);
    const req = find();
    if (!req) throw new CommandError("no such request", 404);
    if (d.approve && req.kind === "repo") await this.checkRepos([req.repo]);
    this.announce(); // the audit log has the request before the decision
    // Same lock as sweeps and runs, so nothing changes the workbench meanwhile.
    const out = await this.locks.run(`wb:${name}`, () =>
      this.wbJson<{ granted?: string; answer?: string; applied: string }>(["decide", name, id], JSON.stringify(d)));
    const asked = describeRequest(req);
    const question = req.kind === "question";
    const verb = question ? (d.approve ? "answered" : "dismissed") : !d.approve ? "denied" : d.narrowed ? "approved with changes" : "approved";
    this.audit(`${verb} ${req.kind}`, `${asked} for ${name}`,
      [out.answer && `answer: ${out.answer}`, out.granted && `granted: ${out.granted}`, d.approve && !question && `expires: ${d.expiry}`, !question && appliedNote(out.applied), d.note]
        .filter(Boolean).join("; ") || undefined);
    if (d.approve && req.kind === "egress") await this.ensureLibraryRule(out.granted ?? req.domain, "approved request");
    void this.tick();
    return { applied: out.applied };
  }

  async revoke(name: string, id: string): Promise<string> {
    this.getWorkbench(name, []);
    if (!REQUEST_RE.test(id)) throw new CommandError("no such request", 404);
    const what = this.state.workbench(name, [], 0)?.additions?.find((a) => a.requestId === id)?.what;
    const out = await this.locks.run(`wb:${name}`, () => this.wbJson<{ applied: string }>(["revoke", name, id]));
    this.audit("revoked approved access", `${what ?? id} for ${name}`, appliedNote(out.applied));
    return out.applied;
  }

  /** Background work: clean up, record and announce new events, resume runs. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const containers = await this.containers();
      await this.stopLocked(containers);
      await this.refreshLogins(containers).catch((e) => logError("check logins", e));
      await this.collectFinished(containers);
      await this.sweep();
      this.announce();
      for (const name of this.state.workbenchNames()) {
        await this.resumeDecided(name, containers).catch((e) => logError("resume after decision", e));
      }
      await this.notifier.flush();
    } catch (e) {
      logError("tick", e);
    } finally {
      this.ticking = false;
    }
  }

  /**
   * The gateway already refuses everything for a locked workbench. This also
   * stops its containers. Only `wb unlock` on the Mac removes the lock: there
   * is deliberately no route for it.
   */
  private async stopLocked(containers: Container[]): Promise<void> {
    for (const name of this.state.workbenchNames()) {
      if (!this.state.lockedAt(name) || !containers.some((c) => c.workbench === name && c.state === "running")) continue;
      try {
        await this.locks.run(`wb:${name}`, async () => {
          if (!this.state.lockedAt(name)) return; // unlocked while we waited
          await this.wb(["stop", name]);
          this.audit("stopped locked workbench", name, "repeated blocked attempts", "control plane");
        });
      } catch (e) {
        logError("stop locked workbench", e);
      }
    }
  }

  private async sweep(): Promise<void> {
    for (const name of this.state.workbenchNames()) {
      if (!this.state.hasAdditions(name) && !this.state.requests(name).some((r) => r.state === "pending")) continue;
      const before = this.state.workbench(name, [], 0)?.additions ?? [];
      try {
        const out = await this.locks.run(`wb:${name}`, () =>
          this.wbJson<Record<string, { removed: string[]; expired: string[]; error?: string }>>(["sweep", name]));
        const r = out[name];
        for (const id of r?.removed ?? []) {
          this.audit("access expired", `${before.find((a) => a.requestId === id)?.what ?? id} for ${name}`, undefined, "control plane");
        }
        for (const id of r?.expired ?? []) this.audit("closed request", `${id} for ${name}`, "its run ended", "control plane");
        if (r?.error) logError("sweep", new Error(r.error));
      } catch (e) {
        logError("sweep", e);
      }
    }
  }

  /** A run's requests that are still open, and decisions it hasn't been told. */
  private waiting(name: string, root: string) {
    const mine = this.state.requests(name).filter((r) => r.runId === root);
    return {
      pending: mine.filter((r) => r.state === "pending").length,
      news: mine.filter((r) => r.state !== "pending" && !r.delivered).length,
    };
  }

  /** Resume the latest run if it is blocked and all its requests are decided. */
  private async resumeDecided(name: string, containers: Container[]): Promise<void> {
    const w = this.state.workbench(name, containers, 0);
    // A stopped workbench stays stopped; a running one finishes first.
    if (!w || w.mode !== "headless" || w.gateway !== "running" || w.currentRunId) return;
    for (const rounds of this.state.threads(name)) {
      const last = rounds[rounds.length - 1]!;
      if (last.status !== "blocked") continue;
      const { pending, news } = this.waiting(name, rounds[0]!.id);
      if (pending || !news) continue;
      const failed = this.resumeFailures.get(last.id);
      if (failed && failed.tries >= MAX_RESUME_TRIES) continue;
      try {
        await this.locks.run(`wb:${name}`, async () => {
          // The user may have answered it while we waited for the lock.
          const now = this.state.thread(name, last.id);
          if (now?.[now.length - 1]?.id !== last.id) return;
          await this.wbJson(["resume", name, last.id, "--json", "--decisions"]);
          this.audit("resumed run", `${name} · ${rounds[0]!.id}`, "all its requests were decided", "control plane");
        });
        this.resumeFailures.delete(last.id);
      } catch (e) {
        this.resumeFailures.set(last.id, { tries: (failed?.tries ?? 0) + 1, error: (e as Error).message, workbench: name });
        throw e;
      }
      return; // one run at a time per workbench
    }
  }

  /** Audit and announce requests and blocked runs not seen before. */
  private announce(): void {
    const path = join(this.cfg.dataDir, "known-events.json");
    // On the very first start, existing blocked runs aren't news.
    const first = !existsSync(path);
    const order = readJson<string[]>(path, []);
    const known = new Set(order);
    const fresh: string[] = [];
    // Runs that ended without a PR before this was added aren't news either.
    const doneSeeded = known.has("done/seeded");
    const isNew = (key: string) => {
      if (known.has(key)) return false;
      known.add(key);
      fresh.push(key);
      return true;
    };
    for (const name of this.state.workbenchNames()) {
      const locked = this.state.lockedAt(name);
      if (locked && isNew(`${name}/locked/${locked}`)) {
        this.audit("kill switch locked workbench", name, "repeated blocked attempts", `gateway:${name}`);
        this.notifier.add(name, "locked");
      }
      for (const r of this.state.requests(name)) {
        if (!isNew(`${name}/${r.id}`)) continue;
        this.audit(`requested ${r.kind}`, describeRequest(r), undefined, `agent:${name}`);
        if (r.state === "pending") this.notifier.add(name, r.kind);
      }
      for (const rounds of this.state.threads(name)) {
        const last = rounds[rounds.length - 1]!;
        if (last.status !== "blocked") continue;
        // Waiting on requests (already announced) or about to resume.
        const { pending, news } = this.waiting(name, rounds[0]!.id);
        const stuck = (this.resumeFailures.get(last.id)?.tries ?? 0) >= MAX_RESUME_TRIES;
        if (pending || (news && !stuck)) continue;
        if (isNew(`${name}/blocked/${last.id}`) && !first) this.notifier.add(name, "blocked");
      }
      // A plan or standalone issue's run that ended without a PR: the user checks it and closes the issue.
      for (const run of this.planRuns(name)) {
        if (run.plan && run.status === "done" && isNew(`${name}/done/${run.id}`) && !first && doneSeeded) this.notifier.add(name, "done");
      }
    }
    isNew("done/seeded");
    if (fresh.length || first) writeFileSync(path, JSON.stringify([...order, ...fresh].slice(-MAX_KNOWN)), { mode: 0o600 });
  }

  setNotify(action: "on" | "off" | "new-topic"): void {
    this.notifier.set(action);
    this.audit({ on: "turned on notifications", off: "turned off notifications", "new-topic": "changed the notification topic" }[action], "ntfy");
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
      // The setup's own hosts only: approved requests keep their expiry, and
      // an approval for one host is never carried over to another.
      for (const w of this.workbenches([])) {
        if (to !== host) await this.revokeHost(w, host);
        const hosts = setupHosts(w);
        let next = hosts.map((h) => (h === host ? to : h));
        if (wasBase && patch.tier === "library" && keepOn && !next.includes(to)) next = [...next, to];
        if (next.join() !== hosts.join()) await this.locks.run(`wb:${w.name}`, () => this.wb(["set", w.name, "--spec", "-"], JSON.stringify({ hosts: next })));
      }
      if (to !== host) this.plans.editSetups((s) => ({ ...s, hosts: [...new Set(s.hosts.map((h) => (h === host ? to : h)))] }));
      if (wasBase && patch.tier === "library" && keepOn) {
        this.plans.editSetups((s) => ({ ...s, hosts: [...new Set([...s.hosts, to])] }));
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
      this.plans.editSetups((s) => ({ ...s, hosts: s.hosts.filter((h) => h !== host) }));
      for (const w of this.workbenches([])) {
        if (!w.allow.some((a) => a.host === host)) continue;
        users.push(w.name);
        await this.revokeHost(w, host);
        const hosts = setupHosts(w);
        if (!hosts.includes(host)) continue;
        await this.locks.run(`wb:${w.name}`, () => this.wb(["set", w.name, "--spec", "-"], JSON.stringify({ hosts: hosts.filter((h) => h !== host) })));
      }
      await this.applyAll();
    });
    this.audit("deleted network rule", host, users.length ? `removed from ${users.join(", ")}` : undefined);
  }

  private async revokeHost(w: Workbench, host: string): Promise<void> {
    for (const a of w.additions ?? []) {
      if (a.kind === "egress" && a.what === host) await this.revoke(w.name, a.requestId);
    }
  }

  /** A host typed into a workbench's checklist, or approved, joins the library. */
  async ensureLibraryRule(host: string, source: NetworkRule["source"] = "added by you"): Promise<void> {
    host = normHost(host);
    await this.locks.run("rules", async () => {
      const rules = this.rules();
      if (rules.some((r) => r.host === host)) return;
      this.saveRules([...rules, { host, tier: "library", source, created: new Date().toISOString() }]);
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
    this.plans.editSetups((s) => ({ ...s, credentials: s.credentials.filter((c) => c.name !== name) }));
    this.audit("deleted credential", name, out.workbenches.length ? `detached from ${out.workbenches.join(", ")}` : undefined);
  }

  // --- pull requests ------------------------------------------------------------

  /**
   * A push or a new target just before the approval would be covered by it, as
   * GitHub only withdraws approvals when something changes after them. If we
   * can't tell, it's withdrawn too.
   */
  private async confirmApproval(email: string, repo: string, number: number, head: string, review: number, target: string): Promise<void> {
    const now = await this.github.pullInfo(repo, number).catch(() => undefined);
    if (now?.head === head && now.base === "main") return;
    const why = now ? "changed while you were approving it" : "couldn't be checked after you approved it";
    try {
      await this.github.dismissReview(email, repo, number, review, `Withdrawn: the pull request ${why}.`);
    } catch (e) {
      this.audit("couldn't withdraw approval", target, why, "control plane");
      throw new CommandError(`${target} ${why}, and YOUR APPROVAL COULDN'T BE WITHDRAWN. Dismiss your review on GitHub now. (${(e as Error).message.slice(0, 200)})`, 409);
    }
    this.audit("withdrew approval", target, why, "control plane");
    throw new CommandError(`${target} ${why}, so your approval was withdrawn. Look at it again.`, 409);
  }

  /** Close without merging, as the user. The issue and its run stay as they are. */
  async closePr(email: string, repo: string, number: number, comment?: string): Promise<string> {
    if (!REPO_RE.test(repo) || !Number.isInteger(number)) throw new CommandError("bad pull request");
    const managed = (await this.github.repos()).some((r) => r.repo.toLowerCase() === repo.toLowerCase());
    if (!managed) throw new CommandError(`${repo} is not a managed repository`, 403);
    const target = `${repo.split("/")[1]}#${number}`;
    const pull = await this.github.pullInfo(repo, number);
    if (!pull.open) throw new CommandError(`${target} is already closed`, 409);
    const text = comment?.trim() || undefined;
    await this.github.closePull(email, repo, number, text);
    this.audit("closed PR", target, text?.slice(0, 300), "you (GitHub)");
    return `Closed ${target}`;
  }

  async reviewPr(email: string, repo: string, number: number, kind: "approve" | "merge" | "send-back", head?: string, comment?: string): Promise<string> {
    if (!REPO_RE.test(repo) || !Number.isInteger(number)) throw new CommandError("bad pull request");
    const managed = (await this.github.repos()).some((r) => r.repo.toLowerCase() === repo.toLowerCase());
    if (!managed) throw new CommandError(`${repo} is not a managed repository`, 403);
    const target = `${repo.split("/")[1]}#${number}`;
    const pull = await this.github.pullInfo(repo, number);
    if (pull.fork) throw new CommandError(`${target} comes from a fork, so it can't be handled here`, 403);
    if (kind === "approve" || kind === "merge") {
      // Only what the user looked at: the PR can change while they read it.
      if (!head) throw new CommandError("reload the page: it must say which commit you reviewed");
      if (!pull.open) throw new CommandError(`${target} is closed`, 409);
      // Otherwise its diff may not show everything, and it could be pointed at
      // main after it's approved.
      if (pull.base !== "main") throw new CommandError(`${target} is for ${pull.base}, not main`, 409);
      if (pull.head !== head) throw new CommandError(`${target} has changed since you opened its diff. Look at it again.`, 409);
      // GitHub doesn't let you approve your own PR; merging it is still yours to do.
      const me = this.github.connected(email);
      const own = !!me && pull.author.toLowerCase() === me.toLowerCase();
      if (own && kind === "approve") throw new CommandError("GitHub doesn't let you approve your own pull request; merge it instead");
      if (!own) {
        const review = await this.github.approve(email, repo, number, head, comment);
        await this.confirmApproval(email, repo, number, head, review, target);
        this.audit("approved PR", target, [`commit ${head.slice(0, 7)}`, comment].filter(Boolean).join(" · "), "you (GitHub)");
      }
      if (kind === "merge") {
        await this.github.merge(email, repo, number, head);
        this.audit("merged PR", target, `squash, commit ${head.slice(0, 7)}`, "you (GitHub)");
        return own ? `Merged ${target}` : `Approved and merged ${target}`;
      }
      return `Approved ${target}`;
    }
    const text = comment?.trim();
    if (!text) throw new CommandError("say what should change");
    await this.github.requestChanges(email, repo, number, text);
    this.audit("requested changes on PR", target, text.slice(0, 300), "you (GitHub)");
    const o = this.prOrigin(`https://github.com/${repo}/pull/${number}`);
    if (o) {
      await this.resume(o.workbench, o.runId, `The user reviewed your PR ${repo}#${number} and asked for changes:\n\n${text}\n\nPush the fixes to the same branch.`);
      return `Sent ${target} back to ${o.workbench}`;
    }
    return `Requested changes on ${target}`;
  }
}

function checkPort(port: number): number {
  if (!Number.isInteger(port) || port < PREVIEW_PORT_MIN || port > PREVIEW_PORT_MAX) {
    throw new CommandError(`port: a number from ${PREVIEW_PORT_MIN} to ${PREVIEW_PORT_MAX}`);
  }
  return port;
}

function checkModel(model: string | undefined): string | undefined {
  const m = model?.trim();
  if (!m || m === "default") return undefined;
  if (!MODEL_RE.test(m)) throw new CommandError("model: a Claude model ID or alias, like claude-sonnet-5-5 or opus");
  return m;
}

/** Every part of a setup, so applying it leaves nothing of the old one. */
function wholeSetup(s: WorkbenchSpec): WorkbenchSpec {
  return { grants: s.grants, hosts: s.hosts, credentials: s.credentials, variables: s.variables ?? [], logOnly: !!s.logOnly };
}

/** Hosts in the setup itself, without approved requests. */
function setupHosts(w: Workbench): string[] {
  return w.allow.filter((a) => a.addedBy === "user").map((a) => a.host);
}

function describeRequest(r: AgentRequest): string {
  if (r.kind === "egress") return r.domain;
  if (r.kind === "question") return `“${r.question.replace(/\s+/g, " ").slice(0, 200)}”`;
  if (r.kind === "preview") return `port ${r.port}`;
  return r.kind === "secret" || r.kind === "variable" ? r.name : `${r.repo} (${r.permission})`;
}

function logError(what: string, e: unknown): void {
  console.error(JSON.stringify({ level: 40, msg: `${what} failed`, error: (e as Error).message }));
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
  if (s.variables) parts.push(s.variables.length ? `variables: ${s.variables.map((v) => v.name).join(", ")}` : "no variables");
  if (s.logOnly !== undefined) parts.push(s.logOnly ? "log-only" : "enforcing");
  return parts.join(", ");
}
