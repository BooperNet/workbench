// Merges the PRs of approved runs, in plans and standalone issues. It is off for every repository that
// isn't listed in config.json (`automerge.repos`).
//
// An agent writes its PR's text and names the PR in its last message, so
// neither is trusted: the PR only says where to look. What counts is our own
// record of the run, and what GitHub says about the PR itself. "Closes #n" and
// closed issues never mean that work is done; recordMerged does.
//
// The head commit is pinned when a run's round has ended. After that, only our
// own "update branch" may change it. Anything unexpected waits for the user.
import { CommandError } from "./exec.ts";
import type { MergeApi, MergePull } from "./merge-github.ts";
import type { MergeState, Plans, Queue } from "./plans.ts";
import { approvalOf, attemptHashes, type IssueRef } from "./schedule.ts";

export interface MergeConfig {
  /** The merge bot's login, "name[bot]". */
  login: string;
  /** The agents' login, "name[bot]". */
  agent: string;
  /** Repository (lower case) -> the check that must pass. */
  repos: Record<string, string>;
}

export interface MergerDeps {
  plans: Plans;
  github: MergeApi;
  /** The user's GitHub login, whose reviews count for protected files. */
  user: string;
  /** Read again every time, so that taking a repository out stops it at once. */
  config(): MergeConfig | undefined;
  available(workbench: string): Promise<boolean>;
  /** Resume the run with a message. */
  sendBack(workbench: string, runId: string, message: string): Promise<void>;
  audit(action: string, target: string, detail?: string, actor?: string): void;
  notify(workbench: string): void;
  now(): number;
}

export const MAX_SEND_BACKS = 2;
/** Merges that may wait for a release, so that each review stays small. */
export const MAX_UNRELEASED = 5;
const PR_URL = /^https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)\/pull\/([1-9][0-9]{0,8})$/;
const BRANCH = /^wb\/[A-Za-z0-9._/-]+$/;
const SKEW_MS = 5_000;
const RETRY_MS = 5 * 60_000;
const UPDATE_TIMEOUT_MS = 10 * 60_000;

/** Why a PR waits. `user`: it won't go on until the user does something. */
class Wait extends Error {
  readonly user: boolean;
  constructor(message: string, user = false) {
    super(message);
    this.user = user;
  }
}
const needsYou = (message: string) => new Wait(message, true);

interface Candidate { plan: Queue; ref: IssueRef; repo: string; check: string; login: string; agent: string }

export class Merger {
  private d: MergerDeps;
  private busy = false;

  constructor(deps: MergerDeps) { this.d = deps; }

