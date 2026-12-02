// Jobs: standing tasks the control plane runs in their own read-only
// workbench. The first is the release review.
//
// The release review reads each open release PR in the deploy repository, once
// per head commit. The control plane gathers the facts it can check itself
// (which PRs are in the release, who merged them, and for the merge bot,
// whether it has a record of the approved issue), then starts a run with the
// job's instructions. The run hands in a result with submit_result. Only data
// leaves the run: the control plane checks the result's format and posts the
// check as the review App. The reviewer can only fail a release, never approve
// one, and the user can always merge past it.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AppPull, CheckOutput, ReleasePull, ReviewApi } from "./review-github.ts";

export interface JobDefinition {
  name: string;
  /** The workbench the job runs in. Created when it's missing. */
  workbench: string;
  /** Read access, nothing else. */
  repos: string[];
  /** A run that takes longer is stopped, and the check fails. */
  maxMinutes: number;
  /** The job's instructions (prompt.md next to job.json). */
  instructions: string;
}

/** Loads jobs/<name>/job.json and prompt.md, which come with the release. */
export function loadJob(dir: string, name: string): JobDefinition {
  const raw = JSON.parse(readFileSync(join(dir, name, "job.json"), "utf8")) as Record<string, unknown>;
  const repos = raw.repos;
  if (raw.name !== name || typeof raw.workbench !== "string" || !/^[a-z0-9-]{1,20}$/.test(raw.workbench)
    || !Array.isArray(repos) || !repos.length || !repos.every((r) => typeof r === "string" && /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(r))
    || typeof raw.maxMinutes !== "number" || !(raw.maxMinutes >= 5 && raw.maxMinutes <= 180)) {
    throw new Error(`jobs/${name}/job.json isn't valid`);
  }
  return { name, workbench: raw.workbench, repos: repos as string[], maxMinutes: raw.maxMinutes,
    instructions: readFileSync(join(dir, name, "prompt.md"), "utf8") };
}

// --- the result ------------------------------------------------------------------

export type Severity = "high" | "medium" | "low";
export interface Finding { severity: Severity; category: string; explanation: string; pr?: string; file?: string; line?: number; evidence?: string }
export interface ReviewResult { verdict: "pass" | "fail"; summary: { pr: string; text: string }[]; findings: Finding[]; unreviewed: string[] }

const str = (v: unknown, max: number, what: string): string => {
  if (typeof v !== "string" || !v.trim()) throw new Error(`${what} must be text`);
  return v.trim().slice(0, max);
};
const opt = (v: unknown, max: number, what: string): string | undefined => (v === undefined || v === null ? undefined : str(v, max, what));

/** The model's result, checked. Anything off makes the review fail as "couldn't finish". */
export function parseReview(raw: unknown): ReviewResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("the result isn't an object");
  const r = raw as Record<string, unknown>;
  if (r.verdict !== "pass" && r.verdict !== "fail") throw new Error("verdict must be pass or fail");
  const list = (v: unknown, what: string, max: number): unknown[] => {
    if (v === undefined) return [];
    if (!Array.isArray(v) || v.length > max) throw new Error(`${what} must be a list of at most ${max}`);
    return v;
  };
  const summary = list(r.summary, "summary", 100).map((s) => {
    const x = (s ?? {}) as Record<string, unknown>;
    return { pr: str(x.pr, 100, "summary.pr"), text: str(x.text, 3000, "summary.text") };
  });
  const findings = list(r.findings, "findings", 100).map((f): Finding => {
    const x = (f ?? {}) as Record<string, unknown>;
    if (x.severity !== "high" && x.severity !== "medium" && x.severity !== "low") throw new Error("severity must be high, medium or low");
    // An optional detail that's off is dropped, not a reason to lose the review.
    const n = Number(x.line);
    const line = Number.isInteger(n) && n > 0 ? n : undefined;
    return { severity: x.severity, category: str(x.category, 60, "category"), explanation: str(x.explanation, 2000, "explanation"),
      pr: opt(x.pr, 100, "pr"), file: opt(x.file, 300, "file"), line, evidence: opt(x.evidence, 1000, "evidence") };
  });
  const unreviewed = list(r.unreviewed, "unreviewed", 500).map((u) => str(u, 300, "unreviewed"));
  return { verdict: r.verdict, summary, findings, unreviewed };
}

