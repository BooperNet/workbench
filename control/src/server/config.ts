import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface GithubConfig {
  appId?: string;
  installationId?: string;
  /** PEM of the App's private key (a Podman secret in the container). */
  appKeyFile?: string;
  /** OAuth client of the same App, for acting as the user (reviews, merges). */
  clientId?: string;
  clientSecret?: string;
  /** The one GitHub login allowed to connect (the user). */
  allowedLogin?: string;
  /**
   * Lower-case logins whose issues are shown and used: the user, the App's bot,
   * and github.trusted_authors in config.json. Nobody else's are.
   */
  trustedAuthors?: string[];
  /** PEM of the merge bot's private key. Its App is in config.json. */
  mergeKeyFile?: string;
  /** PEM of the Dependabot merge bot's private key. Its App is in config.json. */
  depsKeyFile?: string;
  /** PEM of the review App's private key. Its App is in config.json (release_review). */
  reviewKeyFile?: string;
  /** Dev only: a token used in place of App and user tokens. */
  devToken?: string;
}

export interface Config {
  host: string;
  port: number;
  /** Exact origin the browser uses, e.g. https://workbench.boopernet.dev */
  publicOrigin: string;
  /** Extra origins allowed for API writes (the Vite dev server in dev). */
  devOrigins: string[];
  auth:
    | { mode: "access"; teamDomain: string; audience: string; allowedEmails: Set<string> }
    | { mode: "dev"; email: string };
  webRoot: string;
  /** Shared with bin/wb: config.json, rules.json, credentials.json, workbenches/. */
  wbHome: string;
  /** Control plane's own state (audit log, GitHub session) under wbHome. */
  dataDir: string;
  /** Command that runs bin/wb (python3 + path). */
  wbCommand: string[];
  podman: string;
  github: GithubConfig;
  /** ntfy server for push notifications (used only once they are turned on). */
  ntfyServer: string;
  /** The planner workbench's name (default "planner"). */
  plannerWorkbench?: string;
  /** Jobs' definitions (jobs/<name>/job.json and prompt.md). */
  jobsDir?: string;
}

export interface ReleaseReviewConfig { appId: string; installationId: string; owner: string }

/**
 * The release review, from config.json: {"release_review": {"app_id",
 * "installation_id", "owner"}}. Anything missing or unclear turns it off.
 */
export function parseReleaseReview(config: unknown): ReleaseReviewConfig | undefined {
  const r = (config as { release_review?: Record<string, unknown> } | null | undefined)?.release_review;
  if (!r || typeof r !== "object") return undefined;
  const appId = isId(r.app_id), installationId = isId(r.installation_id);
  const owner = typeof r.owner === "string" && /^[A-Za-z0-9-]+$/.test(r.owner) ? r.owner : undefined;
  return appId && installationId && owner ? { appId, installationId, owner } : undefined;
}

/** Like trusted_authors in bin/wb, plus the login that may connect. */
export function trustedAuthors(gh: { git_name?: unknown; trusted_authors?: unknown }, allowedLogin?: string): string[] {
  const listed = Array.isArray(gh.trusted_authors) ? gh.trusted_authors : [];
  // Only Apps can have "[bot]" in their login, so a person can't take it.
  const bot = String(gh.git_name ?? "").endsWith("[bot]") ? [gh.git_name] : [];
  return [...new Set([allowedLogin ?? "", ...listed, ...bot].map((a) => String(a).trim().toLowerCase()).filter(Boolean))];
}

export interface DependabotMerge { appId: string; installationId: string; login: string; repos: Record<string, string> }

export interface Automerge {
  appId: string; installationId: string; login: string; agent: string; repos: Record<string, string>;
  /** Merging Dependabot's patch and minor updates, with its own App. */
  dependabot?: DependabotMerge;
}

const isId = (v: unknown) => (/^[0-9]+$/.test(String(v ?? "")) ? String(v) : undefined);
const isBot = (v: unknown): v is string => typeof v === "string" && /^[a-z0-9-]+\[bot\]$/i.test(v);

/**
 * Dependabot merges: {"app_id", "installation_id", "login": "name[bot]",
 * "repos": ["Owner/name"]}. Every repository must also be in automerge.repos,
 * whose check it uses. Anything unclear turns only this part off.
 */
function parseDependabot(d: unknown, merge: Omit<Automerge, "dependabot">): DependabotMerge | undefined {
  if (!d || typeof d !== "object") return undefined;
  const x = d as Record<string, unknown>;
  const appId = isId(x.app_id), installationId = isId(x.installation_id);
  const logins = [merge.login, merge.agent, "dependabot[bot]"].map((l) => l.toLowerCase());
  if (!appId || !installationId || appId === merge.appId || !isBot(x.login) || logins.includes(x.login.toLowerCase())) return undefined;
  if (!Array.isArray(x.repos) || !x.repos.length) return undefined;
  const repos: Record<string, string> = {};
  for (const r of x.repos) {
    const key = typeof r === "string" ? r.toLowerCase() : "";
    if (!Object.hasOwn(merge.repos, key)) return undefined;
    repos[key] = merge.repos[key]!;
  }
  return { appId, installationId, login: x.login, repos };
}

/**
 * Automatic merging, from config.json. Anything missing or unclear turns it
 * off: {"automerge": {"app_id", "installation_id", "login": "name[bot]",
 * "repos": {"Owner/name": "required check"}, "dependabot": {...}}}
 */
