// The autonomous lab's tab (docs: autonomous-lab-plan.md). The lab runs in a
// VM this server can't reach. `bin/lab sync`, on the Mac, copies its status,
// run logs and GitHub activity to WB_HOME/lab every minute, and carries out
// the start/stop/limits requests this module leaves in WB_HOME/lab/requests. Nothing
// inside the lab can write here.
//
// The runs' logs and the GitHub activity were written by the lab's agents:
// they're trimmed, their links checked, and the UI shows them as untrusted.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LabActivity, LabAsk, LabLibraryFile, LabLimits, LabRequest, LabRun, LabService, LabView, LabWallHit, RunEvent } from "../shared/types.ts";
import { CommandError } from "./exec.ts";
import { parseStream, readJson } from "./state.ts";

export const RUN_NAME_RE = /^lab-(run|attach|probe)-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/;
const REQUEST_ID_RE = /^[0-9a-f]{16}$/;
const STALE_MS = 3 * 60_000;
const ANSWER_WITHIN_MS = 5 * 60_000;
const KEEP_REQUESTS = 30;
const ACTIONS: LabRequest["action"][] = ["start", "stop", "limits"];
const ASK_KINDS: LabAsk["kind"][] = ["weekend-summary", "user-blocker", "user-test"];
const MAX_LOG_BYTES = 5 * 1024 * 1024;

export interface LabDeps {
  wbHome: string;
  dataDir: string;
  audit: (action: string, target: string, detail?: string) => void;
  /** Where lab services are shown: https://lab-<name>.<domain>. */
  domain?: string;
  now?: () => number;
}

interface Status {
  version?: number; vm?: string; synced?: string; stopped?: boolean; gateway?: string;
  locked?: boolean; at_ceiling_recently?: boolean; ceiling?: string; max_runs?: number;
  night?: boolean; waiting?: string | null; ceiling_until?: string | null;
  limits?: { weekly_share?: number | null; five_hour?: number; seven_day?: number;
    night_five_hour?: number | null; night_hours?: string | null } | null;
  pace?: { active?: boolean; share?: number | null; used?: number; allowed?: number | null; week_resets?: number | null } | null;
  usage?: { ts?: string; readable?: boolean; windows?: Record<string, number> } | null;
  runs?: { name?: string; state?: string; model?: unknown; tier?: unknown; issue?: unknown; summary?: Record<string, unknown> }[];
  model?: unknown;
  tiers?: Record<string, unknown> | null;
  next?: { tier?: unknown; issue?: unknown; from?: unknown } | null;
  walls?: Record<string, unknown>[];
  services?: Record<string, unknown>[];
  library?: Record<string, unknown>[];
  leaks?: { enabled?: boolean; last?: string; hits?: Record<string, unknown>[]; errors?: unknown[] } | null;
  github_error?: string;
  scan_error?: string;
}

const str = (v: unknown, max = 300): string | undefined =>
  typeof v === "string" && v ? v.slice(0, max) : undefined;
const tierName = (v: unknown): string | undefined =>
  typeof v === "string" && /^[a-z][a-z0-9-]{0,19}$/.test(v) ? v : undefined;
const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

/** "five_hour=0.5,seven_day=0.75" */
export function parseCeiling(text: unknown): LabView["ceiling"] {
  if (typeof text !== "string") return undefined;
  const m = Object.fromEntries(text.split(",").map((p) => p.trim().split("=")).map(([k, v]) => [k, Number(v)]));
  return Number.isFinite(m.five_hour) && Number.isFinite(m.seven_day)
    ? { five_hour: m.five_hour, seven_day: m.seven_day } : undefined;
}

export function runStarted(name: string): string | undefined {
  const m = RUN_NAME_RE.exec(name);
  return m ? `${m[2]}-${m[3]}-${m[4]}T${m[5]}:${m[6]}:${m[7]}Z` : undefined;
}

export class Lab {
  private d: LabDeps;
  private now: () => number;

  constructor(deps: LabDeps) {
    this.d = deps;
    this.now = deps.now ?? Date.now;
  }

  private get dir() { return join(this.d.wbHome, "lab"); }
  private get domain() { return this.d.domain ?? "boopernet.dev"; }

