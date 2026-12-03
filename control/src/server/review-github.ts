// GitHub as the review App: its own App and key, installed on the deploy
// repository only, where all it can do is write checks. It also reads the
// apps' public pull requests. Never the agents' App, the merge bots or the
// user's login.
import { readFileSync } from "node:fs";
import { CommandError } from "./exec.ts";
import { appJwt, type GitHub } from "./github.ts";

export interface ReviewApp { appId: string; installationId: string; keyFile: string }

export const REVIEW_PERMISSIONS = { metadata: "read", contents: "read", pull_requests: "read", checks: "write" };
export const CHECK_NAME = "release-review";

export interface ReleasePull { number: number; head: string; base: string; title: string; author: string }
export interface AppPull { number: number; title: string; body: string; mergedBy: string; author: string; mergeSha?: string }
export interface CheckOutput { title: string; summary: string }

/** What the release review needs from GitHub. Anything unreadable is an error. */
export interface ReviewApi {
  /** Open PRs for main in the deploy repository that change release.json. */
  releasePulls(): Promise<ReleasePull[]>;
  /** A file's text at a commit, or undefined if it doesn't exist. */
  file(repo: string, path: string, ref: string): Promise<string | undefined>;
  /** First-parent commits in old..new, oldest first. */
  commits(repo: string, old: string, head: string): Promise<string[]>;
  /** The merged PR a commit came from, if any. */
  pullOf(repo: string, sha: string): Promise<AppPull | undefined>;
  startCheck(head: string): Promise<number>;
  finishCheck(id: number, conclusion: "success" | "failure", output: CheckOutput): Promise<void>;
}

const SHA = /^[0-9a-f]{40}$/;
const sha = (v: unknown): string => {
  if (typeof v !== "string" || !SHA.test(v)) throw new Error("GitHub's answer has no valid commit");
  return v;
};

export class ReviewGitHub implements ReviewApi {
  private gh: Pick<GitHub, "call">;
  private app: () => ReviewApp | undefined;
  private deploy: string;
  private cached?: { token: string; expires: number };

  constructor(gh: Pick<GitHub, "call">, app: () => ReviewApp | undefined, deploy = "BooperNet/deploy") {
    this.gh = gh;
    this.app = app;
    this.deploy = deploy;
  }

  private async token(): Promise<string> {
    const app = this.app();
    if (!app) throw new CommandError("the review App isn't configured", 503);
    if (this.cached && Date.now() < this.cached.expires - 300_000) return this.cached.token;
    const r = await this.gh.call<{ token: string; expires_at: string }>(
      `/app/installations/${app.installationId}/access_tokens`, appJwt(app.appId, readFileSync(app.keyFile, "utf8")), {
        method: "POST",
        body: JSON.stringify({ repositories: [this.deploy.split("/")[1]], permissions: REVIEW_PERMISSIONS }),
      });
    this.cached = { token: r.token, expires: Date.parse(r.expires_at) };
    return r.token;
  }

  private async get<T>(path: string): Promise<T> {
    return this.gh.call<T>(path, await this.token());
  }

  async releasePulls(): Promise<ReleasePull[]> {
    const pulls = await this.get<{ number: number; title: string; user: { login: string } | null; base: { ref: string; sha: string }; head: { sha: string; repo: { full_name: string } | null } }[]>(
      `/repos/${this.deploy}/pulls?state=open&base=main&per_page=50`);
    const out: ReleasePull[] = [];
    for (const p of pulls) {
      // From the repository itself only: a fork could name any head.
      if (p.head.repo?.full_name.toLowerCase() !== this.deploy.toLowerCase()) continue;
      const files = await this.get<{ filename: string }[]>(`/repos/${this.deploy}/pulls/${p.number}/files?per_page=100`);
      if (!files.some((f) => f.filename === "release.json")) continue;
      out.push({ number: p.number, head: sha(p.head.sha), base: sha(p.base.sha), title: String(p.title ?? ""), author: p.user?.login ?? "" });
    }
    return out;
  }

  async file(repo: string, path: string, ref: string): Promise<string | undefined> {
    try {
      const f = await this.get<{ content: string; encoding: string }>(`/repos/${repo}/contents/${path}?ref=${sha(ref)}`);
      return Buffer.from(f.content, "base64").toString("utf8");
    } catch (e) {
      if (e instanceof CommandError && e.status === 404) return undefined;
      throw e;
    }
  }

  async commits(repo: string, old: string, head: string): Promise<string[]> {
    const r = await this.get<{ commits: { sha: string; parents: { sha: string }[] }[]; total_commits: number; status: string }>(
      `/repos/${repo}/compare/${sha(old)}...${sha(head)}?per_page=250`);
    if (r.status !== "ahead" && r.status !== "identical") throw new Error(`${repo}: ${head.slice(0, 7)} isn't ahead of ${old.slice(0, 7)}`);
    if (r.total_commits > r.commits.length) throw new Error(`${repo}: too many commits to read`);
    // Walk first parents back from the head: the commits main itself got.
    const parents = new Map(r.commits.map((c) => [c.sha, c.parents.map((p) => p.sha)]));
    const out: string[] = [];
    for (let at: string | undefined = head; at && at !== old && parents.has(at); at = parents.get(at)![0]) out.push(at);
    return out.reverse();
  }

  async pullOf(repo: string, commit: string): Promise<AppPull | undefined> {
    const pulls = await this.get<{ number: number; merged_at: string | null; base: { ref: string } }[]>(
      `/repos/${repo}/commits/${sha(commit)}/pulls`);
    const merged = pulls.find((p) => p.merged_at && p.base?.ref === "main");
    if (!merged) return undefined;
    const p = await this.get<{ number: number; title: string; body: string | null; merged_by: { login: string } | null; user: { login: string } | null; merge_commit_sha: string | null }>(
      `/repos/${repo}/pulls/${merged.number}`);
    return { number: p.number, title: String(p.title ?? ""), body: p.body ?? "", mergedBy: p.merged_by?.login ?? "", author: p.user?.login ?? "",
      mergeSha: p.merge_commit_sha ?? undefined };
  }

  async startCheck(head: string): Promise<number> {
    const r = await this.gh.call<{ id: number }>(`/repos/${this.deploy}/check-runs`, await this.token(), {
      method: "POST",
      body: JSON.stringify({ name: CHECK_NAME, head_sha: sha(head), status: "in_progress",
        output: { title: "Reviewing", summary: "The release reviewer is reading this release." } }),
    });
    if (!Number.isInteger(r.id)) throw new Error("GitHub didn't return a check");
    return r.id;
  }

  async finishCheck(id: number, conclusion: "success" | "failure", output: CheckOutput): Promise<void> {
    await this.gh.call(`/repos/${this.deploy}/check-runs/${id}`, await this.token(), {
      method: "PATCH",
      body: JSON.stringify({ status: "completed", conclusion, output }),
    });
  }
}
