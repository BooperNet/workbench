// Saved plans, and the scheduler that runs their issues.
//
// plans.json holds what must not come from GitHub: approved versions,
// attempts, the setup and the usage settings. Everything else is read from
// GitHub, and read again right before a run starts.
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WorkbenchSpec } from "../shared/types.ts";
import { CommandError } from "./exec.ts";
import type { PlanData, PlanGitHub, ProjectFields } from "./plan-github.ts";
import {
  contentHash, contentOf, DEFAULT_QUOTA, neverFits, overrunFactor, pickNext, quotaCheck, readingProblem, statusOf, WINDOWS,
  type Content, type IssueRecord, type IssueRef, type PlanQueue, type QuotaSettings, type Reading, type RunOutcome,
} from "./schedule.ts";

/** OWNER/REPO#N, as the routes accept it. */
const ISSUE_REF_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+#[1-9][0-9]{0,8}$/;

export interface Attempt {
  at: string;
  outcome: RunOutcome;
  workbench: string;
  estimate: number;
  startedBy: "user" | "scheduler";
  runId?: string;
  /** Output tokens, once it has ended. */
  actual?: number;
  error?: string;
  /** Hash of the approved version it ran. Older attempts don't have it. */
  content?: string;
}

/** Automatic merging of one attempt's PR (see merger.ts). */
export interface MergeState {
  /** The attempt this is about: a new one starts over. */
  attempt: string;
  pr?: number;
  /** The round of the run whose result is in `head`. */
  round?: number;
  /** The only commit that may be merged. */
  head?: string;
  /** We asked GitHub to update this head with main, at this time (ms). */
  updating?: { head: string; at: number };
  /** We asked GitHub to merge this head. It may have worked. */
  merging?: string;
  sentBack?: { round: number; times: number };
  retryAt?: number;
  /** GitHub wants the user's review of this commit. */
  reviewFor?: string;
  /** The user's review that already made us try again early. */
  approvalTried?: number;
  why?: string;
  needsUser?: boolean;
}

/** An automatic merge. This is what makes an issue done, not GitHub. */
export interface MergeDone { at: string; attempt: string; pr: number; head: string; commit: string }

export interface StoredRecord extends IssueRecord {
  attempt?: Attempt;
  merge?: MergeState;
}

export interface StoredPlan {
  id: string;
  created: string;
  parent: { id: string; repo: string; number: number };
  projectId: string;
  fields: ProjectFields;
  setup: WorkbenchSpec;
  /** The linked headless workbench, or "" if there is none. */
  workbench: string;
  scheduler: "running" | "paused";
  /** Why it's paused, if it wasn't the user. */
  note?: string;
  records: Record<IssueRef, StoredRecord>;
}

/** A created issue, as GitHub returned it. */
export interface MadeIssue { id: string; databaseId: number; repo: string; number: number }

/** What accepting one proposal has done so far, so a crash can be resumed. */
export interface AcceptState {
  status: "accepting" | "accepted" | "rejected";
  /** The proposal as the user saw it. */
  revision: number;
  hash: string;
  at: string;
  /** Hash of what the user asked to create (no secret values). A retry must match. */
  input?: string;
  /** Issue keys in creation order. */
  order?: string[];
  project?: { id: string; fields: ProjectFields };
  parent?: MadeIssue;
  parentCreating?: boolean;
  issues: Record<string, {
    issue?: MadeIssue; creating?: boolean; deps?: boolean; itemId?: string; fields?: boolean; sub?: boolean; approved?: boolean;
  }>;
  planId?: string;
  rules: string[];
  credentials: string[];
  workbenchMade?: boolean;
  workbenchLinked?: boolean;
}

interface Saved {
  version: 1;
  /** Accepted, rejected and half-accepted plan proposals, by proposal ID. */
  proposals?: Record<string, AcceptState>;
  quota: QuotaSettings;
  plans: StoredPlan[];
  /** Ended runs, oldest first, to judge how good estimates are. */
  history: { estimate: number; actual: number }[];
  /** Attempts from removed plans, so their issues aren't run again unasked. */
  past?: Record<IssueRef, Attempt>;
  /** Automatic merges by issue (lower case). Kept when a plan is removed. */
  merged?: Record<string, MergeDone>;
}

