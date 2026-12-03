// GitHub: reads use a read-only App installation token; reviews and merges use
// the user's own token from the App's OAuth flow, so approvals are the
// user's, never the bot's.
import { createPrivateKey, createSign, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CheckState, ManagedRepo, PullRequest } from "../shared/types.ts";
import type { GithubConfig } from "./config.ts";
import { CommandError } from "./exec.ts";

const API = "https://api.github.com";
const UA = "boopernet-workbench-control";

export type Fetch = typeof fetch;

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");

export function appJwt(appId: string, keyPem: string, now = Date.now()): string {
  const iat = Math.floor(now / 1000) - 60;
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ iat, exp: iat + 540, iss: appId }));
  const sign = createSign("RSA-SHA256");
  sign.update(`${header}.${payload}`);
  return `${header}.${payload}.${b64url(sign.sign(createPrivateKey(keyPem)))}`;
}

interface UserSession {
  email: string;
  login: string;
  token: string;
  expires: number; // ms
  refresh?: string;
  refreshExpires?: number;
}

/**
 * Our status for a GitHub failure. Never 502/504: Cloudflare replaces those
 * with its own HTML page, hiding the message. GitHub 5xx becomes 424.
 */
export function githubStatus(s: number): number {
  if ([400, 401, 403, 404, 409, 422].includes(s)) return s;
  return s >= 500 ? 424 : 400;
}

const MAX_PAGES = 10;

export interface OpenIssue { number: number; title: string; labels: string[] }

/** Workbench/run that opened a PR, from run records (PR URL match). */
export type PrOrigin = (url: string) => { workbench: string; runId: string } | undefined;

export class GitHub {
  private appTokens = new Map<string, { token: string; expires: number }>();
  private owner?: string;
  private states = new Map<string, number>(); // OAuth state -> expiry
  private cache = new Map<string, { at: number; value: unknown }>();
  private sessionPath: string;

  private cfg: GithubConfig;
  private fetchImpl: Fetch;

  constructor(cfg: GithubConfig, dataDir: string, fetchImpl: Fetch = fetch) {
    this.cfg = cfg;
    this.fetchImpl = fetchImpl;
    this.sessionPath = join(dataDir, "github-user.json");
  }

  get canRead(): boolean { return !!(this.cfg.devToken || (this.cfg.appId && this.cfg.installationId && this.cfg.appKeyFile)); }
  get canConnect(): boolean { return !!(this.cfg.devToken || (this.cfg.clientId && this.cfg.clientSecret && this.cfg.allowedLogin)); }

  /** Whether this login's issues may be shown and used (see trustedAuthors). */
  trusts(login: string | undefined): boolean {
    return !!login && (this.cfg.trustedAuthors ?? []).includes(login.toLowerCase());
  }

  /**
   * A whole list, so that outsiders can't push our own entries off the first
   * page. One that is too long is an error rather than cut short.
   */
  async list<T>(path: string, token: string): Promise<T[]> {
    const out: T[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const items = await this.call<T[]>(`${path}&per_page=100${page > 1 ? `&page=${page}` : ""}`, token);
      out.push(...items);
      if (items.length < 100) return out;
    }
    throw new CommandError(`GitHub returned more than ${MAX_PAGES * 100} entries for ${path.split("?")[0]}; close some, or limit who can post`, 424);
  }

