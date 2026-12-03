// Saved plans and standalone issues, and the scheduler that runs them.
//
// A queue is a plan (pl-…: a parent issue's sub-issues) or a standalone issue
// (si-…: one issue, run in a workbench the user picked). plans.json holds
// what must not come from GitHub: approved versions, attempts, the setup and
// the usage settings. Everything else is read from GitHub, and read again
// right before a run starts.
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WorkbenchSpec } from "../shared/types.ts";
import { CommandError } from "./exec.ts";
import type { PlanData, PlanGitHub, PlanIssueData, Priority, ProjectFields } from "./plan-github.ts";
import {
  contentHash, contentOf, DEFAULT_QUOTA, MAX_RUNS_LIMIT, normalQuota, pickNext, quotaCheck, readingProblem, statusOf, WINDOWS,
  type Content, type IssueRecord, type IssueRef, type PlanQueue, type QuotaSettings, type Reading, type RunOutcome, type RunResult,
} from "./schedule.ts";

/** OWNER/REPO#N, as the routes accept it. */
const ISSUE_REF_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+#[1-9][0-9]{0,8}$/;

export interface Attempt {
  at: string;
  outcome: RunOutcome;
  /** For "review": a PR, or done without one. Older attempts don't have it. */
  result?: RunResult;
  workbench: string;
  /** Saved by older versions. */
  estimate?: number;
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

/** One issue outside any plan, run in a headless workbench the user picked. */
export interface StoredSingle {
  id: string;
  created: string;
  /** The issue's node ID, and where it is. */
  issue: { id: string; repo: string; number: number };
  /** Its workbench. Unlike a plan's, it isn't linked: plans and other issues can use it too. */
  workbench: string;
  priority: Priority;
  scheduler: "running" | "paused";
  note?: string;
  /** Only this issue's record, so plans and standalone issues share the code that runs them. */
  records: Record<IssueRef, StoredRecord>;
}

/** A plan or a standalone issue. */
export type Queue = StoredPlan | StoredSingle;
export const isSingle = (q: Queue): q is StoredSingle => q.id.startsWith("si-");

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
    /** A refinement: the ref of the issue made or edited. */
    ref?: string;
  }>;
  planId?: string;
  rules: string[];
  credentials: string[];
  workbenchMade?: boolean;
  workbenchLinked?: boolean;
}

/** What a refinement run was started on, so a proposal's edits can be checked against it. */
export interface RefineTarget {
  ref: string;
  /** The plan or standalone queue the issues are in. */
  plan: string;
  /** The approved text of each issue the run was shown, with the hash of that version. */
  base: Record<string, { title: string; body: string; blockedBy: string[]; hash: string }>;
}

interface Saved {
  version: 1;
  /** Refinement runs by run ID. */
  targets?: Record<string, RefineTarget>;
  /** Accepted, rejected and half-accepted plan proposals, by proposal ID. */
  proposals?: Record<string, AcceptState>;
  quota: QuotaSettings;
  plans: StoredPlan[];
  standalone?: StoredSingle[];
  /** Saved by older versions, for estimates. Never read. */
  history?: unknown[];
  /** Attempts from removed plans, so their issues aren't run again unasked. */
  past?: Record<IssueRef, Attempt>;
  /** Automatic merges by issue (lower case). Kept when a plan is removed. */
  merged?: Record<string, MergeDone>;
  /**
   * PRs merged for an issue whose run has more to do (another PR, or one that
   * is not merged yet). The issue is done, and in `merged`, with the last one.
   */
  mergedPrs?: Record<string, MergeDone[]>;
  /**
   * Issues finished by a run that said DONE and named no PR left to merge, by
   * issue (lower case). Kept apart from `merged`: no PR or commit belongs to them.
   */
  finished?: Record<string, RunDone>;
}

export interface RunDone { at: string; attempt: string; runId: string }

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
  /** Every PR the run's last PR line named, the first one included. */
  prs?: string[];
}

export interface StartInput {
  /** The queue: a plan or a standalone issue. */
  plan: string;
  workbench: string;
  repo: string;
  number: number;
  content: Content;
  startedBy: "user" | "scheduler";
}