/** A run as recorded by wb: the thread's newest status and total output. */
export interface RunInfo {
  id: string;
  plan?: string;
  repo: string;
  issue?: number;
  started: string;
  status: "queued" | "running" | "pr-opened" | "blocked" | "failed" | "done" | "stopped";
  outputTokens: number;
  /** How many rounds it has had: each resume adds one. */
  rounds: number;
  /** As the agent named it, so it can be any PR. */
  pr?: string;
}

export interface StartInput {
  plan: string;
  workbench: string;
  repo: string;
  number: number;
  content: Content;
  estimate: number;
  startedBy: "user" | "scheduler";
}

/** What the scheduler needs from the rest of the control plane. */
export interface PlanDeps {
  userLogin: string;
  github: Pick<PlanGitHub, "readPlan">;
  runs(workbench: string): RunInfo[];
  /** The workbench exists, is started, and has no run in progress. */
  available(workbench: string): Promise<boolean>;
  start(input: StartInput): Promise<{ id: string }>;
  reading(): Reading | undefined;
  /** Gets a new reading; uses a little quota. */
  checkUsage(): Promise<void>;
  audit(action: string, target: string, detail?: string, actor?: string): void;
  now(): number;
}

const MAX_HISTORY = 50;
const MIN_CHECK_GAP_MS = 10 * 60_000;
const MAX_CHECK_GAP_MS = 60 * 60_000;
const AFTER_RESET_MS = 60_000;
const READ_GAP_MS = 60_000;
/** After this, a start that left no run record is treated as failed. */
const START_TIMEOUT_MS = 5 * 60_000;
/** Clocks differ a little between the Mac and its VM. */
const SKEW_MS = 5_000;

const OUTCOME: Record<RunInfo["status"], RunOutcome> = {
  queued: "running", running: "running", blocked: "blocked", "pr-opened": "review", done: "review", failed: "failed", stopped: "failed",
};

export class Plans {
  private path: string;
  private deps: PlanDeps;
  private saved: Saved;
  private cache = new Map<string, { data?: PlanData; at: number; error?: string }>();
  /** Attempts this process is starting right now: "plan ref". */
  private starting = new Set<string>();
  private nextCheck = 0;
  private lastCheckError?: string;
  /** Why nothing is being scheduled, for the UI. */
  holding?: string;

  constructor(dataDir: string, deps: PlanDeps) {
    this.path = join(dataDir, "plans.json");
    this.deps = deps;
    // A broken file must stop the server, not look like "no plans": the next
    // save would erase every approval and attempt, and issues could run again.
    this.saved = existsSync(this.path) ? parseSaved(readFileSync(this.path, "utf8"))
      : { version: 1, quota: structuredClone(DEFAULT_QUOTA), plans: [], history: [] };
  }

