// GitHub as the merge bot: its own App and key, never the agents' App or the
// user's login. Its tokens only work for one repository each. GitHub's rulesets
// decide what it may merge; the checks in merger.ts come on top of them.
import { readFileSync } from "node:fs";
import { CommandError } from "./exec.ts";
import { appJwt, type GitHub } from "./github.ts";

/** GitHub Actions. A check's name alone could be used by any App. */
export const ACTIONS_APP_ID = 15368;

export interface MergeApp { appId: string; installationId: string; keyFile: string }

export interface MergePull {
  number: number;
  state: "open" | "closed";
  draft: boolean;
  merged: boolean;
  mergedBy?: string;
  mergeSha?: string;
  author: string;
  created: string;
  base: string;
  branch: string;
  /** "owner/name", or undefined if the fork was deleted. */
  headRepo?: string;
  head: string;
  /** False: it has conflicts. Undefined: GitHub is still working it out. */
  mergeable?: boolean;
}

export type CheckResult = "success" | "pending" | "failure" | "missing";

export interface MergeCommit { parents: string[]; author?: string; committer?: string; verified: boolean }

/** What the merger needs from GitHub. Anything unreadable is an error. */
export interface MergeApi {
  pull(repo: string, number: number): Promise<MergePull>;
  check(repo: string, sha: string, name: string): Promise<CheckResult>;
  main(repo: string): Promise<string>;
  /** How far `head` is ahead of and behind `base`. */
  compare(repo: string, base: string, head: string): Promise<{ ahead: number; behind: number }>;
  commit(repo: string, sha: string): Promise<MergeCommit>;
  /** The commit approved for production, or undefined if there is none. */
  released(repo: string): Promise<string | undefined>;
  /** The review by which this user approves exactly this commit, if it still counts. */
  approval(repo: string, number: number, head: string, user: string): Promise<number | undefined>;
  updateBranch(repo: string, number: number, head: string): Promise<void>;
  merge(repo: string, number: number, head: string): Promise<string>;
}

const SHA = /^[0-9a-f]{40}$/;

function sha(v: unknown): string {
  if (typeof v !== "string" || !SHA.test(v)) throw new Error("GitHub's answer has no valid commit");
  return v;
}

function count(v: unknown): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0) throw new Error("GitHub's answer has no valid count");
  return v;
}

interface RawRun { name?: string; status?: string; conclusion?: string | null; app?: { id?: number } | null }

/** Only a finished success counts. Skipped and neutral ones are failures. */
export function checkResult(runs: RawRun[], name: string): CheckResult {
  const ours = runs.filter((r) => r.name === name && r.app?.id === ACTIONS_APP_ID);
  if (!ours.length) return "missing";
  if (ours.some((r) => r.status !== "completed")) return "pending";
  return ours.every((r) => r.conclusion === "success") ? "success" : "failure";
}

export class MergeGitHub implements MergeApi {
  private gh: Pick<GitHub, "call">;
  private app: () => MergeApp | undefined;
  private tokens = new Map<string, { token: string; expires: number }>();

  constructor(gh: Pick<GitHub, "call">, app: () => MergeApp | undefined) {
    this.gh = gh;
    this.app = app;
  }

  private async token(repo: string): Promise<string> {
    const app = this.app();
    if (!app) throw new CommandError("the merge bot isn't configured", 503);
    const key = `${app.appId} ${app.installationId} ${repo.toLowerCase()}`;
    const cached = this.tokens.get(key);
    if (cached && Date.now() < cached.expires - 300_000) return cached.token;
    const r = await this.gh.call<{ token: string; expires_at: string }>(
      `/app/installations/${app.installationId}/access_tokens`, appJwt(app.appId, readFileSync(app.keyFile, "utf8")), {
        method: "POST",
        body: JSON.stringify({
          repositories: [repo.split("/")[1]],
          permissions: { metadata: "read", contents: "write", pull_requests: "write", checks: "read" },
        }),
      });
    this.tokens.set(key, { token: r.token, expires: Date.parse(r.expires_at) });
    return r.token;
  }

  private async get<T>(repo: string, path: string): Promise<T> {
    return this.gh.call<T>(`/repos/${repo}${path}`, await this.token(repo));
  }