export function parseAutomerge(config: unknown): Automerge | undefined {
  const c = config as { automerge?: Record<string, unknown>; github?: { git_name?: unknown } } | null | undefined;
  const a = c?.automerge;
  const agent = c?.github?.git_name;
  const id = isId, bot = isBot;
  if (!a || typeof a !== "object" || !a.repos || typeof a.repos !== "object" || Array.isArray(a.repos)) return undefined;
  const appId = id(a.app_id), installationId = id(a.installation_id);
  const entries = Object.entries(a.repos as Record<string, unknown>);
  if (!appId || !installationId || !bot(a.login) || !bot(agent) || a.login.toLowerCase() === agent.toLowerCase() || !entries.length
    || entries.some(([r, check]) => !/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(r) || typeof check !== "string" || !check.trim())) return undefined;
  const merge = { appId, installationId, login: a.login, agent, repos: Object.fromEntries(entries.map(([r, check]) => [r.toLowerCase(), check as string])) };
  const dependabot = parseDependabot(a.dependabot, merge);
  return dependabot ? { ...merge, dependabot } : merge;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name]?.trim();
  if (!v) throw new Error(`missing required env ${name}`);
  return v;
}

/** NAME, or the contents of the file at NAME_FILE (Podman secrets). */
function fromEnvOrFile(env: NodeJS.ProcessEnv, name: string, optional = false): string | undefined {
  const file = env[`${name}_FILE`]?.trim();
  if (file) {
    if (optional && !existsSync(file)) return undefined;
    return readFileSync(file, "utf8").trim();
  }
  const v = env[name]?.trim();
  if (!v && !optional) throw new Error(`missing required env ${name}`);
  return v || undefined;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const host = env.HOST ?? "0.0.0.0";
  const mode = env.AUTH_MODE ?? "access";

  let auth: Config["auth"];
  if (mode === "dev") {
    // Dev mode skips Cloudflare Access. Only allowed on loopback, so it can't
    // be enabled by accident in the container (which binds 0.0.0.0).
    if (host !== "127.0.0.1" && host !== "::1") throw new Error("AUTH_MODE=dev is only allowed with HOST=127.0.0.1");
    auth = { mode: "dev", email: env.DEV_EMAIL ?? "dev@localhost" };
  } else if (mode === "access") {
    const allowed = (fromEnvOrFile(env, "ALLOWED_EMAILS") ?? "")
      .split(/[\s,]+/).map((e) => e.trim().toLowerCase()).filter(Boolean);
    if (allowed.length === 0) throw new Error("ALLOWED_EMAILS is empty");
    auth = {
      mode: "access",
      teamDomain: required(env, "CF_ACCESS_TEAM_DOMAIN").replace(/^https?:\/\//, "").replace(/\/$/, ""),
      audience: fromEnvOrFile(env, "CF_ACCESS_AUD")!,
      allowedEmails: new Set(allowed),
    };
  } else {
    throw new Error(`unknown AUTH_MODE ${mode}`);
  }

  const wbHome = resolve(env.WB_HOME ?? join(homedir(), ".local/share/boopernet-workbench"));
  const wbCfgPath = join(wbHome, "config.json");
  const wbCfg = existsSync(wbCfgPath) ? JSON.parse(readFileSync(wbCfgPath, "utf8")) : {};
  const gh = wbCfg.github ?? {};
  const devToken = env.GITHUB_DEV_TOKEN?.trim() || undefined;
  if (devToken && auth.mode !== "dev") throw new Error("GITHUB_DEV_TOKEN is only allowed with AUTH_MODE=dev");

  const ntfyServer = env.NTFY_SERVER?.trim() || "https://ntfy.sh";
  if (new URL(ntfyServer).protocol !== "https:") throw new Error("NTFY_SERVER must be https");

  const allowedLogin = env.GITHUB_ALLOWED_LOGIN?.trim().toLowerCase() || undefined;
  const here = new URL(".", import.meta.url).pathname;
  return {
    host,
    port: Number(env.PORT ?? 8080),
    publicOrigin: required(env, "PUBLIC_ORIGIN").replace(/\/$/, ""),
    devOrigins: auth.mode === "dev" ? (env.DEV_ORIGINS ?? "http://127.0.0.1:5180").split(",").filter(Boolean) : [],
    auth,
    webRoot: resolve(env.WEB_ROOT ?? join(here, "../../dist/web")),
    wbHome,
    dataDir: join(wbHome, "control"),
    wbCommand: ["python3", resolve(env.WB_BIN ?? join(here, "../../../bin/wb"))],
    podman: env.PODMAN ?? "podman",
    ntfyServer,
    plannerWorkbench: env.PLANNER_WORKBENCH?.trim() || undefined,
    jobsDir: resolve(env.JOBS_DIR ?? join(here, "../../../jobs")),
    github: {
      appId: gh.app_id ? String(gh.app_id) : undefined,
      installationId: gh.installation_id ? String(gh.installation_id) : undefined,
      appKeyFile: env.GITHUB_APP_KEY_FILE?.trim() || undefined,
      clientId: env.GITHUB_CLIENT_ID?.trim() || undefined,
      clientSecret: fromEnvOrFile(env, "GITHUB_CLIENT_SECRET", true),
      allowedLogin,
      trustedAuthors: trustedAuthors(gh, allowedLogin),
      mergeKeyFile: env.MERGE_APP_KEY_FILE?.trim() || undefined,
      depsKeyFile: env.DEPS_APP_KEY_FILE?.trim() || undefined,
      reviewKeyFile: env.REVIEW_APP_KEY_FILE?.trim() || undefined,
      devToken,
    },
  };
}