  /** Change the saved state. Nothing changes in memory unless it is on disk. */
  private update<T>(f: (s: Saved) => T): T {
    const next = structuredClone(this.saved);
    const out = f(next);
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(next, null, 1) + "\n", { mode: 0o600, flush: true });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.path);
    this.saved = next;
    return out;
  }

  private updatePlan<T>(id: string, f: (p: StoredPlan, s: Saved) => T): T {
    return this.update((s) => f(need(s.plans.find((p) => p.id === id), "no such plan"), s));
  }

  list(): readonly StoredPlan[] { return this.saved.plans; }
  get(id: string): StoredPlan { return need(this.saved.plans.find((p) => p.id === id), "no such plan"); }
  quota(): QuotaSettings { return this.saved.quota; }
  proposalState(id: string): AcceptState | undefined { return this.saved.proposals?.[id]; }
  saveProposalState(id: string, state: AcceptState): void {
    this.update((s) => { s.proposals = { ...s.proposals, [id]: structuredClone(state) }; });
  }
  factor(): number { return overrunFactor(this.saved.history); }

  /** The last data read from GitHub, with the error if reading it again failed. */
  cached(id: string): { data?: PlanData; at: number; error?: string } | undefined { return this.cache.get(id); }

  async read(id: string): Promise<PlanData> {
    const plan = this.get(id);
    const old = this.cache.get(id);
    try {
      const data = await this.deps.github.readPlan(plan.parent.id, plan.projectId);
      this.cache.set(id, { data, at: this.deps.now() });
      return data;
    } catch (e) {
      this.cache.set(id, { data: old?.data, at: this.deps.now(), error: (e as Error).message });
      throw e;
    }
  }

  // --- changes by the user --------------------------------------------------------

  /** New plans start paused. */
  add(input: Pick<StoredPlan, "parent" | "projectId" | "fields" | "setup" | "workbench">): StoredPlan {
    this.checkLinks(input);
    const plan: StoredPlan = {
      ...structuredClone(input), id: `pl-${randomBytes(4).toString("hex")}`, created: this.iso(), scheduler: "paused", records: {},
    };
    this.update((s) => { s.plans.push(plan); });
    return plan;
  }

  /** An issue or workbench in two plans could be run twice. */
  checkLinks(p: { parent?: { id: string }; workbench?: string }, self?: string): void {
    for (const other of this.saved.plans) {
      if (other.id === self) continue;
      if (p.parent && other.parent.id === p.parent.id) throw new CommandError("that issue is already a plan");
      if (p.workbench && other.workbench === p.workbench) throw new CommandError(`${p.workbench} is already linked to another plan`);
    }
  }

  link(id: string, workbench: string): void {
    this.checkLinks({ workbench }, id);
    this.updatePlan(id, (p) => { p.workbench = workbench; });
  }

  /** Also when the workbench is destroyed. Without one, the plan can't run. */
  unlink(id: string): void {
    this.updatePlan(id, (p) => {
      if (p.scheduler === "running") p.note = `Paused: ${p.workbench} is no longer linked.`;
      p.workbench = "";
      p.scheduler = "paused";
    });
  }

  /** Why an issue can never be scheduled with the current settings, if so. */
  tooBig(estimate: number): string | undefined { return neverFits(estimate, this.saved.quota, this.factor()); }

  /** The plan an issue is in, from the last reads or else from past approvals. */
  planOf(repo: string, number: number): StoredPlan | undefined {
    const ref = `${repo}#${number}`.toLowerCase();
    return this.saved.plans.find((p) => {
      // Records stay when an issue leaves the plan, so they're only a fallback.
      const data = this.cache.get(p.id)?.data;
      return (data ? data.issues.map((i) => i.ref) : Object.keys(p.records)).some((r) => r.toLowerCase() === ref);
    });
  }

  /** Keep setups in step when a rule or credential is renamed or deleted. */
  editSetups(f: (s: WorkbenchSpec) => WorkbenchSpec): void {
    if (this.saved.plans.length) this.update((s) => { for (const p of s.plans) p.setup = f(p.setup); });
  }

  /** For text the user wrote themselves, or put back. */
  saveApproved(id: string, ref: IssueRef, content: Content): void {
    this.updatePlan(id, (p, s) => {
      // An issue that comes from another plan brings its last attempt along.
      const attempt = p.records[ref]?.attempt ?? lastAttempt(s, ref);
      // The pinned commit stays too: otherwise approving again would accept
      // whatever has been pushed since the run.
      const merge = p.records[ref]?.merge;
      p.records[ref] = { ...(attempt ? { attempt: structuredClone(attempt) } : {}), ...(merge ? { merge } : {}), approved: { content: structuredClone(content), at: this.iso() } };
    });
  }

  setSetup(id: string, setup: WorkbenchSpec): void {
    this.updatePlan(id, (p) => { p.setup = structuredClone(setup); });
  }

  /**
   * Forget an issue's approval in this plan. Its last attempt is kept, so it
   * isn't run again by itself if it's added to a plan later.
   */
  forget(id: string, ref: IssueRef): void {
    this.sync();
    const r = this.get(id).records[ref];
    if (this.starting.has(`${id} ${ref}`) || ["starting", "running", "blocked"].includes(r?.attempt?.outcome ?? "")) {
      throw new CommandError("its run hasn't ended; finish or stop it first", 409);
    }
    // Forgetting it now could lose the record of the merge.
    if (r?.merge?.merging) throw new CommandError("its pull request is being merged; try again in a minute", 409);
    if (!r) return;
    this.update((s) => {
      const old = s.past?.[ref];
      if (r.attempt && !(old && old.at > r.attempt.at)) s.past = { ...s.past, [ref]: structuredClone(r.attempt) };
      delete s.plans.find((p) => p.id === id)!.records[ref];
    });
  }

  /** Forget a plan. Nothing changes on GitHub, and its attempts are kept. */
  remove(id: string): void {
    this.sync();
    const plan = this.get(id);
    if (Object.values(plan.records).some((r) => ["starting", "running", "blocked"].includes(r.attempt?.outcome ?? ""))) {
      throw new CommandError("one of its runs hasn't ended; finish or stop it first", 409);
    }
    this.update((s) => {
      for (const [ref, r] of Object.entries(plan.records)) {
        const old = s.past?.[ref];
        if (r.attempt && !(old && old.at > r.attempt.at)) s.past = { ...s.past, [ref]: r.attempt };
      }
      s.plans = s.plans.filter((p) => p.id !== id);
    });
    this.cache.delete(id);
  }

  setScheduler(id: string, scheduler: "running" | "paused"): void {
    if (scheduler === "running" && !this.get(id).workbench) throw new CommandError("link a headless workbench first");
    this.updatePlan(id, (p) => { p.scheduler = scheduler; delete p.note; });
  }

  setQuota(q: QuotaSettings): void {
    for (const w of WINDOWS) {
      if (!(q.reservePct[w] >= 0 && q.reservePct[w] <= 100)) throw new CommandError("a reserve is 0 to 100%");
      if (!(q.tokensPerPct[w] >= 1 && q.tokensPerPct[w] <= 10_000_000)) throw new CommandError("tokens per 1% must be 1 to 10,000,000");
    }
    this.update((s) => { s.quota = structuredClone(q); });
    this.nextCheck = 0;
  }

  /**
   * Approve the version with this hash. It is read again first, so an edit made
   * after the page was loaded is never approved unseen.
   */
  async approve(id: string, ref: IssueRef, hash: string): Promise<void> {
    const issue = need((await this.read(id)).issues.find((i) => i.ref === ref), `${ref} isn't in this plan`);
    if (!issue.complete) throw new CommandError("GitHub returned only part of this issue, so it can't be approved", 409);
    const content = contentOf(issue);
    if (contentHash(content) !== hash) throw new CommandError("the issue has changed since you opened it; look at it again", 409);
    this.saveApproved(id, ref, content);
  }

  /**
   * Run an issue now. This is also the only way to run it again. Usage,
   * dependencies and later edits don't stop it, but it still runs the approved
   * version.
   */
  async runNow(id: string, ref: IssueRef): Promise<{ id: string }> {
    const plan = this.get(id);
    if (!plan.workbench) throw new CommandError("link a headless workbench first");
    if (!plan.records[ref]?.approved) throw new CommandError("approve the issue first");
    this.sync();
    if (this.busy()) throw new CommandError("a plan run is already in progress", 409);
    const issue = need((await this.read(id)).issues.find((i) => i.ref === ref), `${ref} isn't in this plan`);
    if (issue.closed) throw new CommandError("the issue is closed", 409);
    const active = this.get(id).records[ref]?.attempt?.outcome;
    if (active === "blocked") throw new CommandError("its run is waiting for you: answer it, or stop it first", 409);
    if (!(await this.deps.available(plan.workbench))) throw new CommandError(`${plan.workbench} is stopped or busy`, 409);
    return this.startRun(id, ref, "user");
  }

  // --- automatic merging (see merger.ts) ----------------------------------------------

  isMerged(ref: IssueRef): boolean { return Object.hasOwn(this.saved.merged ?? {}, ref.toLowerCase()); }

  /** A plan run is starting or in progress. */
  active(): boolean { return this.busy(); }

  runOf(a: Attempt): RunInfo | undefined {
    return a.runId ? this.deps.runs(a.workbench).find((r) => r.id === a.runId) : undefined;
  }

  /** This PR is another issue's. One PR can only finish one issue. */
  prTaken(repo: string, pr: number, ref: IssueRef): boolean {
    const inRepo = (r: string) => r.slice(0, r.lastIndexOf("#")).toLowerCase() === repo.toLowerCase();
    return Object.entries(this.saved.merged ?? {}).some(([r, m]) => inRepo(r) && m.pr === pr && r !== ref.toLowerCase())
      || this.saved.plans.some((p) => Object.entries(p.records).some(([r, x]) =>
        r.toLowerCase() !== ref.toLowerCase() && inRepo(r) && x.merge?.pr === pr));
  }

  /** Refused if the attempt isn't the current one any more. */
  setMerge(id: string, ref: IssueRef, attempt: string, patch: Partial<MergeState>): MergeState {
    return this.updatePlan(id, (p) => {
      const r = p.records[ref];
      if (r?.attempt?.at !== attempt) throw new CommandError("the issue has been run again", 409);
      // Every save clears an old retry time, unless it sets a new one.
      const { retryAt: _, ...old } = r.merge?.attempt === attempt ? r.merge : { attempt };
      r.merge = { ...old, ...patch, attempt };
      return structuredClone(r.merge);
    });
  }

  recordMerged(id: string, ref: IssueRef, attempt: string, done: Pick<MergeDone, "pr" | "head" | "commit">): void {
    this.updatePlan(id, (p, s) => {
      const r = p.records[ref];
      if (r?.attempt?.at !== attempt) throw new CommandError("the issue has been run again", 409);
      s.merged = { ...s.merged, [ref.toLowerCase()]: { at: this.iso(), attempt, ...done } };
      delete r.merge;
    });
  }

  // --- the scheduler -----------------------------------------------------------------

  private busy(): boolean {
    return this.starting.size > 0 || this.saved.plans.some((p) =>
      Object.values(p.records).some((r) => r.attempt?.outcome === "starting" || r.attempt?.outcome === "running"));
  }

  /** Bring attempts up to date with wb's run records. */
  sync(): void {
    const now = this.deps.now();
    for (const plan of this.saved.plans) {
      for (const [ref, { attempt }] of Object.entries(plan.records)) {
        if (!attempt || this.starting.has(`${plan.id} ${ref}`)) continue;
        const run = this.findRun(plan.id, ref, attempt);
        if (!run) {
          // The server stopped while starting it, and no run appeared.
          const old = now - Date.parse(attempt.at) > START_TIMEOUT_MS;
          if (old && attempt.outcome === "starting") {
            this.finish(plan.id, ref, { outcome: "failed", error: "starting it was interrupted" });
          } else if (old && (attempt.outcome === "running" || attempt.outcome === "blocked")) {
            // Its workbench was destroyed. Otherwise it would block the queue.
            this.finish(plan.id, ref, { outcome: "failed", error: "its run record is gone" });
          }
          continue;
        }
        const outcome = OUTCOME[run.status] ?? "failed";
        const ended = outcome === "review" || outcome === "failed";
        // A PR sent back for changes resumes the run, so ended ones can change too.
        if (outcome !== attempt.outcome || run.id !== attempt.runId || (ended && run.outputTokens !== attempt.actual)) {
          // While it is resumed, the last total stays, so it isn't counted twice.
          this.finish(plan.id, ref, { outcome, runId: run.id, ...(ended ? { actual: run.outputTokens } : {}) });
        }
      }
    }
  }

  private findRun(plan: string, ref: IssueRef, a: Attempt): RunInfo | undefined {
    const runs = this.deps.runs(a.workbench);
    if (a.runId) return runs.find((r) => r.id === a.runId);
    return runs.filter((r) => r.plan === plan && `${r.repo}#${r.issue}`.toLowerCase() === ref.toLowerCase()
      && Date.parse(r.started) >= Date.parse(a.at) - SKEW_MS)
      .sort((x, y) => x.started.localeCompare(y.started))[0];
  }

  private finish(id: string, ref: IssueRef, patch: Partial<Attempt>): void {
    const paused = this.updatePlan(id, (p, s) => {
      const a = p.records[ref]!.attempt!;
      const first = a.actual === undefined;
      const before = a.actual ?? 0;
      Object.assign(a, patch);
      if (a.actual === undefined || a.actual === before) return false;
      if (first && a.outcome === "review") s.history = [...s.history, { estimate: a.estimate, actual: a.actual }].slice(-MAX_HISTORY);
      // The run was allowed to finish, but the plan waits for the user.
      if (a.actual <= a.estimate || before > a.estimate || p.scheduler !== "running") return false;
      p.scheduler = "paused";
      p.note = `Paused: ${ref} used ${a.actual} output tokens, and its estimate was ${a.estimate}.`;
      return true;
    });
    if (paused) this.deps.audit("paused plan", this.name(id), this.get(id).note, "scheduler");
  }

  private async startRun(id: string, ref: IssueRef, startedBy: "user" | "scheduler"): Promise<{ id: string }> {
    // Refs are checked where they arrive, and here too: records are plain objects.
    if (!ISSUE_REF_RE.test(ref)) throw new CommandError("no such issue", 404);
    // Checked again here, with no waiting before the attempt is saved.
    if (this.busy()) throw new CommandError("a plan run is already in progress", 409);
    const plan = this.get(id);
    const approved = need(plan.records[ref]?.approved, "approve the issue first").content;
    const at = ref.lastIndexOf("#");
    const key = `${id} ${ref}`;
    this.starting.add(key);
    try {
      // Saved first: after a crash, a run that may have started isn't repeated.
      this.updatePlan(id, (p, s) => {
        const r = Object.hasOwn(p.records, ref) ? p.records[ref] : undefined;
        if (!r) throw new CommandError("approve the issue first");
        r.attempt = {
          at: this.iso(), outcome: "starting", workbench: p.workbench, estimate: approved.estimate, startedBy, content: contentHash(approved),
        };
        // Run again by the user: it isn't done until its new PR is merged.
        delete r.merge;
        if (s.merged && Object.hasOwn(s.merged, ref.toLowerCase())) delete s.merged[ref.toLowerCase()];
      });
      try {
        const run = await this.deps.start({
          plan: id, workbench: plan.workbench, repo: ref.slice(0, at), number: Number(ref.slice(at + 1)),
          content: approved, estimate: approved.estimate, startedBy,
        });
        this.finish(id, ref, { outcome: "running", runId: run.id });
        return run;
      } catch (e) {
        // It may still have started (for example, if wb timed out).
        const found = this.findRun(id, ref, this.get(id).records[ref]!.attempt!);
        if (found) {
          this.finish(id, ref, { outcome: "running", runId: found.id });
          return { id: found.id };
        }
        this.finish(id, ref, { outcome: "failed", error: (e as Error).message.slice(0, 300) });
        throw e;
      }
    } finally {
      this.starting.delete(key);
    }
  }

  private async queue(p: StoredPlan, data: PlanData | undefined): Promise<PlanQueue> {
    const on = p.scheduler === "running" && !!p.workbench && !!data?.parent.open;
    return { id: p.id, running: on, available: on && await this.deps.available(p.workbench), issues: data?.issues ?? [], records: p.records };
  }

  /** One round of scheduling. Starts at most one run. */
  async schedule(): Promise<void> {
    this.sync();
    this.holding = undefined;
    const on = this.saved.plans.filter((p) => p.scheduler === "running");
    // Paused plans too: the UI shows them, and they are prepared while paused.
    for (const p of this.saved.plans) {
      const c = this.cache.get(p.id);
      if (!c || this.deps.now() - c.at >= READ_GAP_MS) await this.read(p.id).catch(() => undefined);
    }
    if (this.busy()) return;
    const queues = await Promise.all(on.map((p) => {
      const c = this.cache.get(p.id);
      return this.queue(p, c?.error ? undefined : c?.data); // never schedule from old data
    }));
    const merged = (r: IssueRef) => this.isMerged(r);
    const next = pickNext(queues, this.deps.userLogin, (i) => !!this.tooBig(i.estimate), merged);
    if (!next) return;
    const { ref } = next.issue;

    // Usage first: it can take a while, and the issue is checked after it.
    const quota = await this.checkQuota(next.issue.estimate);
    if (!quota.ok) {
      this.holding = `${ref}: ${quota.why}`;
      return;
    }

    // Anything can have changed since the last read: look at it again.
    const fresh = await this.read(next.plan);
    const plan = this.get(next.plan);
    const queue = await this.queue(plan, fresh);
    const issue = fresh.issues.find((i) => i.ref === ref);
    if (!issue || !queue.running || !queue.available || this.busy()
      || statusOf(issue, plan.records[ref], this.deps.userLogin, merged).state !== "ready"
      || issue.estimate !== next.issue.estimate) return; // picked again next round
    const again = quotaCheck(this.deps.reading(), issue.estimate, this.saved.quota, this.factor(), this.deps.now());
    if (!again.ok) {
      this.holding = `${ref}: ${again.why}`;
      return;
    }
    try {
      const run = await this.startRun(plan.id, ref, "scheduler");
      this.deps.audit("started run", `${plan.workbench} · ${ref}`, `approved version, run ${run.id}`, "scheduler");
    } catch (e) {
      // Pause, or the same problem would fail every issue in the queue.
      this.updatePlan(plan.id, (p) => {
        p.scheduler = "paused";
        p.note = `Paused: ${ref} couldn't be started (${(e as Error).message.slice(0, 200)}).`;
      });
      this.deps.audit("paused plan", this.name(plan.id), this.get(plan.id).note, "scheduler");
    }
  }

  /** Check usage, getting a new reading if it's needed and not too soon. */
  private async checkQuota(estimate: number): Promise<{ ok: boolean; why?: string }> {
    const check = () => quotaCheck(this.deps.reading(), estimate, this.saved.quota, this.factor(), this.deps.now());
    const problem = () => readingProblem(this.deps.reading(), this.deps.now());
    const stale = problem();
    if (stale === "missing" || stale === "outdated") {
      const now = this.deps.now();
      if (now < this.nextCheck) {
        return { ok: false, why: this.lastCheckError ?? `Waiting for usage. Next check at ${new Date(this.nextCheck).toISOString()}.` };
      }
      this.nextCheck = now + MIN_CHECK_GAP_MS; // also if the check fails
      this.lastCheckError = undefined;
      try {
        await this.deps.checkUsage();
      } catch (e) {
        this.lastCheckError = `The usage check failed: ${(e as Error).message.slice(0, 200)}`;
        return { ok: false, why: this.lastCheckError };
      }
    }
    const r = check();
    if (!r.ok) {
      // Other use can end before a reset, so look now and then, but not often.
      const now = this.deps.now();
      const wait = r.retryAt === undefined ? MAX_CHECK_GAP_MS : r.retryAt + AFTER_RESET_MS - now;
      this.nextCheck = Math.max(this.nextCheck, now + Math.min(MAX_CHECK_GAP_MS, Math.max(MIN_CHECK_GAP_MS, wait)));
    }
    return r;
  }

  private name(id: string): string {
    return this.cache.get(id)?.data?.parent.title ?? id;
  }

  private iso(): string { return new Date(this.deps.now()).toISOString(); }
}