  async pull(repo: string, number: number): Promise<MergePull> {
    const p = await this.get<{
      number: number; state: string; draft: boolean; merged: boolean; merged_by: { login: string } | null; merge_commit_sha: string | null;
      user: { login: string } | null; created_at: string; base: { ref: string }; mergeable: boolean | null;
      head: { ref: string; sha: string; repo: { full_name: string } | null };
    }>(repo, `/pulls/${number}`);
    if (p.number !== number || (p.state !== "open" && p.state !== "closed") || typeof p.merged !== "boolean" || typeof p.draft !== "boolean") {
      throw new Error("GitHub's answer isn't a valid pull request");
    }
    return {
      number, state: p.state, draft: p.draft, merged: p.merged, mergedBy: p.merged_by?.login, mergeSha: p.merge_commit_sha ?? undefined,
      author: p.user?.login ?? "", created: p.created_at, base: p.base.ref, branch: p.head.ref, headRepo: p.head.repo?.full_name,
      head: sha(p.head.sha), mergeable: p.mergeable ?? undefined,
    };
  }

  async check(repo: string, head: string, name: string): Promise<CheckResult> {
    const q = new URLSearchParams({ check_name: name, app_id: String(ACTIONS_APP_ID), filter: "latest", per_page: "100" });
    const r = await this.get<{ check_runs: RawRun[] }>(repo, `/commits/${head}/check-runs?${q}`);
    if (!Array.isArray(r.check_runs)) throw new Error("GitHub's answer has no checks");
    return checkResult(r.check_runs, name);
  }

  async main(repo: string): Promise<string> {
    return sha((await this.get<{ object: { sha: string } }>(repo, "/git/ref/heads/main")).object?.sha);
  }

  async compare(repo: string, base: string, head: string): Promise<{ ahead: number; behind: number }> {
    const r = await this.get<{ ahead_by: number; behind_by: number }>(repo, `/compare/${base}...${head}?per_page=1`);
    return { ahead: count(r.ahead_by), behind: count(r.behind_by) };
  }

  async commit(repo: string, id: string): Promise<MergeCommit> {
    const c = await this.get<{
      parents: { sha: string }[]; author: { login?: string } | null; committer: { login?: string } | null;
      commit: { verification?: { verified?: boolean; reason?: string } };
    }>(repo, `/commits/${id}`);
    const v = c.commit.verification;
    return {
      parents: c.parents.map((p) => sha(p.sha)), author: c.author?.login, committer: c.committer?.login,
      verified: v?.verified === true && v.reason === "valid",
    };
  }

  async released(repo: string): Promise<string | undefined> {
    const [owner, name] = repo.split("/") as [string, string];
    // Public, so this needs no access to the deploy repository.
    const f = await this.gh.call<{ content: string }>(`/repos/${owner}/deploy/contents/release.json?ref=main`, await this.token(repo));
    const doc = JSON.parse(Buffer.from(f.content, "base64").toString("utf8")) as { version?: unknown; apps?: Record<string, unknown> };
    if (doc.version !== 1 || typeof doc.apps !== "object" || doc.apps === null) throw new Error("release.json has an unknown format");
    return Object.hasOwn(doc.apps, name) ? sha(doc.apps[name]) : undefined;
  }

  async approval(repo: string, number: number, head: string, user: string): Promise<number | undefined> {
    const reviews = await this.get<{ id: number; state: string; commit_id: string | null; user: { login: string } | null }[]>(
      repo, `/pulls/${number}/reviews?per_page=100`);
    // Comments don't change whether the PR is approved. The newest is last.
    const last = reviews.filter((r) => r.user?.login.toLowerCase() === user.toLowerCase() && r.state !== "COMMENTED").pop();
    return user && last?.state === "APPROVED" && last.commit_id === head ? last.id : undefined;
  }

  async updateBranch(repo: string, number: number, head: string): Promise<void> {
    await this.gh.call(`/repos/${repo}/pulls/${number}/update-branch`, await this.token(repo), {
      method: "PUT", body: JSON.stringify({ expected_head_sha: head }),
    });
  }

  async merge(repo: string, number: number, head: string): Promise<string> {
    const r = await this.gh.call<{ merged: boolean; sha: string }>(`/repos/${repo}/pulls/${number}/merge`, await this.token(repo), {
      // Without `sha`, commits pushed after the checks could be merged too.
      method: "PUT", body: JSON.stringify({ merge_method: "squash", sha: head }),
    });
    if (r.merged !== true) throw new Error("GitHub didn't confirm the merge");
    return sha(r.sha);
  }
}