  /** One round over every PR. At most one is merged, updated or sent back. */
  async round(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      this.d.plans.sync();
      for (const c of this.candidates()) {
        if (await this.handle(c)) return;
      }
    } finally {
      this.busy = false;
    }
  }

  /** Still allowed for this issue: read again before every change on GitHub. */
  private allowed(plan: string, ref: IssueRef): Candidate | undefined {
    const cfg = this.d.config();
    const p = this.d.plans.queues().find((x) => x.id === plan);
    const a = p?.records[ref]?.attempt;
    const repo = ref.slice(0, ref.lastIndexOf("#"));
    const check = cfg && Object.hasOwn(cfg.repos, repo.toLowerCase()) ? cfg.repos[repo.toLowerCase()] : undefined;
    // Pausing a plan also stops its merges.
    if (!cfg || !check || !p || p.scheduler !== "running" || a?.outcome !== "review" || !a.runId) return undefined;
    return { plan: p, ref, repo, check, login: cfg.login, agent: cfg.agent };
  }

  private candidates(): Candidate[] {
    return this.d.plans.queues().flatMap((p) => Object.keys(p.records)
      .filter((ref) => !this.d.plans.isMerged(ref))
      .flatMap((ref) => this.allowed(p.id, ref) ?? []));
  }

  private state(c: Pick<Candidate, "plan" | "ref">): MergeState | undefined {
    return this.d.plans.queue(c.plan.id).records[c.ref]?.merge;
  }

  private save(c: Candidate, patch: Partial<MergeState>): MergeState {
    return this.d.plans.setMerge(c.plan.id, c.ref, c.plan.records[c.ref]!.attempt!.at, patch);
  }

  /** True if something changed on GitHub or in the workbench. */
  private async handle(c: Candidate): Promise<boolean> {
    const before = this.state(c);
    if (before?.retryAt !== undefined && this.d.now() < before.retryAt && !(await this.newlyApproved(c, before))) return false;
    let wait: Wait;
    try {
      return await this.step(c);
    } catch (e) {
      // Not a Wait: for example, GitHub can't be reached. Nothing is assumed.
      wait = e instanceof Wait ? e : new Wait(`Automatic merge: ${(e as Error).message.slice(0, 200)}. It will try again.`);
      if (!(e instanceof Wait)) {
        console.error(JSON.stringify({ level: 40, msg: "merge", ref: c.ref, error: (e as Error).message }));
      }
    }
    // The attempt may have changed while we waited for GitHub.
    if (!this.allowed(c.plan.id, c.ref) || this.d.plans.isMerged(c.ref)) return false;
    const old = this.state(c);
    if (old?.why === wait.message && !!old.needsUser === wait.user) return false;
    this.save(c, { why: wait.message, needsUser: wait.user, retryAt: old?.retryAt });
    if (wait.user && !old?.needsUser) {
      this.d.audit("automatic merge needs you", c.ref, wait.message, "merge bot");
      this.d.notify(c.plan.records[c.ref]!.attempt!.workbench);
    }
    return false;
  }

  /**
   * The user has approved the commit that was waiting for their review, so
   * there's no need to wait any longer. Once per approval.
   */
  private async newlyApproved(c: Candidate, m: MergeState): Promise<boolean> {
    if (!m.pr || !m.head || m.reviewFor !== m.head) return false;
    const id = await this.d.github.approval(c.repo, m.pr, m.head, this.d.user).catch(() => undefined);
    if (!id || id === m.approvalTried) return false;
    const now = this.allowed(c.plan.id, c.ref);
    if (!now || now.plan.records[c.ref]!.attempt!.at !== m.attempt) return false;
    this.save(c, { approvalTried: id });
    return true;
  }

  /** What to show for a PR that this handles, or undefined. */
  handling(repo: string, number: number): { why?: string; needsUser: boolean } | undefined {
    for (const c of this.candidates()) {
      const url = PR_URL.exec(this.d.plans.runOf(c.plan.records[c.ref]!.attempt!)?.pr ?? "");
      if (!url || Number(url[2]) !== number || [url[1]!, c.repo].some((r) => r.toLowerCase() !== repo.toLowerCase())) continue;
      const m = this.state(c);
      return { why: m?.why, needsUser: !!m?.needsUser };
    }
    return undefined;
  }

  private async step(c: Candidate): Promise<boolean> {
    const { plans, github } = this.d;
    const attempt = c.plan.records[c.ref]!.attempt!;
    const run = plans.runOf(attempt);
    if (!run || run.status !== "pr-opened") throw needsYou("Its run ended without a pull request. Close the issue when it's done.");
    const url = PR_URL.exec(run.pr ?? "");
    if (!url || url[1]!.toLowerCase() !== c.repo.toLowerCase()) throw needsYou(`Its run didn't name a pull request in ${c.repo}.`);
    const number = Number(url[2]);
    if (plans.prTaken(c.repo, number, c.ref)) throw needsYou(`Pull request #${number} already belongs to another issue.`);
    const pr = await github.pull(c.repo, number);

    let m = this.state(c);
    if (pr.merged) {
      // Saved before we merged, so a crash in between loses nothing.
      if (m?.merging && m.pr === number && m.merging === pr.head && pr.mergedBy === c.login && pr.mergeSha) {
        this.merged(c, number, pr.head, pr.mergeSha);
        return true;
      }
      throw needsYou(`Pull request #${number} was merged by ${pr.mergedBy ?? "someone unknown"}, not automatically. Close the issue when it's done.`);
    }
    this.identify(c, pr, attempt.at);

    if (!m?.head || m.round !== run.rounds || m.pr !== number) {
      m = this.save(c, { pr: number, round: run.rounds, head: pr.head, updating: undefined, merging: undefined });
    } else if (pr.head !== m.head) {
      if (m.updating?.head !== m.head) throw needsYou(`Pull request #${number} changed after its run ended. Check it, then merge it yourself or send it back.`);
      await this.checkUpdate(c, pr.head, m.head, number);
      m = this.save(c, { head: pr.head, updating: undefined });
    } else if (m.updating) {
      if (this.d.now() - m.updating.at < UPDATE_TIMEOUT_MS) throw new Wait("Updating the pull request with main.");
      m = this.save(c, { updating: undefined });
    }
    const head = pr.head;

    await this.checkApproval(c);
    const ci = await github.check(c.repo, head, c.check);
    if (ci === "failure") return this.sendBack(c, "ci", head);
    const mainSha = await github.main(c.repo);
    const { behind } = await github.compare(c.repo, mainSha, head);
    if (pr.mergeable === false) return this.sendBack(c, "conflict", head);

    await this.checkMain(c, mainSha);
    if (behind > 0) {
      if (!this.allowed(c.plan.id, c.ref)) return false;
      // Saved first: otherwise our own update would look like someone else's.
      this.save(c, { updating: { head, at: this.d.now() } });
      await this.change(c, () => github.updateBranch(c.repo, number, head), { updating: undefined });
      this.save(c, { why: "Updating the pull request with main.", needsUser: false });
      return true;
    }
    if (ci !== "success") throw new Wait(ci === "pending" ? `Waiting for ${c.check}.` : `Waiting for ${c.check} to start.`);
    if (pr.mergeable === undefined) throw new Wait("Waiting for GitHub to check for conflicts.");

    // After these checks, only getting a token can come before the merge.
    const now = this.allowed(c.plan.id, c.ref);
    if (!now || now.check !== c.check || now.login !== c.login || now.plan.records[c.ref]!.attempt!.at !== attempt.at
      || plans.runOf(now.plan.records[c.ref]!.attempt!)?.rounds !== run.rounds) return false;
    // The reason stays as it is, so a repeated refusal isn't announced again.
    this.save(c, { merging: head });
    const merged = await this.change(c, () => github.merge(c.repo, number, head), { merging: undefined });
    this.merged(c, number, head, merged);
    return true;
  }

  /** The PR must be one that this attempt's agent opened here. */
  private identify(c: Candidate, pr: MergePull, started: string): void {
    const no = (why: string) => needsYou(`Pull request #${pr.number} ${why}, so it isn't merged automatically.`);
    if (pr.headRepo?.toLowerCase() !== c.repo.toLowerCase()) throw no("comes from a fork");
    if (pr.author !== c.agent) throw no("wasn't opened by an agent");
    if (!BRANCH.test(pr.branch)) throw no("isn't from a wb/ branch");
    // An invalid date fails this too.
    if (!(Date.parse(pr.created) >= Date.parse(started) - SKEW_MS)) throw no("is older than its run");
    if (pr.state !== "open") throw no("is closed");
    if (pr.base !== "main") throw no("isn't for main");
    if (pr.draft) throw no("is a draft");
  }

  /**
   * A commit with the right parents could still have any content. Only one
   * that GitHub signed and made for the merge bot is our update.
   */
  private async checkUpdate(c: Candidate, head: string, old: string, number: number): Promise<void> {
    const u = await this.d.github.commit(c.repo, head);
    const [first, second] = u.parents;
    const ours = u.parents.length === 2 && first === old && u.verified && u.author === c.login && u.committer === "web-flow"
      // Its other parent must be on main.
      && (await this.d.github.compare(c.repo, await this.d.github.main(c.repo), second!)).ahead === 0;
    if (!ours) throw needsYou(`Pull request #${number} was changed by someone else while it was being updated. Check it, then merge it yourself or send it back.`);
  }

  /** The issue is open, and is still the version that was approved and run. */
  private async checkApproval(c: Candidate): Promise<void> {
    const issue = (await this.d.plans.readQueue(c.plan.id)).issues.find((i) => i.ref === c.ref);
    const r = this.d.plans.queue(c.plan.id).records[c.ref];
    if (!issue) throw needsYou("The issue is no longer in the plan.");
    if (issue.closed) throw needsYou("The issue was closed before its pull request was merged.");
    if (approvalOf(issue, r) !== "approved") throw needsYou("The issue has changed since you approved it.");
    if (!r?.attempt?.content || !attemptHashes(r.approved!.content).includes(r.attempt.content)) {
      throw needsYou("Its run used another version of the issue than the one that's approved now.");
    }
  }

  /** Main is healthy, and not too much is waiting for a release. */
  private async checkMain(c: Candidate, mainSha: string): Promise<void> {
    const { github } = this.d;
    const ci = await github.check(c.repo, mainSha, c.check);
    if (ci === "failure") throw needsYou(`${c.check} fails on ${c.repo}'s main. Nothing is merged there until it's fixed.`);
    if (ci !== "success") throw new Wait(`Waiting for ${c.check} on main.`);
    const released = await github.released(c.repo);
    if (!released) throw needsYou(`${c.repo} has no approved release, so automatic merges are off there.`);
    const { ahead, behind } = await github.compare(c.repo, released, mainSha);
    if (behind > 0) throw needsYou(`The release of ${c.repo} isn't on its main.`);
    if (ahead >= MAX_UNRELEASED) throw needsYou(`${ahead} commits on ${c.repo}'s main are waiting for a release. Release them to go on.`);
  }

  /** A clear refusal undoes what we saved. After anything else, it may have worked. */
  private async change<T>(c: Candidate, f: () => Promise<T>, undo: Partial<MergeState>): Promise<T> {
    try {
      return await f();
    } catch (e) {
      if (!(e instanceof CommandError) || e.status === 424) throw e;
      const review = /code owner review/i.test(e.message);
      this.save(c, { ...undo, retryAt: this.d.now() + RETRY_MS, reviewFor: review ? this.state(c)?.head : undefined });
      if (review) throw needsYou(`Pull request #${this.state(c)?.pr} changes a protected file. Approve it, and the merge bot will merge it.`);
      throw needsYou(`GitHub refused: ${e.message.slice(0, 300)}`);
    }
  }

  private async sendBack(c: Candidate, reason: "ci" | "conflict", head: string): Promise<boolean> {
    const problem = reason === "ci" ? `${c.check} failed` : "It has conflicts with main";
    const attempt = this.d.plans.queue(c.plan.id).records[c.ref]!.attempt!;
    const m = this.state(c)!;
    if (m.sentBack?.round === m.round) throw needsYou(`${problem}, and sending it back to its agent didn't work. Send it back yourself.`);
    const times = m.sentBack?.times ?? 0;
    if (times >= MAX_SEND_BACKS) throw needsYou(`${problem}, also after ${times} tries by its agent.`);
    if (!(await this.d.available(attempt.workbench))) throw new Wait(`${problem}. Waiting for ${attempt.workbench} to be free.`);
    const now = this.allowed(c.plan.id, c.ref);
    if (!now || now.plan.records[c.ref]!.attempt!.at !== attempt.at) return false;
    // A resumed run counts as one going.
    if (this.d.plans.atCapacity()) throw new Wait(`${problem}. Waiting until fewer runs are going.`);
    // Saved first, so a crash can't send it back more often.
    this.save(c, { sentBack: { round: m.round!, times: times + 1 }, why: `${problem}. Sent back to its agent.`, needsUser: false });
    this.d.audit("sent PR back", `${c.ref} · #${m.pr}`, `${problem} at ${head.slice(0, 7)}, try ${times + 1} of ${MAX_SEND_BACKS}`, "merge bot");
    await this.d.sendBack(attempt.workbench, attempt.runId!, reason === "ci"
      ? `The check "${c.check}" failed on your pull request #${m.pr}, at commit ${head}. Read the failed job's log with gh, fix the cause, and push to the same branch. Don't weaken, skip or remove tests to make it pass. Then end with the PR line again.`
      : `Your pull request #${m.pr} has conflicts with main. Fetch origin, merge origin/main into your branch and resolve the conflicts, keeping what both sides were meant to do. Run the tests, and push to the same branch. Then end with the PR line again.`);
    return true;
  }

  private merged(c: Candidate, pr: number, head: string, commit: string): void {
    this.d.plans.recordMerged(c.plan.id, c.ref, c.plan.records[c.ref]!.attempt!.at, { pr, head, commit });
    this.d.audit("merged PR automatically", `${c.ref} · #${pr}`, `tested commit ${head.slice(0, 7)}, on main as ${commit.slice(0, 7)}`, "merge bot");
  }
}