  /** Links into the lab's own org on GitHub, and nothing else. */
  private githubUrl(v: unknown, org: string | undefined): string | undefined {
    const u = str(v, 400);
    return u && org && u.toLowerCase().startsWith(`https://github.com/${org.toLowerCase()}/`) && !/[\s"'<>]/.test(u)
      ? u : undefined;
  }

  /** https://lab-<name>.<domain>, nothing more (no path, port or credentials). */
  private serviceUrl(v: unknown): string | undefined {
    const u = str(v, 200);
    if (!u) return undefined;
    let url: URL;
    try { url = new URL(u); } catch { return undefined; }
    const [label, ...rest] = url.hostname.split(".");
    const ok = url.protocol === "https:" && !url.port && !url.username && !url.password
      && url.pathname === "/" && !url.search && !url.hash
      && /^lab-[a-z][a-z0-9-]{0,19}$/.test(label ?? "") && rest.join(".") === this.domain.toLowerCase()
      && /^https:\/\/lab-[a-z0-9-]+\.[a-z0-9.-]+\/?$/.test(u);
    return ok ? u : undefined;
  }

  view(): LabView {
    const s = readJson<Status | undefined>(join(this.dir, "status.json"), undefined);
    const gh = readJson<{ org?: string; items?: Record<string, unknown>[]; repos?: Record<string, unknown>[];
      asks?: Record<string, unknown>[] } | undefined>(
      join(this.dir, "github.json"), undefined);
    const errors: string[] = [];
    if (!s || s.version !== 1) {
      return { stale: true, vm: "unknown", state: "unknown", runs: [], walls: [], services: [], library: [], activity: [], asks: [],
        repos: [], requests: this.requests(),
        errors: ["No lab status yet. On the Mac, run `bin/lab sync --install` in workbench/."] };
    }
    const synced = str(s.synced, 40);
    const stale = !synced || this.now() - Date.parse(synced) > STALE_MS;
    if (stale) errors.push("The lab's status is out of date: is `bin/lab sync` running on the Mac?");
    if (s.github_error) errors.push(`GitHub activity: ${s.github_error.slice(0, 200)}`);
    if (s.scan_error) errors.push(`Leak scanner: ${s.scan_error.slice(0, 200)}`);
    for (const e of (s.leaks?.errors ?? []).slice(0, 5)) {
      const t = str(e, 200);
      if (t) errors.push(`Leak scanner: ${t}`);
    }
    const vm = str(s.vm, 40) ?? "unknown";
    const state: LabView["state"] = vm !== "Running" ? "vm-down" : s.locked ? "locked"
      : s.stopped ? "stopped" : s.at_ceiling_recently ? "ceiling"
      : s.waiting === "off-hours" ? "off-hours" : s.waiting === "pace" ? "pace"
      : s.waiting === "idle" ? "idle" : "running";
    const org = str(gh?.org, 60);
    const runs: LabRun[] = (s.runs ?? []).flatMap((r) => {
      const name = str(r.name, 60);
      if (!name || !RUN_NAME_RE.test(name)) return [];
      const sm = r.summary ?? {};
      return [{
        name, state: r.state === "running" ? "running" as const : "finished" as const, started: runStarted(name),
        model: str(r.model, 80) ?? str(sm.model, 80), tier: tierName(r.tier), issue: this.githubUrl(r.issue, org),
        summary: { result: str(sm.result, 4000), ok: typeof sm.ok === "boolean" ? sm.ok : undefined,
          durationMs: num(sm.duration_ms), turns: num(sm.turns), quota: sm.quota === true },
      }];
    }).sort((a, b) => b.name.localeCompare(a.name));
    const walls: LabWallHit[] = (s.walls ?? []).flatMap((w) => {
      const ts = str(w.ts, 40), host = str(w.host, 200);
      return ts && host ? [{ ts, host, path: str(w.path), why: str(w.why, 40), reason: str(w.reason), method: str(w.method, 10) }] : [];
    }).reverse();
    const services: LabService[] = (s.services ?? []).flatMap((x) => {
      const name = str(x.name, 100);
      return name ? [{ name, image: str(x.image, 200) ?? "", state: str(x.state, 20) ?? "", status: str(x.status, 100) ?? "",
        url: this.serviceUrl(x.url) }] : [];
    });
    const activity: LabActivity[] = (gh?.items ?? []).flatMap((i) => {
      const url = this.githubUrl(i.url, org), title = str(i.title), updated = str(i.updated, 40), n = num(i.number);
      return url && title !== undefined && updated && n !== undefined ? [{
        kind: i.kind === "pr" ? "pr" as const : "issue" as const, repo: str(i.repo, 100) ?? "", number: n, title,
        state: str(i.state, 20) ?? "", merged: i.merged === true, user: str(i.user, 60), updated, url,
      }] : [];
    });
    const asks: LabAsk[] = (gh?.asks ?? []).flatMap((a) => {
      const url = this.githubUrl(a.url, org), title = str(a.title), n = num(a.number);
      const kind = ASK_KINDS.find((k) => k === a.kind);
      return url && title !== undefined && n !== undefined && kind ? [{
        kind, repo: str(a.repo, 100) ?? "", number: n, title, updated: str(a.updated, 40), url,
      }] : [];
    });
    const repos = (gh?.repos ?? []).flatMap((r) => {
      const url = this.githubUrl(r.url, org), name = str(r.name, 100);
      return url && name ? [{ name, url, updated: str(r.updated, 40) }] : [];
    });
    const library: LabLibraryFile[] = (s.library ?? []).flatMap((f) => {
      const name = str(f.name, 100);
      return name ? [{ name, title: str(f.title, 200), license: str(f.license, 60) ?? "", open: f.open === true,
        bytes: num(f.bytes) ?? 0 }] : [];
    });
    const leaks: LabView["leaks"] = s.leaks ? {
      enabled: s.leaks.enabled === true, last: str(s.leaks.last, 40),
      hits: (s.leaks.hits ?? []).flatMap((h) => {
        const url = this.githubUrl(h.url, org), repo = str(h.repo, 100), ref = str(h.ref, 40), n = num(h.matches);
        return url && repo && ref && n !== undefined ? [{ where: str(h.where, 40) ?? "", repo, ref,
          path: str(h.path, 300), matches: n, url, found: str(h.found, 40) }] : [];
      }).reverse(),
    } : undefined;
    const tiers = Object.fromEntries(Object.entries(s.tiers ?? {}).flatMap(([k, m]) => {
      const t = tierName(k), model = str(m, 80);
      return t && model ? [[t, model]] : [];
    }));
    const models = s.model !== undefined || Object.keys(tiers).length ? { default: str(s.model, 80), tiers } : undefined;
    const nextTier = tierName(s.next?.tier), nextIssue = this.githubUrl(s.next?.issue, org);
    const next = nextTier && nextIssue ? { tier: nextTier, issue: nextIssue, from: str(s.next?.from, 60) } : undefined;
    const w = s.usage?.windows ?? {};
    return {
      synced, stale, vm, state, gateway: str(s.gateway, 20), maxRuns: num(s.max_runs),
      ceiling: parseCeiling(s.ceiling), night: s.night === true, ceilingUntil: str(s.ceiling_until, 40),
      limits: s.limits && num(s.limits.five_hour) !== undefined && num(s.limits.seven_day) !== undefined ? {
        weeklyShare: num(s.limits.weekly_share), fiveHour: s.limits.five_hour!, sevenDay: s.limits.seven_day!,
        nightFiveHour: num(s.limits.night_five_hour), nightHours: str(s.limits.night_hours, 20),
      } : undefined,
      pace: s.pace && typeof s.pace.used === "number" ? {
        active: s.pace.active !== false, share: num(s.pace.share), used: s.pace.used, allowed: num(s.pace.allowed),
        weekResets: num(s.pace.week_resets) !== undefined ? new Date(s.pace.week_resets! * 1000).toISOString() : undefined,
      } : undefined,
      usage: s.usage ? { ts: str(s.usage.ts, 40), readable: s.usage.readable === true,
        five_hour: num(w.five_hour), seven_day: num(w.seven_day) } : undefined,
      runs, walls, services, library, models, next, leaks, org, activity, asks, repos, requests: this.requests(), errors,
    };
  }

  /** A run's log as events: copied from the lab by the sync, at most a minute old. */
  runEvents(name: string): { events: RunEvent[]; state: LabRun["state"] | "unknown"; summary?: LabRun["summary"] } {
    if (!RUN_NAME_RE.test(name)) throw new CommandError("no such run", 404);
    const path = join(this.dir, "runs", `${name}.jsonl`);
    if (!existsSync(path)) throw new CommandError("no such run (yet)", 404);
    const text = readFileSync(path, "utf8").slice(-MAX_LOG_BYTES);
    const run = this.view().runs.find((r) => r.name === name);
    return { events: parseStream(text.split("\n"), runStarted(name) ?? new Date(0).toISOString()), state: run?.state ?? "unknown",
      summary: run?.summary };
  }

  /** Ask the Mac to start or stop the lab. `bin/lab sync` carries it out within a minute. */
  request(action: "start" | "stop"): { id: string } {
    return this.leave(action, { action }, action === "stop" ? "asked to stop the lab" : "asked to start the lab");
  }

  /** Ask the Mac for new usage limits. It saves them in the lab's config, and the
   * gateway applies them without a restart. */
  setLimits(limits: Partial<Omit<LabLimits, "nightHours">>): { id: string } {
    const keys = { weeklyShare: "weekly_share", fiveHour: "five_hour", sevenDay: "seven_day", nightFiveHour: "night_five_hour" } as const;
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(limits)) {
      const key = keys[k as keyof typeof keys];
      if (v === undefined) continue;
      if (!key || typeof v !== "number" || !(v >= 0.05 && v <= 1)) throw new CommandError("Limits are from 5% to 100%", 400);
      out[key] = Math.round(v * 100) / 100;
    }
    if (!Object.keys(out).length) throw new CommandError("No limits to change", 400);
    const detail = Object.entries(out).map(([k, v]) => `${k}=${Math.round(v * 100)}%`).join(", ");
    return this.leave("limits", { action: "limits", limits: out }, "asked to change the lab's usage limits", detail);
  }