/** What the scheduler needs from the rest of the control plane. */
export interface PlanDeps {
  userLogin: string;
  github: Pick<PlanGitHub, "readPlan" | "readIssue">;
  runs(workbench: string): RunInfo[];
  /** The workbench exists, is started, and has no run in progress. */
  available(workbench: string): Promise<boolean>;
  start(input: StartInput): Promise<{ id: string }>;
  reading(): Reading | undefined;
  /** Gets a new reading; uses a little quota. */
  checkUsage(): Promise<void>;
  audit(action: string, target: string, detail?: string, actor?: string): void;
  now(): number;
  /** Jobs' runs count toward the limit, and a waiting job goes first. */
  jobs?: { running(): number; waiting(): boolean };
}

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
const RESULT: Partial<Record<RunInfo["status"], RunResult>> = { "pr-opened": "pr", done: "done" };

export class Plans {
  private path: string;
  private deps: PlanDeps;
  private saved: Saved;
  private cache = new Map<string, { data?: PlanData; at: number; error?: string }>();
  private singleCache = new Map<string, { issue?: PlanIssueData; at: number; error?: string }>();
  /** Attempts this process is starting right now: "queue ref". */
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
      : { version: 1, quota: structuredClone(DEFAULT_QUOTA), plans: [] };
  }

  /** Change the saved state. Nothing changes in memory unless it is on disk. */
  private update<T>(f: (s: Saved) => T): T {
    const next = structuredClone(this.saved);
    delete next.history;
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

  private updateQueue<T>(id: string, f: (q: Queue, s: Saved) => T): T {
    return this.update((s) => f(need(findQueue(s, id), "no such plan or standalone issue"), s));
  }

  list(): readonly StoredPlan[] { return this.saved.plans; }
  get(id: string): StoredPlan { return need(this.saved.plans.find((p) => p.id === id), "no such plan"); }
  singles(): readonly StoredSingle[] { return this.saved.standalone ?? []; }
  single(id: string): StoredSingle { return need(this.singles().find((x) => x.id === id), "no such standalone issue"); }
  /** Plans first, then standalone issues: the order ties are broken in. */
  queues(): readonly Queue[] { return [...this.saved.plans, ...this.singles()]; }
  queue(id: string): Queue { return need(findQueue(this.saved, id), "no such plan or standalone issue"); }
  quota(): QuotaSettings { return this.saved.quota; }
  proposalState(id: string): AcceptState | undefined { return this.saved.proposals?.[id]; }
  target(run: string): RefineTarget | undefined { return this.saved.targets?.[run]; }
  saveTarget(run: string, t: RefineTarget): void {
    this.update((s) => { s.targets = { ...s.targets, [run]: structuredClone(t) }; });
  }
  saveProposalState(id: string, state: AcceptState): void {
    this.update((s) => { s.proposals = { ...s.proposals, [id]: structuredClone(state) }; });
  }

  /** The last data read from GitHub, with the error if reading it again failed. */
  cached(id: string): { data?: PlanData; at: number; error?: string } | undefined { return this.cache.get(id); }
  cachedSingle(id: string): { issue?: PlanIssueData; at: number; error?: string } | undefined { return this.singleCache.get(id); }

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

  async readSingle(id: string): Promise<PlanIssueData> {
    const q = this.single(id);
    const old = this.singleCache.get(id);
    try {
      const issue = await this.deps.github.readIssue(q.issue.id, q.priority);
      this.singleCache.set(id, { issue, at: this.deps.now() });
      return issue;
    } catch (e) {
      this.singleCache.set(id, { issue: old?.issue, at: this.deps.now(), error: (e as Error).message });
      throw e;
    }
  }

  /** A queue's issues, read now. A plan whose parent issue is closed runs nothing. */
  async readQueue(id: string): Promise<{ open: boolean; issues: PlanIssueData[] }> {
    if (isSingle(this.queue(id))) return { open: true, issues: [await this.readSingle(id)] };
    const data = await this.read(id);
    return { open: data.parent.open, issues: data.issues };
  }

  /** The last read, or undefined if there is none or reading again failed. */
  private fresh(q: Queue): { open: boolean; issues: PlanIssueData[] } | undefined {
    if (isSingle(q)) {
      const c = this.singleCache.get(q.id);
      return c?.issue && !c.error ? { open: true, issues: [c.issue] } : undefined;
    }
    const c = this.cache.get(q.id);
    return c?.data && !c.error ? { open: c.data.parent.open, issues: c.data.issues } : undefined;
  }

  private lastRead(q: Queue): number | undefined {
    return (isSingle(q) ? this.singleCache.get(q.id) : this.cache.get(q.id))?.at;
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

  /**
   * A standalone issue, queued at once. Without `content` it waits for the
   * user's approval. Its last attempt comes along, so it isn't run again unasked.
   */
  addSingle(input: Pick<StoredSingle, "issue" | "workbench" | "priority">, content?: Content): StoredSingle {
    const ref = `${input.issue.repo}#${input.issue.number}`;
    if (!ISSUE_REF_RE.test(ref)) throw new CommandError("no such issue", 404);
    const where = this.queueOf(input.issue.repo, input.issue.number);
    if (where) throw new CommandError(`${ref} is already ${isSingle(where) ? "a standalone issue" : "in a plan"}`, 409);
    return this.update((s) => {
      const attempt = lastAttempt(s, ref);
      const single: StoredSingle = {
        ...structuredClone(input), id: `si-${randomBytes(4).toString("hex")}`, created: this.iso(), scheduler: "running",
        records: { [ref]: {
          ...(attempt ? { attempt: structuredClone(attempt) } : {}),
          ...(content ? { approved: { content: structuredClone(content), at: this.iso() } } : {}),
        } },
      };
      s.standalone = [...(s.standalone ?? []), single];
      return single;
    });
  }

  /** Take an issue out of the standalone queue. GitHub isn't changed, and its last attempt is kept. */
  removeSingle(id: string): void {
    this.sync();
    const q = this.single(id);
    this.checkIdleQueue(q);
    this.update((s) => {
      keepAttempts(s, q);
      s.standalone = (s.standalone ?? []).filter((x) => x.id !== id);
    });
    this.singleCache.delete(id);
  }

  setPriority(id: string, priority: Priority): void {
    this.update((s) => { need((s.standalone ?? []).find((x) => x.id === id), "no such standalone issue").priority = priority; });
  }

  /** An issue or workbench in two plans could be run twice. Standalone issues may share a plan's workbench. */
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

  /** The workbench is gone: its standalone issues can't run until they get another. */
  workbenchGone(name: string): void {
    const hit = this.singles().filter((q) => q.workbench === name && q.scheduler === "running");
    if (!hit.length) return;
    this.update((s) => {
      for (const q of s.standalone ?? []) {
        if (q.workbench !== name || q.scheduler !== "running") continue;
        q.scheduler = "paused";
        q.note = `Paused: ${name} no longer exists.`;
      }
    });
  }

  /** The queue an issue is in, from the last reads or else from past approvals. */
  queueOf(repo: string, number: number): Queue | undefined {
    const ref = `${repo}#${number}`.toLowerCase();
    const single = this.singles().find((q) => `${q.issue.repo}#${q.issue.number}`.toLowerCase() === ref);
    if (single) return single;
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
    this.updateQueue(id, (q, s) => {
      // An issue that comes from another queue brings its last attempt along.
      const attempt = q.records[ref]?.attempt ?? lastAttempt(s, ref);
      // The pinned commit stays too: otherwise approving again would accept
      // whatever has been pushed since the run.
      const merge = q.records[ref]?.merge;
      q.records[ref] = { ...(attempt ? { attempt: structuredClone(attempt) } : {}), ...(merge ? { merge } : {}), approved: { content: structuredClone(content), at: this.iso() } };
    });
  }

  setSetup(id: string, setup: WorkbenchSpec): void {
    this.updatePlan(id, (p) => { p.setup = structuredClone(setup); });
  }

  private checkIdleQueue(q: Queue, ref?: IssueRef): void {
    for (const [r, x] of Object.entries(q.records)) {
      if (ref !== undefined && r !== ref) continue;
      if (this.starting.has(`${q.id} ${r}`) || ["starting", "running", "blocked"].includes(x.attempt?.outcome ?? "")) {
        throw new CommandError(ref ? "its run hasn't ended; finish or stop it first" : "one of its runs hasn't ended; finish or stop it first", 409);
      }
      // Forgetting it now could lose the record of the merge.
      if (x.merge?.merging) throw new CommandError("its pull request is being merged; try again in a minute", 409);
    }
  }

  /** Refused while any of the queue's runs is starting, going or waiting for the user. */
  checkIdle(id: string): void {
    this.sync();
    this.checkIdleQueue(this.queue(id));
  }

  /** Refused while the issue's run is starting, going or waiting for the user. */
  checkNotRunning(id: string, ref: IssueRef): void {
    this.sync();
    this.checkIdleQueue(this.queue(id), ref);
  }

  /**
   * Forget an issue's approval in this plan. Its last attempt is kept, so it
   * isn't run again by itself if it's added to a queue later.
   */
  forget(id: string, ref: IssueRef): void {
    this.sync();
    const q = this.get(id);
    this.checkIdleQueue(q, ref);
    const r = q.records[ref];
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
      keepAttempts(s, plan);
      s.plans = s.plans.filter((p) => p.id !== id);
    });
    this.cache.delete(id);
  }

  setScheduler(id: string, scheduler: "running" | "paused"): void {
    const q = this.queue(id);
    if (scheduler === "running" && !q.workbench) throw new CommandError("link a headless workbench first");
    this.updateQueue(id, (x) => { x.scheduler = scheduler; delete x.note; });
  }

  setQuota(q: QuotaSettings): void {
    for (const w of WINDOWS) {
      if (!(q.reservePct[w] >= 0 && q.reservePct[w] <= 100)) throw new CommandError("a reserve is 0 to 100%");
    }
    if (!Number.isInteger(q.maxRuns) || q.maxRuns < 1 || q.maxRuns > MAX_RUNS_LIMIT) {
      throw new CommandError(`runs at once must be 1 to ${MAX_RUNS_LIMIT}`);
    }
    this.update((s) => { s.quota = { reservePct: { ...q.reservePct }, maxRuns: q.maxRuns }; });
    this.nextCheck = 0;
  }

  /**
   * Approve the version with this hash. It is read again first, so an edit made
   * after the page was loaded is never approved unseen.
   */
  async approve(id: string, ref: IssueRef, hash: string): Promise<void> {
    const issue = need((await this.readQueue(id)).issues.find((i) => i.ref === ref), `${ref} isn't in this queue`);
    if (!issue.complete) throw new CommandError("GitHub returned only part of this issue, so it can't be approved", 409);
    const content = contentOf(issue);
    if (contentHash(content) !== hash) throw new CommandError("the issue has changed since you opened it; look at it again", 409);
    this.saveApproved(id, ref, content);
  }

  /**
   * Run an issue now. This is also the only way to run it again. Usage, the
   * number of runs, dependencies and later edits don't stop it, but it still
   * runs the approved version.
   */
  async runNow(id: string, ref: IssueRef): Promise<{ id: string }> {
    const q = this.queue(id);
    if (!q.workbench) throw new CommandError("link a headless workbench first");
    if (!q.records[ref]?.approved) throw new CommandError("approve the issue first");
    this.sync();
    if (this.starting.has(`${id} ${ref}`)) throw new CommandError("it is being started", 409);
    const issue = need((await this.readQueue(id)).issues.find((i) => i.ref === ref), `${ref} isn't in this queue`);
    if (issue.closed) throw new CommandError("the issue is closed", 409);
    const active = this.queue(id).records[ref]?.attempt?.outcome;
    if (active === "blocked") throw new CommandError("its run is waiting for you: answer it, or stop it first", 409);
    if (active === "starting" || active === "running") throw new CommandError("it is already running", 409);
    if (!(await this.deps.available(q.workbench))) throw new CommandError(`${q.workbench} is stopped or busy`, 409);
    return this.startRun(id, ref, "user");
  }

  // --- automatic merging (see merger.ts) ----------------------------------------------

  /** Whether a job may start now: below the limit, and usage allows it. */
  async canStartJob(): Promise<{ ok: boolean; why?: string }> {
    if (this.atCapacity()) return { ok: false, why: `${this.inProgress()} of ${this.saved.quota.maxRuns} runs are going` };
    return this.checkQuota();
  }

  /** The merge bot's record of the issue this PR finished, with its approved text. */
  mergeRecord(repo: string, pr: number): { ref: string; title?: string; body?: string } | undefined {
    const inRepo = (r: string) => r.slice(0, r.lastIndexOf("#")).toLowerCase() === repo.toLowerCase();
    const hit = this.mergedEntries().find(([r, m]) => inRepo(r) && m.pr === pr);
    if (!hit) return undefined;
    const [ref] = hit;
    for (const q of this.queues()) {
      for (const [r, rec] of Object.entries(q.records)) {
        if (r.toLowerCase() === ref && rec.approved) return { ref: r, title: rec.approved.content.title, body: rec.approved.content.body };
      }
    }
    return { ref };
  }

  /** Every merged PR, with the issue it belongs to: finished ones and those still waiting for the others. */
  private mergedEntries(): [string, MergeDone][] {
    return [...Object.entries(this.saved.merged ?? {}), ...Object.entries(this.saved.mergedPrs ?? {}).flatMap(([r, l]) => l.map((m): [string, MergeDone] => [r, m]))];
  }

  /** Numbers of the PRs already merged for this issue's current attempt. */
  mergedFor(ref: IssueRef, attempt: string): number[] {
    return this.mergedEntries().filter(([r, m]) => r === ref.toLowerCase() && m.attempt === attempt).map(([, m]) => m.pr);
  }

  /** The issue is done: all its run's PRs are merged, or its run said DONE with none left. */
  isMerged(ref: IssueRef): boolean {
    const key = ref.toLowerCase();
    return Object.hasOwn(this.saved.merged ?? {}, key) || Object.hasOwn(this.saved.finished ?? {}, key);
  }

  /** As many runs as allowed are starting or going: nothing new may start or resume. */
  atCapacity(): boolean { return this.inProgress() >= this.saved.quota.maxRuns; }

  runOf(a: Attempt): RunInfo | undefined {
    return a.runId ? this.deps.runs(a.workbench).find((r) => r.id === a.runId) : undefined;
  }

  /** This PR is another issue's. One PR can only finish one issue. */
  prTaken(repo: string, pr: number, ref: IssueRef): boolean {
    const inRepo = (r: string) => r.slice(0, r.lastIndexOf("#")).toLowerCase() === repo.toLowerCase();
    return this.mergedEntries().some(([r, m]) => inRepo(r) && m.pr === pr && r !== ref.toLowerCase())
      || this.queues().some((p) => Object.entries(p.records).some(([r, x]) =>
        r.toLowerCase() !== ref.toLowerCase() && inRepo(r) && x.merge?.pr === pr));
  }

  /** Refused if the attempt isn't the current one any more. */
  setMerge(id: string, ref: IssueRef, attempt: string, patch: Partial<MergeState>): MergeState {
    return this.updateQueue(id, (p) => {
      const r = p.records[ref];
      if (r?.attempt?.at !== attempt) throw new CommandError("the issue has been run again", 409);
      // Every save clears an old retry time, unless it sets a new one.
      const { retryAt: _, ...old } = r.merge?.attempt === attempt ? r.merge : { attempt };
      r.merge = { ...old, ...patch, attempt };
      return structuredClone(r.merge);
    });
  }

  /**
   * `last`: no PR of the run is left, so the issue is done. Otherwise the
   * merge is only noted: the issue isn't done while its run has more to do.
   */
  recordMerged(id: string, ref: IssueRef, attempt: string, done: Pick<MergeDone, "pr" | "head" | "commit">, last = true): void {
    this.updateQueue(id, (p, s) => {
      const r = p.records[ref];
      if (r?.attempt?.at !== attempt) throw new CommandError("the issue has been run again", 409);
      const key = ref.toLowerCase();
      const entry = { at: this.iso(), attempt, ...done };
      if (last) {
        s.merged = { ...s.merged, [key]: entry };
        if (s.mergedPrs) delete s.mergedPrs[key];
      } else {
        s.mergedPrs = { ...s.mergedPrs, [key]: [...(s.mergedPrs?.[key] ?? []).filter((m) => m.pr !== done.pr), entry] };
      }
      delete r.merge;
    });
  }

  /** Its run said DONE and has no PR left to merge: the issue is done. */
  recordFinished(id: string, ref: IssueRef, attempt: string, runId: string): void {
    this.updateQueue(id, (p, s) => {
      const r = p.records[ref];
      if (r?.attempt?.at !== attempt) throw new CommandError("the issue has been run again", 409);
      const key = ref.toLowerCase();
      s.finished = { ...s.finished, [key]: { at: this.iso(), attempt, runId } };
      if (s.mergedPrs) delete s.mergedPrs[key];
      delete r.merge;
    });
  }

  // --- the scheduler -----------------------------------------------------------------

  /** A run of ours is starting or going in this workbench. */
  private workbenchBusy(workbench: string): boolean {
    for (const key of this.starting) {
      const [id] = key.split(" ");
      if (findQueue(this.saved, id!)?.workbench === workbench) return true;
    }
    return this.queues().some((q) => Object.values(q.records).some((r) =>
      r.attempt?.workbench === workbench && (r.attempt.outcome === "starting" || r.attempt.outcome === "running")));
  }

  /** Runs starting or going, in every queue. Runs waiting for the user don't count. */
  inProgress(): number {
    const keys = new Set(this.starting);
    for (const q of this.queues()) {
      for (const [ref, r] of Object.entries(q.records)) {
        if (r.attempt?.outcome === "starting" || r.attempt?.outcome === "running") keys.add(`${q.id} ${ref}`);
      }
    }
    return keys.size + (this.deps.jobs?.running() ?? 0);
  }

  /** Bring attempts up to date with wb's run records. */
  sync(): void {
    const now = this.deps.now();
    for (const q of this.queues()) {
      for (const [ref, { attempt }] of Object.entries(q.records)) {
        if (!attempt || this.starting.has(`${q.id} ${ref}`)) continue;
        const run = this.findRun(q.id, ref, attempt);
        if (!run) {
          // The server stopped while starting it, and no run appeared.
          const old = now - Date.parse(attempt.at) > START_TIMEOUT_MS;
          if (old && attempt.outcome === "starting") {
            this.finish(q.id, ref, { outcome: "failed", error: "starting it was interrupted" });
          } else if (old && (attempt.outcome === "running" || attempt.outcome === "blocked")) {
            // Its workbench was destroyed. Otherwise it would block the queue.
            this.finish(q.id, ref, { outcome: "failed", error: "its run record is gone" });
          }
          continue;
        }
        const outcome = OUTCOME[run.status] ?? "failed";
        const result = RESULT[run.status];
        const ended = outcome === "review" || outcome === "failed";
        // A PR sent back for changes resumes the run, so ended ones can change too.
        if (outcome !== attempt.outcome || run.id !== attempt.runId || result !== attempt.result || (ended && run.outputTokens !== attempt.actual)) {
          // While it is resumed, the last total stays, so it isn't counted twice.
          this.finish(q.id, ref, { outcome, result, runId: run.id, ...(ended ? { actual: run.outputTokens } : {}) });
        }
      }
    }
  }

  private findRun(queue: string, ref: IssueRef, a: Attempt): RunInfo | undefined {
    const runs = this.deps.runs(a.workbench);
    if (a.runId) return runs.find((r) => r.id === a.runId);
    return runs.filter((r) => r.plan === queue && `${r.repo}#${r.issue}`.toLowerCase() === ref.toLowerCase()
      && Date.parse(r.started) >= Date.parse(a.at) - SKEW_MS)
      .sort((x, y) => x.started.localeCompare(y.started))[0];
  }

  private finish(id: string, ref: IssueRef, patch: Partial<Attempt>): void {
    this.updateQueue(id, (q) => {
      const a = q.records[ref]!.attempt!;
      Object.assign(a, patch);
      if (a.result === undefined) delete a.result;
    });
  }

  private async startRun(id: string, ref: IssueRef, startedBy: "user" | "scheduler"): Promise<{ id: string }> {
    // Refs are checked where they arrive, and here too: records are plain objects.
    if (!ISSUE_REF_RE.test(ref)) throw new CommandError("no such issue", 404);
    const key = `${id} ${ref}`;
    // Checked again here, with no waiting before the attempt is saved.
    if (this.starting.has(key)) throw new CommandError("it is being started", 409);
    const q = this.queue(id);
    // Checked with no waiting before the attempt is saved: one run per workbench,
    // even when the scheduler and "Run now" start at the same moment.
    if (this.workbenchBusy(q.workbench)) throw new CommandError(`${q.workbench} is busy with another run`, 409);
    const approved = need(q.records[ref]?.approved, "approve the issue first").content;
    const content: Content = { title: approved.title, body: approved.body, blockedBy: [...approved.blockedBy] };
    const at = ref.lastIndexOf("#");
    this.starting.add(key);
    try {
      // Saved first: after a crash, a run that may have started isn't repeated.
      this.updateQueue(id, (p, s) => {
        const r = Object.hasOwn(p.records, ref) ? p.records[ref] : undefined;
        if (!r) throw new CommandError("approve the issue first");
        r.attempt = { at: this.iso(), outcome: "starting", workbench: p.workbench, startedBy, content: contentHash(content) };
        // Run again by the user: it isn't done until its new PR is merged.
        delete r.merge;
        if (s.merged && Object.hasOwn(s.merged, ref.toLowerCase())) delete s.merged[ref.toLowerCase()];
        if (s.mergedPrs && Object.hasOwn(s.mergedPrs, ref.toLowerCase())) delete s.mergedPrs[ref.toLowerCase()];
        if (s.finished && Object.hasOwn(s.finished, ref.toLowerCase())) delete s.finished[ref.toLowerCase()];
      });
      try {
        const run = await this.deps.start({
          plan: id, workbench: q.workbench, repo: ref.slice(0, at), number: Number(ref.slice(at + 1)), content, startedBy,
        });
        this.finish(id, ref, { outcome: "running", runId: run.id });
        return run;
      } catch (e) {
        // It may still have started (for example, if wb timed out).
        const found = this.findRun(id, ref, this.queue(id).records[ref]!.attempt!);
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

  private async toQueue(q: Queue, data: { open: boolean; issues: PlanIssueData[] } | undefined): Promise<PlanQueue> {
    const on = q.scheduler === "running" && !!q.workbench && !!data?.open;
    // Busy by the records too, not only by its containers: a run's container
    // can be gone a few seconds before its result is saved, and startRun would
    // then refuse the next issue and pause the plan.
    const free = on && !this.workbenchBusy(q.workbench) && await this.deps.available(q.workbench);
    return { id: q.id, running: on, available: free, issues: data?.issues ?? [], records: q.records };
  }

  /** One round of scheduling. Starts at most one run, and only below the limit. */
  async schedule(): Promise<void> {
    this.sync();
    this.holding = undefined;
    // Paused ones too: the UI shows them, and they are prepared while paused.
    for (const q of this.queues()) {
      const at = this.lastRead(q);
      if (at === undefined || this.deps.now() - at >= READ_GAP_MS) await this.readQueue(q.id).catch(() => undefined);
    }
    const on = this.queues().filter((q) => q.scheduler === "running");
    const queues = await Promise.all(on.map((q) => this.toQueue(q, this.fresh(q)))); // never schedule from old data
    const merged = (r: IssueRef) => this.isMerged(r);
    const next = pickNext(queues, this.deps.userLogin, merged);
    if (!next) return;
    const { ref } = next.issue;
    if (this.deps.jobs?.waiting()) {
      this.holding = `${ref}: a release review goes first.`;
      return;
    }
    if (this.atCapacity()) {
      this.holding = `${ref}: ${this.inProgress()} of ${this.saved.quota.maxRuns} runs are going. It starts when one ends.`;
      return;
    }

    // Usage first: it can take a while, and the issue is checked after it.
    const quota = await this.checkQuota();
    if (!quota.ok) {
      this.holding = `${ref}: ${quota.why}`;
      return;
    }

    // Anything can have changed since the last read: look at it again.
    const fresh = await this.readQueue(next.plan);
    const q = this.queue(next.plan);
    const queue = await this.toQueue(q, fresh);
    const issue = fresh.issues.find((i) => i.ref === ref);
    if (!issue || !queue.running || !queue.available || this.atCapacity()
      || statusOf(issue, q.records[ref], this.deps.userLogin, merged).state !== "ready") return; // picked again next round
    const again = quotaCheck(this.deps.reading(), this.saved.quota, this.deps.now());
    if (!again.ok) {
      this.holding = `${ref}: ${again.why}`;
      return;
    }
    try {
      const run = await this.startRun(q.id, ref, "scheduler");
      this.deps.audit("started run", `${q.workbench} · ${ref}`, `approved version, run ${run.id}`, "scheduler");
    } catch (e) {
      // Pause, or the same problem would fail every issue in the queue.
      this.updateQueue(q.id, (p) => {
        p.scheduler = "paused";
        p.note = `Paused: ${ref} couldn't be started (${(e as Error).message.slice(0, 200)}).`;
      });
      this.deps.audit(isSingle(q) ? "paused standalone issue" : "paused plan", this.name(q.id), this.queue(q.id).note, "scheduler");
    }
  }

  /** Check usage, getting a new reading if it's needed and not too soon. */
  private async checkQuota(): Promise<{ ok: boolean; why?: string }> {
    const check = () => quotaCheck(this.deps.reading(), this.saved.quota, this.deps.now());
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
    const q = findQueue(this.saved, id);
    if (q && isSingle(q)) return this.singleCache.get(id)?.issue?.title ?? `${q.issue.repo}#${q.issue.number}`;
    return this.cache.get(id)?.data?.parent.title ?? id;
  }

  private iso(): string { return new Date(this.deps.now()).toISOString(); }
}

function findQueue(s: Saved, id: string): Queue | undefined {
  return id.startsWith("si-") ? s.standalone?.find((q) => q.id === id) : s.plans.find((p) => p.id === id);
}

/** Keep a leaving queue's attempts, so its issues aren't run again unasked. */
function keepAttempts(s: Saved, q: Queue): void {
  for (const [ref, r] of Object.entries(q.records)) {
    const old = s.past?.[ref];
    if (r.attempt && !(old && old.at > r.attempt.at)) s.past = { ...s.past, [ref]: structuredClone(r.attempt) };
  }
}

/** The newest attempt at an issue in any queue, including removed ones. */
function lastAttempt(s: Saved, ref: IssueRef): Attempt | undefined {
  const is = (r: string) => r.toLowerCase() === ref.toLowerCase();
  const all = [...[...s.plans, ...(s.standalone ?? [])].flatMap((p) => Object.entries(p.records).filter(([r]) => is(r)).map(([, r]) => r.attempt)),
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
  const records = (q: { id?: string; records?: unknown }) => !q.id || typeof q.records !== "object" || q.records === null;
  if (s?.version !== 1 || !Array.isArray(s.plans) || !s.quota
    || s.plans.some((p) => records(p) || !p.parent?.id)
    || (s.standalone !== undefined && (!Array.isArray(s.standalone) || s.standalone.some((q) => records(q) || !q.issue?.id || !q.id.startsWith("si-"))))
    || (s.past !== undefined && (typeof s.past !== "object" || s.past === null))
    || (s.merged !== undefined && (typeof s.merged !== "object" || s.merged === null))
    || (s.mergedPrs !== undefined && (typeof s.mergedPrs !== "object" || s.mergedPrs === null))
    || (s.finished !== undefined && (typeof s.finished !== "object" || s.finished === null))
    || (s.proposals !== undefined && (typeof s.proposals !== "object" || s.proposals === null))) {
    throw new Error("plans.json can't be read. Fix or restore it: starting without it could run issues again.");
  }
  return { ...s, quota: normalQuota(s.quota) };
}