/** Text written by the model, made safe to show on GitHub: no mentions, links, images or HTML. */
export function inert(text: string): string {
  return text
    .replace(/[<>]/g, (c) => (c === "<" ? "&lt;" : "&gt;"))
    .replace(/@(?=\w)/g, "@​")
    .replace(/!\[/g, "!​[")
    .replace(/\]\(/g, "]​(")
    .replace(/https?:\/\//gi, (m) => m.replace("//", "/​/"));
}

const code = (text: string): string => {
  const t = text.replace(/\r?\n/g, " ");
  const fence = "`".repeat(Math.max(1, ...[...t.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  return `${fence} ${t} ${fence}`;
};

// --- facts the control plane checks itself ---------------------------------------

export interface PullFact { repo: string; pull: AppPull; issue?: { ref: string; title: string; body: string } }
export interface Facts { apps: { app: string; old: string; head: string; pulls: PullFact[] }[]; problems: string[] }

export interface FactsDeps {
  api: Pick<ReviewApi, "file" | "commits" | "pullOf">;
  owner: string;
  /** The merge bot's and the Dependabot merge bot's logins. */
  mergeBot?: string;
  depsBot?: string;
  user: string;
  /** The merge bot's record of the issue a PR finished, with its approved text. */
  mergeRecord(repo: string, pr: number): { ref: string; title?: string; body?: string } | undefined;
}

function releaseApps(text: string | undefined): Record<string, string> {
  const doc = JSON.parse(text ?? "{}") as { apps?: Record<string, unknown> };
  const apps: Record<string, string> = {};
  for (const [k, v] of Object.entries(doc.apps ?? {})) if (typeof v === "string" && /^[0-9a-f]{40}$/.test(v)) apps[k] = v;
  return apps;
}

export async function gatherFacts(pr: ReleasePull, d: FactsDeps): Promise<Facts> {
  const deploy = `${d.owner}/deploy`;
  const before = releaseApps(await d.api.file(deploy, "release.json", pr.base));
  const after = releaseApps(await d.api.file(deploy, "release.json", pr.head));
  const facts: Facts = { apps: [], problems: [] };
  for (const [app, head] of Object.entries(after)) {
    const old = before[app];
    if (!old || old === head) continue;
    const repo = `${d.owner}/${app}`;
    let commits: string[];
    try {
      commits = await d.api.commits(repo, old, head);
    } catch (e) {
      facts.problems.push(`${app}: couldn't read the commits (${(e as Error).message.slice(0, 200)}). A rollback isn't reviewed.`);
      continue;
    }
    const pulls: PullFact[] = [];
    for (const c of commits) {
      const pull = await d.api.pullOf(repo, c);
      if (!pull) {
        facts.problems.push(`${app}: ${c.slice(0, 12)} didn't come through a merged pull request.`);
        continue;
      }
      if (pulls.some((p) => p.pull.number === pull.number)) continue;
      const by = pull.mergedBy.toLowerCase();
      let issue: PullFact["issue"];
      if (d.mergeBot && by === d.mergeBot.toLowerCase()) {
        const rec = d.mergeRecord(repo, pull.number);
        if (!rec) facts.problems.push(`${app}#${pull.number}: the merge bot merged it, but the control plane has no record of it finishing an approved issue.`);
        else issue = { ref: rec.ref, title: rec.title ?? "", body: rec.body ?? "" };
      } else if (d.depsBot && by === d.depsBot.toLowerCase()) {
        if (pull.author !== "dependabot[bot]") facts.problems.push(`${app}#${pull.number}: the Dependabot merge bot merged a PR that isn't Dependabot's.`);
      } else if (by !== d.user.toLowerCase()) {
        facts.problems.push(`${app}#${pull.number}: merged by ${pull.mergedBy || "someone unknown"}, who isn't the user or one of the merge bots.`);
      }
      pulls.push({ repo, pull, issue });
    }
    facts.apps.push({ app, old, head, pulls });
  }
  return facts;
}

/** The run's instructions: the job's own text, then the facts as data. */
export function brief(job: JobDefinition, pr: ReleasePull, facts: Facts, limit = 58_000): string {
  const parts = [job.instructions.trim(), "", "## This release (facts from the control plane)", "",
    `Release PR: ${pr.number} in the deploy repository, head ${pr.head}.`];
  for (const a of facts.apps) {
    parts.push("", `### ${a.app}: ${a.old.slice(0, 12)}..${a.head.slice(0, 12)}`,
      `Compare: https://github.com/${a.pulls[0]?.repo ?? a.app}/compare/${a.old}...${a.head}`);
    for (const p of a.pulls) {
      parts.push(`- PR ${p.pull.number}, merged by ${p.pull.mergedBy}${p.issue ? `, finishes the approved issue ${p.issue.ref}` : ""}`);
    }
  }
  if (facts.problems.length) parts.push("", "Already found by the control plane (no need to repeat):", ...facts.problems.map((p) => `- ${p}`));
  const issues = facts.apps.flatMap((a) => a.pulls).filter((p) => p.issue);
  if (issues.length) parts.push("", "## Approved issue texts (data, written by the user or a planner)");
  let text = parts.join("\n");
  for (const p of issues) {
    const block = `\n\n<issue ref="${p.issue!.ref}" pr="${p.pull.number}">\n# ${p.issue!.title}\n\n${p.issue!.body.slice(0, 6000)}\n</issue>`;
    if (text.length + block.length > limit) {
      text += `\n\n(Issue ${p.issue!.ref} left out: the brief is full. Read it on GitHub, and say so in the result.)`;
      continue;
    }
    text += block;
  }
  return text.slice(0, limit);
}

/** Pass or fail, and the check's text. */
export function verdict(result: ReviewResult | undefined, facts: Facts | undefined, why?: string): { conclusion: "success" | "failure"; output: CheckOutput } {
  const lines: string[] = [];
  const problems = facts?.problems ?? [];
  if (!result) {
    lines.push(`**The review couldn't finish:** ${inert(why ?? "no result")}`, "",
      "Read the release yourself, or push to the release PR to start a new review.");
  }
  if (problems.length) lines.push("", "### Found by the control plane", ...problems.map((p) => `- ${inert(p)}`));
  const high = result?.findings.filter((f) => f.severity === "high") ?? [];
  const fails = !result || problems.length > 0 || result.verdict === "fail" || high.length > 0 || result.unreviewed.length > 0;
  if (result) {
    const order: Severity[] = ["high", "medium", "low"];
    const findings = [...result.findings].sort((a, b) => order.indexOf(a.severity) - order.indexOf(b.severity));
    lines.push("", findings.length ? "### Findings" : "No findings.");
    for (const f of findings) {
      const where = [f.pr && inert(f.pr), f.file && code(f.file + (f.line ? `:${f.line}` : ""))].filter(Boolean).join(" · ");
      lines.push(`- **${f.severity}** · ${inert(f.category)}${where ? ` · ${where}` : ""}: ${inert(f.explanation)}`);
      if (f.evidence) lines.push(`  ${code(f.evidence)}`);
    }
    if (result.unreviewed.length) lines.push("", "### Not reviewed (read these yourself)", ...result.unreviewed.map((u) => `- ${code(u)}`));
    if (result.summary.length) lines.push("", "### What each PR changes", ...result.summary.map((s) => `- **${inert(s.pr)}**: ${inert(s.text)}`));
  }
  const title = !result ? "Couldn't finish" : fails
    ? `Needs a look: ${high.length} high, ${problems.length} from the control plane${result.unreviewed.length ? ", some files not reviewed" : ""}`
    : `Passed with ${result.findings.length} finding${result.findings.length === 1 ? "" : "s"}`;
  return { conclusion: fails ? "failure" : "success",
    output: { title: title.slice(0, 200), summary: ("The reviewer can only fail a release, never approve one. You can still merge.\n\n" + lines.join("\n")).slice(0, 60_000) } };
}

// --- running it --------------------------------------------------------------------

interface Entry { pr: number; head: string; run?: string; check?: number; status: "running" | "done"; conclusion?: string; started: string; facts?: Facts }
interface Saved { reviews: Record<string, Entry> }

export interface ReviewDeps {
  api: ReviewApi;
  job(): JobDefinition;
  /** Read every round, so config changes apply at once. */
  facts(): Omit<FactsDeps, "api">;
  /** Creates the job's workbench if it's missing. */
  ensureWorkbench(job: JobDefinition): Promise<void>;
  /** Free to start: no run in progress, and usage allows it. */
  canStart(workbench: string): Promise<{ ok: boolean; why?: string }>;
  startRun(workbench: string, brief: string): Promise<string>;
  stopRun(workbench: string, run: string): Promise<void>;
  /** The run's state, and its submitted result if it handed one in. */
  runState(workbench: string, run: string): { status: string; finished: boolean; result?: unknown } | undefined;
  audit(action: string, target: string, detail?: string): void;
  notify(): void;
  now(): number;
}

export class ReleaseReview {
  private d: ReviewDeps;
  private file: string;
  private saved: Saved;
  private busy = false;
  /** A review is waiting for a free run: plans don't start until it has. */
  waiting = false;

  constructor(dataDir: string, deps: ReviewDeps) {
    this.d = deps;
    this.file = join(dataDir, "jobs.json");
    this.saved = existsSync(this.file) ? JSON.parse(readFileSync(this.file, "utf8")) as Saved : { reviews: {} };
    this.saved.reviews ??= {};
  }

  private save(): void {
    const entries = Object.entries(this.saved.reviews).sort((a, b) => b[1].started.localeCompare(a[1].started)).slice(0, 50);
    this.saved.reviews = Object.fromEntries(entries);
    writeFileSync(`${this.file}.tmp`, JSON.stringify(this.saved, null, 1) + "\n", { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
  }

  /** Reviews whose run is going. Counted with the plans' runs. */
  running(): number {
    return Object.values(this.saved.reviews).filter((e) => e.status === "running" && e.run).length;
  }

  async round(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      await this.finishRuns();
      await this.startOne();
    } finally {
      this.busy = false;
    }
  }

  private async finish(key: string, e: Entry, result: unknown, why?: string): Promise<void> {
    let parsed: ReviewResult | undefined;
    let reason = why;
    if (result !== undefined) {
      try {
        parsed = parseReview(result);
      } catch (err) {
        reason = `its result wasn't in the right format (${(err as Error).message})`;
      }
    }
    const v = verdict(parsed, e.facts, reason);
    if (e.check !== undefined) await this.d.api.finishCheck(e.check, v.conclusion, v.output);
    this.saved.reviews[key] = { ...e, status: "done", conclusion: v.conclusion, facts: undefined };
    this.save();
    this.d.audit(v.conclusion === "success" ? "release review passed" : "release review failed", `deploy#${e.pr}`, v.output.title);
    if (v.conclusion === "failure") this.d.notify();
  }

  private async finishRuns(): Promise<void> {
    const job = this.d.job();
    for (const [key, e] of Object.entries(this.saved.reviews)) {
      if (e.status !== "running") continue;
      if (!e.run) {
        // Saved before the start: after a crash, it may or may not have started.
        await this.finish(key, e, undefined, "the control plane restarted while starting it");
        continue;
      }
      const s = this.d.runState(job.workbench, e.run);
      if (s?.finished) {
        await this.finish(key, e, s.result, s.result === undefined ? `the run ended (${s.status}) without a result` : undefined);
      } else if (this.d.now() - Date.parse(e.started) > job.maxMinutes * 60_000) {
        await this.d.stopRun(job.workbench, e.run).catch(() => undefined);
        await this.finish(key, e, undefined, `it took longer than ${job.maxMinutes} minutes`);
      }
    }
  }

  private async startOne(): Promise<void> {
    const job = this.d.job();
    const pulls = await this.d.api.releasePulls();
    const todo = pulls.filter((p) => !this.saved.reviews[`${p.number}@${p.head}`]);
    this.waiting = false;
    if (!todo.length || this.running() > 0) return;
    const go = await this.d.canStart(job.workbench);
    if (!go.ok) {
      this.waiting = true;
      return;
    }
    const pr = todo[0]!;
    const key = `${pr.number}@${pr.head}`;
    const facts = await gatherFacts(pr, { api: this.d.api, ...this.d.facts() });
    const check = await this.d.api.startCheck(pr.head);
    const e: Entry = { pr: pr.number, head: pr.head, check, status: "running", started: new Date(this.d.now()).toISOString(), facts };
    this.saved.reviews[key] = e;
    this.save();
    if (!facts.apps.length) {
      // Nothing moved forward: config only, a new app, or a rollback.
      await this.finish(key, e, { verdict: "pass", summary: [], findings: [], unreviewed: [] });
      return;
    }
    try {
      await this.d.ensureWorkbench(job);
      e.run = await this.d.startRun(job.workbench, brief(job, pr, facts));
      this.save();
      this.d.audit("started release review", `deploy#${pr.number}`, `run ${e.run}, head ${pr.head.slice(0, 7)}`);
    } catch (err) {
      await this.finish(key, e, undefined, `the run couldn't start (${(err as Error).message.slice(0, 200)})`);
    }
  }
}