/** The newest attempt at an issue in any plan, including removed ones. */
function lastAttempt(s: Saved, ref: IssueRef): Attempt | undefined {
  const is = (r: string) => r.toLowerCase() === ref.toLowerCase();
  const all = [...s.plans.flatMap((p) => Object.entries(p.records).filter(([r]) => is(r)).map(([, r]) => r.attempt)),
    ...Object.entries(s.past ?? {}).filter(([r]) => is(r)).map(([, a]) => a)];
  return all.filter((a) => a !== undefined).sort((a, b) => b.at.localeCompare(a.at))[0];
}

function need<T>(v: T | undefined, message: string): T {
  if (v === undefined) throw new CommandError(message, 404);
  return v;
}

function parseSaved(text: string): Saved {
  let s: Saved | undefined;
  try { s = JSON.parse(text) as Saved; } catch { /* below */ }
  if (s?.version !== 1 || !Array.isArray(s.plans) || !Array.isArray(s.history) || !s.quota
    || s.plans.some((p) => !p.id || !p.parent?.id || typeof p.records !== "object" || p.records === null)
    || (s.past !== undefined && (typeof s.past !== "object" || s.past === null))
    || (s.merged !== undefined && (typeof s.merged !== "object" || s.merged === null))
    || (s.proposals !== undefined && (typeof s.proposals !== "object" || s.proposals === null))) {
    throw new Error("plans.json can't be read. Fix or restore it: starting without it could run issues again.");
  }
  return s;
}