  private leave(action: LabRequest["action"], body: object, what: string, detail?: string): { id: string } {
    if (this.requests().some((r) => r.pending && r.action === action)) {
      throw new CommandError(action === "limits" ? "New limits were already asked for; wait for the answer"
        : `The lab was already asked to ${action}; wait for the answer`, 409);
    }
    const id = randomBytes(8).toString("hex");
    const dir = join(this.dir, "requests");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = join(dir, `.${id}.tmp`);
    writeFileSync(tmp, JSON.stringify(body), { mode: 0o600 });
    renameSync(tmp, join(dir, `${id}.json`));
    const logPath = join(this.d.dataDir, "lab-requests.json");
    const log = readJson<{ id: string; action: string; at: string }[]>(logPath, []);
    log.unshift({ id, action, at: new Date(this.now()).toISOString() });
    writeFileSync(logPath, JSON.stringify(log.slice(0, KEEP_REQUESTS)), { mode: 0o600 });
    this.d.audit(what, "lab", detail);
    return { id };
  }

  requests(): LabRequest[] {
    const log = readJson<{ id: string; action: string; at: string }[]>(join(this.d.dataDir, "lab-requests.json"), []);
    const inbox = join(this.dir, "requests");
    const queued = new Set(existsSync(inbox) ? readdirSync(inbox).map((f) => f.replace(/\.json$/, "")) : []);
    return log.filter((r) => REQUEST_ID_RE.test(r.id) && ACTIONS.includes(r.action as LabRequest["action"])).slice(0, 5).map((r) => {
      const res = readJson<{ id?: string; ok?: boolean; message?: string; at?: string } | undefined>(
        join(this.dir, "results", `${r.id}.json`), undefined);
      const result = res && res.id === r.id
        ? { ok: res.ok === true, message: String(res.message ?? "").slice(0, 400), at: String(res.at ?? "") } : undefined;
      const pending = !result && (queued.has(r.id) || this.now() - Date.parse(r.at) < ANSWER_WITHIN_MS);
      return { id: r.id, action: r.action as LabRequest["action"], at: r.at, pending, result };
    });
  }
}