  async call<T>(path: string, token: string, init: RequestInit = {}): Promise<T> {
    const res = await this.fetchImpl(path.startsWith("http") ? path : `${API}${path}`, {
      ...init,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": UA,
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...init.headers,
      },
    });
    const text = await res.text();
    if (!res.ok) {
      let msg = text.slice(0, 300);
      try {
        const j = JSON.parse(text) as { message?: string; errors?: (string | { message?: string })[] };
        const more = (j.errors ?? []).map((e) => (typeof e === "string" ? e : e.message)).filter(Boolean).join("; ");
        msg = [j.message, more].filter(Boolean).join(": ") || msg;
      } catch { /* keep */ }
      console.error(JSON.stringify({ level: 40, msg: "github error", status: res.status, path: path.split("?")[0], error: msg }));
      throw new CommandError(`GitHub ${res.status}: ${msg}`, githubStatus(res.status));
    }
    return (text ? JSON.parse(text) : {}) as T;
  }

  private async cached<T>(key: string, ttlMs: number, f: () => Promise<T>): Promise<T> {
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < ttlMs) return hit.value as T;
    const value = await f();
    this.cache.set(key, { at: Date.now(), value });
    return value;
  }

  invalidate(prefix = ""): void {
    for (const k of this.cache.keys()) if (k.startsWith(prefix)) this.cache.delete(k);
  }

  /** Read-only installation token (no write permissions at all). */
  readToken(): Promise<string> {
    return this.installationToken("read", { metadata: "read", contents: "read", pull_requests: "read", issues: "read", checks: "read" });
  }

  /**
   * Read-only token for plans. Separate, because GitHub refuses the whole
   * token if the App lacks one permission: without Projects, only plans fail.
   */
  planToken(): Promise<string> {
    return this.installationToken("plans", { metadata: "read", issues: "read", pull_requests: "read", organization_projects: "read" });
  }

  private async installationToken(kind: string, permissions: Record<string, "read">): Promise<string> {
    if (this.cfg.devToken) return this.cfg.devToken;
    const { appId, installationId, appKeyFile } = this.cfg;
    if (!appId || !installationId || !appKeyFile) throw new CommandError("GitHub App is not configured", 503);
    const cached = this.appTokens.get(kind);
    if (cached && Date.now() < cached.expires - 300_000) return cached.token;
    const jwt = appJwt(appId, readFileSync(appKeyFile, "utf8"));
    const data = await this.call<{ token: string; expires_at: string }>(
      `/app/installations/${installationId}/access_tokens`, jwt, { method: "POST", body: JSON.stringify({ permissions }) });
    this.appTokens.set(kind, { token: data.token, expires: Date.parse(data.expires_at) });
    return data.token;
  }

  /**
   * A GraphQL call. GitHub answers 200 with partial data when part of a query
   * fails, so any error fails the whole call.
   */
  async graphql<T>(token: string, query: string, variables: Record<string, unknown> = {}): Promise<T> {
    const r = await this.call<{ data?: T | null; errors?: { type?: string; message?: string }[] }>("/graphql", token, {
      method: "POST", body: JSON.stringify({ query, variables }),
    });
    if (r.errors?.length || !r.data) {
      const msg = (r.errors ?? []).map((e) => e.message).filter(Boolean).join("; ").slice(0, 300) || "no data";
      const type = r.errors?.[0]?.type;
      console.error(JSON.stringify({ level: 40, msg: "github graphql error", type, error: msg }));
      throw new CommandError(`GitHub: ${msg}`, type === "NOT_FOUND" ? 404 : type === "FORBIDDEN" ? 403 : 424);
    }
    return r.data;
  }

  async installationOwner(): Promise<string> {
    if (this.owner) return this.owner;
    const repos = await this.repos();
    this.owner = repos[0]?.repo.split("/")[0] ?? "";
    return this.owner;
  }

  async repos(): Promise<ManagedRepo[]> {
    return this.cached("repos", 60_000, async () => {
      const tok = await this.readToken();
      const path = this.cfg.devToken ? "/user/repos?per_page=100&affiliation=owner,organization_member" : "/installation/repositories?per_page=100";
      const data = await this.call<{ repositories?: RepoJson[] } | RepoJson[]>(path, tok);
      const list = Array.isArray(data) ? data : data.repositories ?? [];
      return list.filter((r) => !r.archived).map((r) => ({
        repo: r.full_name,
        private: r.private,
        description: r.description ?? "",
      })).sort((a, b) => a.repo.localeCompare(b.repo));
    });
  }

  async openIssues(repo: string): Promise<OpenIssue[]> {
    return this.cached(`issues:${repo}`, 30_000, async () => {
      const data = await this.list<IssueJson>(`/repos/${repo}/issues?state=open`, await this.readToken());
      return data.filter((i) => !i.pull_request && this.trusts(i.user?.login)).map((i) => ({
        number: i.number, title: i.title, labels: i.labels.map((l) => (typeof l === "string" ? l : l.name ?? "")),
      }));
    });
  }

  /** For starting a run. The run checks the author again when it reads the issue. */
  async issueTitle(repo: string, number: number): Promise<string | undefined> {
    let i: IssueJson;
    try {
      i = await this.call<IssueJson>(`/repos/${repo}/issues/${number}`, await this.readToken());
    } catch {
      return undefined;
    }
    if (!this.trusts(i.user?.login)) throw notTrusted(repo, number);
    return i.title;
  }

  async pulls(repos: string[], origin: PrOrigin): Promise<PullRequest[]> {
    return this.cached(`pulls:${repos.join(",")}`, 20_000, async () => {
      const tok = await this.readToken();
      const out: PullRequest[] = [];
      for (const repo of repos) {
        const list = await this.list<PullJson>(`/repos/${repo}/pulls?state=open`, tok);
        for (const { number } of list.filter((x) => inRepo(x, repo))) {
          // Everything below is for this one commit.
          const p = await this.call<PullJson>(`/repos/${repo}/pulls/${number}`, tok);
          if (!inRepo(p, repo) || p.state === "closed") continue;
          const [checks, reviews] = await Promise.all([
            this.call<{ check_runs: { status: string; conclusion: string | null }[] }>(`/repos/${repo}/commits/${p.head.sha}/check-runs?per_page=50`, tok)
              .catch(() => ({ check_runs: [] })),
            this.call<{ state: string; user: { login: string }; commit_id?: string | null }[]>(`/repos/${repo}/pulls/${p.number}/reviews?per_page=50`, tok)
              .catch(() => []),
          ]);
          const runs = checks.check_runs;
          const failed = runs.filter((c) => c.status === "completed" && !["success", "neutral", "skipped"].includes(c.conclusion ?? "")).length;
          const pending = runs.filter((c) => c.status !== "completed").length;
          const state: CheckState = runs.length === 0 ? "none" : failed ? "failure" : pending ? "pending" : "success";
          // Each reviewer's last decision, and the commit it was for. Only
          // decisions on the current commit count: after new commits, the PR
          // needs a review again.
          const latest = new Map<string, { state: string; commit?: string | null }>();
          for (const r of reviews) if (r.state !== "COMMENTED") latest.set(r.user.login, { state: r.state, commit: r.commit_id });
          const states = [...latest.values()].filter((r) => r.commit === p.head.sha).map((r) => r.state);
          const reviewState = states.includes("CHANGES_REQUESTED") ? "changes-requested" : states.includes("APPROVED") ? "approved" : "review-needed";
          const earlier = [...reviews].reverse().find((r) => (r.state === "CHANGES_REQUESTED" || r.state === "APPROVED")
            && r.commit_id && r.commit_id !== p.head.sha && /^[0-9a-f]{40}$/.test(r.commit_id));
          const reviewedEarlier = reviewState === "review-needed" && earlier
            ? { state: earlier.state === "APPROVED" ? "approved" as const : "changes-requested" as const, commit: earlier.commit_id! } : undefined;
          const m = /\b(?:closes|fixes|resolves)\s+#(\d+)/i.exec(p.body ?? "");
          const o = origin(p.html_url);
          out.push({
            repo, number: p.number, title: p.title, branch: p.head.ref, author: p.user.login,
            workbench: o?.workbench, runId: o?.runId, created: p.created_at,
            checks: state,
            checkSummary: runs.length === 0 ? "No checks" : failed ? `${failed} of ${runs.length} failed` : pending ? `${pending} of ${runs.length} running` : `${runs.length} passed`,
            additions: p.additions ?? 0, deletions: p.deletions ?? 0, files: p.changed_files ?? 0,
            head: p.head.sha, base: p.base.ref, baseSha: p.base.sha,
            reviewState, ...(reviewedEarlier ? { reviewedEarlier } : {}),
            closesIssue: m ? Number(m[1]) : undefined,
          });
        }
      }
      return out.sort((a, b) => b.created.localeCompare(a.created));
    });
  }

  // --- The user's own token (GitHub App user access token) ------------------

  private loadSession(): UserSession | undefined {
    if (!existsSync(this.sessionPath)) return undefined;
    try { return JSON.parse(readFileSync(this.sessionPath, "utf8")) as UserSession; } catch { return undefined; }
  }

  private saveSession(s: UserSession): void {
    mkdirSync(join(this.sessionPath, ".."), { recursive: true, mode: 0o700 });
    const tmp = `${this.sessionPath}.tmp`;
    writeFileSync(tmp, JSON.stringify(s), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.sessionPath);
  }

  /** Login connected for this Access identity, if any. */
  connected(email: string): string | undefined {
    if (this.cfg.devToken) return "dev-token";
    const s = this.loadSession();
    if (!s || s.email !== email) return undefined;
    if (s.expires < Date.now() && (!s.refresh || (s.refreshExpires ?? 0) < Date.now())) return undefined;
    return s.login;
  }

  authorizeUrl(redirectUri: string): string {
    if (!this.cfg.clientId) throw new CommandError("GitHub OAuth is not configured", 503);
    const state = randomBytes(18).toString("base64url");
    const now = Date.now();
    for (const [k, exp] of this.states) if (exp < now) this.states.delete(k);
    this.states.set(state, now + 600_000);
    const u = new URL("https://github.com/login/oauth/authorize");
    u.searchParams.set("client_id", this.cfg.clientId);
    u.searchParams.set("redirect_uri", redirectUri);
    u.searchParams.set("state", state);
    return u.toString();
  }

  private async tokenRequest(params: Record<string, string>): Promise<{ access_token: string; expires_in?: number; refresh_token?: string; refresh_token_expires_in?: number }> {
    const res = await this.fetchImpl("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json", "User-Agent": UA },
      body: JSON.stringify({ client_id: this.cfg.clientId, client_secret: this.cfg.clientSecret, ...params }),
    });
    const data = await res.json() as { access_token?: string; error?: string; error_description?: string; expires_in?: number; refresh_token?: string; refresh_token_expires_in?: number };
    if (!res.ok || !data.access_token) throw new CommandError(`GitHub sign-in failed: ${data.error_description ?? data.error ?? res.status}`, 400);
    return data as { access_token: string };
  }

  async completeLogin(email: string, code: string, state: string, redirectUri: string): Promise<string> {
    const exp = this.states.get(state);
    this.states.delete(state);
    if (!exp || exp < Date.now()) throw new CommandError("sign-in expired or was not started here; try again", 400);
    if (!this.cfg.clientSecret || !this.cfg.allowedLogin) throw new CommandError("GitHub OAuth is not configured", 503);
    const t = await this.tokenRequest({ code, redirect_uri: redirectUri });
    const user = await this.call<{ login: string }>("/user", t.access_token);
    if (user.login.toLowerCase() !== this.cfg.allowedLogin) {
      throw new CommandError(`${user.login} is not the GitHub account this control plane acts for`, 403);
    }
    const now = Date.now();
    this.saveSession({
      email, login: user.login, token: t.access_token,
      expires: now + (t.expires_in ?? 8 * 3600) * 1000,
      refresh: t.refresh_token, refreshExpires: t.refresh_token_expires_in ? now + t.refresh_token_expires_in * 1000 : undefined,
    });
    return user.login;
  }

  disconnect(): void {
    rmSync(this.sessionPath, { force: true });
  }

  async userToken(email: string): Promise<string> {
    if (this.cfg.devToken) return this.cfg.devToken;
    const s = this.loadSession();
    if (!s || s.email !== email) throw new CommandError("Connect GitHub first (Activity → GitHub)", 401);
    if (s.expires - 60_000 > Date.now()) return s.token;
    if (!s.refresh || (s.refreshExpires ?? 0) < Date.now()) throw new CommandError("GitHub session expired; connect again", 401);
    const t = await this.tokenRequest({ grant_type: "refresh_token", refresh_token: s.refresh });
    const now = Date.now();
    this.saveSession({
      ...s, token: t.access_token, expires: now + (t.expires_in ?? 8 * 3600) * 1000,
      refresh: t.refresh_token ?? s.refresh,
      refreshExpires: t.refresh_token_expires_in ? now + t.refresh_token_expires_in * 1000 : s.refreshExpires,
    });
    return t.access_token;
  }

  async requestChanges(email: string, repo: string, number: number, body: string): Promise<void> {
    await this.call(`/repos/${repo}/pulls/${number}/reviews`, await this.userToken(email), {
      method: "POST", body: JSON.stringify({ event: "REQUEST_CHANGES", body }),
    });
    this.invalidate("pulls:");
  }

  /** Approve one commit. Returns the review's ID. */
  async approve(email: string, repo: string, number: number, head: string, body?: string): Promise<number> {
    const r = await this.call<{ id: number }>(`/repos/${repo}/pulls/${number}/reviews`, await this.userToken(email), {
      method: "POST", body: JSON.stringify({ event: "APPROVE", commit_id: head, ...(body ? { body } : {}) }),
    });
    this.invalidate("pulls:");
    return r.id;
  }

  async dismissReview(email: string, repo: string, number: number, review: number, message: string): Promise<void> {
    await this.call(`/repos/${repo}/pulls/${number}/reviews/${review}/dismissals`, await this.userToken(email), {
      method: "PUT", body: JSON.stringify({ message, event: "DISMISS" }),
    });
    this.invalidate("pulls:");
  }

  /** Never cached. */
  async pullInfo(repo: string, number: number): Promise<PullInfo> {
    const p = await this.call<PullJson>(`/repos/${repo}/pulls/${number}`, await this.readToken());
    return { author: p.user.login, fork: !inRepo(p, repo), head: p.head.sha, base: p.base.ref, open: p.state === "open" };
  }

  /** Close without merging, as the user. The comment, if any, goes first. */
  async closePull(email: string, repo: string, number: number, comment?: string): Promise<void> {
    const token = await this.userToken(email);
    if (comment) {
      await this.call(`/repos/${repo}/issues/${number}/comments`, token, { method: "POST", body: JSON.stringify({ body: comment }) });
    }
    await this.call(`/repos/${repo}/pulls/${number}`, token, { method: "PATCH", body: JSON.stringify({ state: "closed" }) });
    this.invalidate("pulls:");
  }

  /** Merge one commit: GitHub refuses if the PR has changed. */
  async merge(email: string, repo: string, number: number, head: string): Promise<void> {
    await this.call(`/repos/${repo}/pulls/${number}/merge`, await this.userToken(email), {
      method: "PUT", body: JSON.stringify({ merge_method: "squash", sha: head }),
    });
    this.invalidate("pulls:");
  }
}

export interface PullInfo { author: string; fork: boolean; head: string; base: string; open: boolean }

/** Not from a fork: pushing its branch took write access. */
const inRepo = (p: PullJson, repo: string): boolean => p.head.repo?.full_name.toLowerCase() === repo.toLowerCase();

export const notTrusted = (repo: string, number: number): CommandError =>
  new CommandError(`${repo}#${number} wasn't opened by a trusted author; open your own issue instead`, 403);

interface RepoJson { full_name: string; private: boolean; description: string | null; archived?: boolean }
interface IssueJson { number: number; title: string; user: { login: string } | null; labels: (string | { name?: string })[]; pull_request?: unknown }
interface PullJson {
  number: number; title: string; html_url: string; body?: string | null; created_at: string;
  state?: string; base: { ref: string; sha: string };
  head: { ref: string; sha: string; repo: { full_name: string } | null }; user: { login: string };
  additions?: number; deletions?: number; changed_files?: number;
}
