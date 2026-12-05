// Reads bin/wb's state ($WB_HOME) and container state into the API types in
// src/shared/types.ts. bin/wb stays the only writer of workbench state; the
// control plane owns rules.json (shared), audit.jsonl and its own session.
import { existsSync, openSync, readFileSync, readSync, readdirSync, statSync, closeSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type {
  Addition, AgentRequest, AuditEntry, Decision, EnvVariable, RequestState, Credential, EgressEntry, NetworkRule, RepoGrant, Run, RunEvent, RunStatus, Workbench, WorkbenchSpec,
} from "../shared/types.ts";
import { CommandError } from "./exec.ts";

export const LABEL = "dev.boopernet.workbench";
export const REQUEST_RE = /^rq-[0-9a-f]{8}$/;
export const NAME_RE = /^[a-z][a-z0-9-]{0,19}$/;
export const RUN_RE = /^[0-9]{8}-[0-9]{6}-[0-9a-f]{4}$/;

/** A path inside `root`. Anything that would leave it is refused. */
export function within(root: string, ...parts: string[]): string {
  const base = resolve(root);
  const path = resolve(base, ...parts);
  if (!path.startsWith(base + sep)) throw new CommandError("no such file", 404);
  return path;
}

export interface Container { name: string; workbench: string; state: string; created: number }

export function parseContainers(json: string): Container[] {
  const rows = JSON.parse(json || "[]") as { Names?: string[]; Labels?: Record<string, string>; State?: string; Created?: number }[];
  return rows.map((r) => ({
    name: r.Names?.[0] ?? "",
    workbench: r.Labels?.[LABEL] ?? "",
    state: r.State ?? "unknown",
    created: Number(r.Created ?? 0),
  }));
}

export function readJson<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return fallback;
  }
}

/** The last `bytes` of a file as lines (the first, partial one dropped). */
export function tailLines(path: string, bytes = 512 * 1024): string[] {
  if (!existsSync(path)) return [];
  const size = statSync(path).size;
  const start = Math.max(0, size - bytes);
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString("utf8").split("\n").filter(Boolean);
    return start > 0 ? lines.slice(1) : lines;
  } finally {
    closeSync(fd);
  }
}

/** One revision of a plan, as `propose_plan` stored it. */
export interface RawProposal {
  id: string;
  run: string;
  revision: number;
  ts: string;
  proposal: ProposalContent;
}

export interface ProposalContent {
  title: string;
  summary: string;
  /** estimateTokens: only in proposals made before estimates were removed. Never used. */
  issues: { key: string; title: string; body: string; repo: string; priority: "P0" | "P1" | "P2"; estimateTokens?: number; dependsOn: string[]; phase?: string;
    /** Ref of an existing issue this one edits (a refinement). Without it the issue is new. */
    replaces?: string }[];
  workbench: Partial<WorkbenchSpec>;
  needs: {
    credentials: { name: string; description: string; hosts: string[]; scope: string; delivery: "injected" | "exposed"; reason: string }[];
    hosts: { host: string; reason: string }[];
    manual: { text: string; reason: string }[];
    outside: { text: string; reason: string }[];
  };
  risks: string[];
  questions: string[];
}

interface RawWorkbench {
  name: string;
  mode: "run" | "rc";
  role?: "coder" | "planner" | "job";
  repos?: string[];
  grants?: RepoGrant[];
  credentials?: { name: string; envVar: string }[];
  variables?: EnvVariable[];
  allow?: string[];
  github?: "app" | "pat" | "none";
  log_only?: boolean;
  preview?: { port: number };
  created?: string;
  model?: string | null;
  /** The run thread whose run-only additions apply (its first round's id). */
  active_run?: string;
  additions?: RawAddition[];
}

type RawAddition = { id: string; expires?: string; run?: string } & (
  | { kind: "egress"; host: string }
  | { kind: "secret"; name: string; envVar: string }
  | { kind: "variable"; name: string; value: string }
  | { kind: "preview"; port: number }
  | { kind: "repo"; grant: RepoGrant });

/** A decision in requests.json (written by `wb decide` and `wb sweep`). */
interface RawDecision {
  state: RequestState;
  decidedAt?: string;
  approve?: boolean;
  narrowed?: string;
  expiry?: Decision["expiry"];
  note?: string;
  answer?: string;
  delivered?: boolean;
}

/** An agent request plus whether its run has been told the decision. */
export type TrackedRequest = AgentRequest & { delivered: boolean };

interface RawRun {
  id: string;
  workbench: string;
  container: string;
  started: string;
  status: string;
  kind?: "issue" | "prompt" | "resume" | "plan" | "job";
  prompt?: string;
  repo?: string;
  issue?: number;
  issue_title?: string;
  started_by?: "user" | "scheduler";
  resumes?: string;
  finished?: string;
  session_id?: string;
  model?: string;
  num_turns?: number;
  usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
  pr?: string;
  prs?: string[];
  detail?: string;
  message?: string;
  plan?: string;
}

const RUN_STATUSES: RunStatus[] = ["queued", "running", "pr-opened", "blocked", "failed", "done", "stopped"];

export function toRun(r: RawRun): Run {
  const status = (RUN_STATUSES as string[]).includes(r.status) ? (r.status as RunStatus) : "failed";
  return {
    id: r.id,
    workbench: r.workbench,
    repo: r.repo ?? "",
    issue: r.issue ?? undefined,
    issueTitle: r.issue_title || (r.issue ? `Issue #${r.issue}` : "Prompt"),
    prompt: r.prompt,
    kind: r.kind ?? "issue",
    resumes: r.resumes,
    status,
    startedBy: r.started_by ?? "user",
    started: r.started,
    finished: r.finished ? new Date(r.finished).toISOString() : undefined,
    sessionId: r.session_id,
    model: r.model,
    turns: r.num_turns,
    usage: r.usage && {
      inputTokens: r.usage.input_tokens ?? 0,
      outputTokens: r.usage.output_tokens ?? 0,
      cacheReadTokens: r.usage.cache_read_input_tokens ?? 0,
      cacheWriteTokens: r.usage.cache_creation_input_tokens ?? 0,
    },
    pr: r.pr,
    prs: r.prs?.length ? r.prs : r.pr ? [r.pr] : [],
    detail: status === "pr-opened" ? undefined : r.detail,
    planId: r.plan,
  };
}

/** One run from its rounds (oldest first). */
export function threadRun(rounds: RawRun[]): Run {
  const first = toRun(rounds[0]!);
  const runs = rounds.map(toRun);
  const last = runs[runs.length - 1]!;
  const sum = (f: (r: Run) => number | undefined) => runs.reduce((n, r) => n + (f(r) ?? 0), 0);
  return {
    ...first,
    status: last.status,
    finished: last.status === "running" ? undefined : last.finished,
    sessionId: last.sessionId ?? first.sessionId,
    model: last.model ?? first.model,
    turns: runs.some((r) => r.turns !== undefined) ? sum((r) => r.turns) : undefined,
    usage: runs.some((r) => r.usage) ? {
      inputTokens: sum((r) => r.usage?.inputTokens),
      outputTokens: sum((r) => r.usage?.outputTokens),
      cacheReadTokens: sum((r) => r.usage?.cacheReadTokens),
      cacheWriteTokens: sum((r) => r.usage?.cacheWriteTokens),
    } : undefined,
    pr: [...runs].reverse().find((r) => r.pr)?.pr,
    prs: [...new Set(runs.flatMap((r) => r.prs))],
    detail: last.detail,
    rounds: runs.length,
  };
}

export class StateReader {
  private wbHome: string;
  /** Interactive workbenches: whether a claude.ai login exists (the control plane checks it). */
  readonly logins = new Map<string, boolean>();
  constructor(wbHome: string) { this.wbHome = wbHome; }

  /** Names come from requests. They're checked here too, so no path can leave $WB_HOME. */
  private wbDir(name: string) {
    if (!NAME_RE.test(name)) throw new CommandError("no such workbench", 404);
    return within(join(this.wbHome, "workbenches"), name);
  }

  private runDir(name: string, id: string) {
    if (!RUN_RE.test(id)) throw new CommandError("no such run", 404);
    return within(this.wbDir(name), "runs", id);
  }

  workbenchNames(): string[] {
    const root = join(this.wbHome, "workbenches");
    if (!existsSync(root)) return [];
    return readdirSync(root).filter((n) => existsSync(join(root, n, "workbench.json"))).sort();
  }

  rawWorkbench(name: string): RawWorkbench | undefined {
    return readJson<RawWorkbench | undefined>(join(this.wbDir(name), "workbench.json"), undefined);
  }

  rawRuns(name: string): RawRun[] {
    const root = join(this.wbDir(name), "runs");
    if (!existsSync(root)) return [];
    return readdirSync(root).filter((id) => RUN_RE.test(id)).sort().reverse()
      .map((id) => readJson<RawRun | undefined>(join(this.runDir(name, id), "run.json"), undefined))
      .filter((r): r is RawRun => !!r);
  }

  /**
   * Runs grouped with their resumes, oldest round first; newest run first.
   * bin/wb keeps one record (and container) per round; the API shows one run.
   */
  threads(name: string): RawRun[][] {
    const raw = this.rawRuns(name);
    const byId = new Map(raw.map((r) => [r.id, r]));
    const rootOf = (r: RawRun): RawRun => {
      let x = r;
      const seen = new Set<string>();
      while (x.resumes && byId.has(x.resumes) && !seen.has(x.id)) { seen.add(x.id); x = byId.get(x.resumes)!; }
      return x;
    };
    const groups = new Map<string, RawRun[]>();
    for (const r of raw) {
      const root = rootOf(r).id;
      groups.set(root, [...(groups.get(root) ?? []), r]);
    }
    return [...groups.values()]
      .map((g) => g.sort((a, b) => a.id.localeCompare(b.id)))
      .sort((a, b) => b[0]!.id.localeCompare(a[0]!.id));
  }

  runs(name: string): Run[] {
    return this.threads(name).map(threadRun);
  }

  thread(name: string, id: string): RawRun[] | undefined {
    return this.threads(name).find((t) => t.some((r) => r.id === id));
  }

  rawRun(name: string, id: string): RawRun | undefined {
    if (!/^[0-9]{8}-[0-9]{6}-[0-9a-f]{4}$/.test(id)) return undefined;
    return readJson<RawRun | undefined>(join(this.runDir(name, id), "run.json"), undefined);
  }

  /** Plan proposals an agent stored, newest first. Of a run's revisions only the last. */
  proposals(name: string): RawProposal[] {
    const path = join(this.wbDir(name), "logs", "proposals.jsonl");
    if (!existsSync(path)) return [];
    const latest = new Map<string, RawProposal>();
    for (const line of readFileSync(path, "utf8").split("\n")) {
      let e: Partial<RawProposal> & { event?: string };
      try { e = JSON.parse(line); } catch { continue; }
      if (e?.event !== "proposal" || typeof e.id !== "string" || !/^pp-[0-9a-f]{8}$/.test(e.id)
        || !e.proposal || typeof e.proposal !== "object" || !Array.isArray(e.proposal.issues)) continue;
      latest.set(String(e.run), {
        id: e.id, run: String(e.run), revision: Number(e.revision) || 1, ts: String(e.ts ?? ""), proposal: e.proposal,
      });
    }
    return [...latest.values()].sort((a, b) => b.ts.localeCompare(a.ts));
  }

  /** A job run's result (submit_result), the run's last one. Undefined if it handed none in. */
  jobResult(name: string, run: string): unknown {
    const path = join(this.wbDir(name), "logs", "results.jsonl");
    if (!existsSync(path)) return undefined;
    let found: unknown;
    for (const line of readFileSync(path, "utf8").split("\n")) {
      let e: { event?: string; run?: unknown; id?: unknown; result?: unknown };
      try { e = JSON.parse(line); } catch { continue; }
      if (e?.event === "result" && String(e.run) === run && typeof e.id === "string" && /^jr-[0-9a-f]{8}$/.test(e.id)
        && e.result && typeof e.result === "object") found = e.result;
    }
    return found;
  }

  streamPath(name: string, id: string) { return join(this.runDir(name, id), "stream.jsonl"); }

  workbench(name: string, containers: Container[], runMemoryMb: number): Workbench | undefined {
    const w = this.rawWorkbench(name);
    if (!w) return undefined;
    const mine = containers.filter((c) => c.workbench === name);
    const gw = mine.find((c) => c.name === `wb-${name}-gw`);
    const gateway: Workbench["gateway"] = !gw ? "missing" : gw.state === "running" ? "running" : "stopped";
    const threads = this.threads(name);
    const runningThread = threads.find((t) => {
      const last = t[t.length - 1]!;
      return last.status === "running" && mine.some((c) => c.name === last.container && c.state === "running");
    });
    const running = runningThread && threadRun(runningThread);
    const latest = threads[0] && threadRun(threads[0]);
    let state: Workbench["state"] = "idle";
    const rc = w.mode === "rc" ? mine.find((c) => c.name === `wb-${name}-rc`) : undefined;
    if (gateway !== "running" || (w.mode === "rc" && rc?.state !== "running")) state = "stopped";
    else if (running) state = "running";
    else if (latest?.status === "blocked") state = "blocked";
    const grants = w.grants ?? [];
    const now = Date.now();
    const added = (w.additions ?? []).filter((a) =>
      (!a.expires || Date.parse(a.expires) > now) && (!a.run || a.run === w.active_run));
    const meta = (a: RawAddition) => ({ requestId: a.id, expires: a.expires, untilRun: a.run });
    const allow: Workbench["allow"] = (w.allow ?? []).map((host) => ({ host, addedBy: "user" as const }));
    const credentials: Workbench["credentials"] = (w.credentials ?? []).map((c) => ({ ...c, addedBy: "user" as const }));
    for (const a of added) {
      if (a.kind === "egress" && !allow.some((x) => x.host === a.host)) {
        allow.push({ host: a.host, addedBy: "request", ...meta(a) });
      } else if (a.kind === "secret" && !credentials.some((x) => x.name === a.name || x.envVar === a.envVar)) {
        credentials.push({ name: a.name, envVar: a.envVar, addedBy: "request", ...meta(a) });
      }
    }
    const additions: Addition[] = added.map((a) => ({
      ...meta(a), kind: a.kind,
      what: a.kind === "egress" ? a.host : a.kind === "secret" ? `${a.envVar} (${a.name})` : a.kind === "variable" ? `${a.name}=${a.value}`
        : a.kind === "preview" ? `preview of port ${a.port}` : `${a.grant.repo} (${a.grant.contents})`,
    }));
    // As in wb: the setting wins, otherwise the newest approval.
    const url = this.previewUrl(name);
    const approved = [...added].reverse().find((a) => a.kind === "preview");
    const preview: Workbench["preview"] = w.preview ? { port: w.preview.port, url, addedBy: "user" }
      : approved?.kind === "preview" ? { port: approved.port, url, addedBy: "request", ...meta(approved) } : undefined;
    return {
      name: w.name,
      mode: w.mode === "rc" ? "interactive" : "headless",
      role: w.role === "planner" || w.role === "job" ? w.role : "coder",
      state,
      repos: grants.map((g) => g.repo),
      grants,
      credentials,
      variables: w.variables ?? [],
      github: w.github ?? "none",
      allow,
      additions,
      logOnly: !!w.log_only,
      ...(preview ? { preview } : {}),
      ...(w.model ? { model: w.model } : {}),
      gateway,
      memoryMb: w.mode === "rc" ? 1536 : runMemoryMb,
      ...(w.mode === "rc" ? { loggedIn: this.logins.get(name) ?? false } : {}),
      created: w.created ?? "",
      currentRunId: running?.id,
    };
  }

  /** Agents' requests (written by the gateway) with the user's decisions (wb). */
  /**
   * When the gateway's kill switch locked the workbench, or undefined. The
   * file existing is the lock, so one that can't be read still counts.
   */
  lockedAt(name: string): string | undefined {
    const path = join(this.wbDir(name), "logs", "lockdown.json");
    if (!existsSync(path)) return undefined;
    try {
      return String((JSON.parse(readFileSync(path, "utf8")) as { at?: unknown }).at ?? "unknown");
    } catch {
      return "unknown";
    }
  }

  requests(name: string): TrackedRequest[] {
    const path = join(this.wbDir(name), "logs", "requests.jsonl");
    if (!existsSync(path)) return [];
    const decided = readJson<Record<string, RawDecision>>(join(this.wbDir(name), "requests.json"), {});
    const creds = readJson<{ credentials?: Record<string, { hosts?: string[] }> }>(
      join(this.wbHome, "credentials.json"), {}).credentials ?? {};
    const rows: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (!line) continue;
      let e: Record<string, unknown>;
      try { e = JSON.parse(line); } catch { continue; }
      if (!e || !REQUEST_RE.test(String(e.id))) continue;
      if (e.event === "seen") seen.add(String(e.id));
      else if (e.event === "request") rows.push(e);
    }
    return rows.flatMap((e): TrackedRequest[] => {
      const id = String(e.id);
      const d = Object.hasOwn(decided, id) ? decided[id] : undefined;
      const state = d?.state ?? "pending";
      const base = {
        id, workbench: name, runId: typeof e.run === "string" ? e.run : undefined, created: String(e.ts),
        state, reason: String(e.reason ?? ""), decidedAt: d?.decidedAt,
        decision: d?.approve === undefined ? undefined : { approve: d.approve, narrowed: d.narrowed, expiry: d.expiry, note: d.note, answer: d.answer },
        // As in wb: the agent knows what check_requests told it, unless the
        // access only arrives with the next round.
        delivered: !!d?.delivered || (seen.has(id) && (state !== "approved" || e.kind === "egress" || e.kind === "variable" || e.kind === "preview")),
      };
      if (e.kind === "egress") return [{ ...base, kind: "egress", domain: String(e.domain) }];
      if (e.kind === "secret") {
        // The hosts are the stored credential's, never the agent's claim.
        const cred = String(e.name);
        const hosts = Object.hasOwn(creds, cred) ? creds[cred]!.hosts ?? [] : [];
        return [{ ...base, kind: "secret", name: cred, scope: String(e.scope ?? ""), hosts }];
      }
      if (e.kind === "variable") {
        return [{ ...base, kind: "variable", name: String(e.name), suggested: typeof e.suggested === "string" ? e.suggested : undefined }];
      }
      if (e.kind === "question") {
        return [{ ...base, kind: "question", question: String(e.question), options: Array.isArray(e.options) ? e.options.map(String) : [] }];
      }
      if (e.kind === "repo") {
        return [{ ...base, kind: "repo", repo: String(e.repo), permission: e.permission === "write" ? "write" : "read" }];
      }
      if (e.kind === "preview" && Number.isInteger(e.port)) {
        return [{ ...base, kind: "preview", port: Number(e.port) }];
      }
      return [];
    });
  }

  hasAdditions(name: string): boolean {
    return (this.rawWorkbench(name)?.additions ?? []).length > 0;
  }

  /** Agents' status reports for one run thread. */
  statusEvents(name: string, run: string): RunEvent[] {
    return tailLines(join(this.wbDir(name), "logs", "status.jsonl")).flatMap((l): RunEvent[] => {
      try {
        const e = JSON.parse(l) as Record<string, unknown>;
        return e.run === run ? [{ t: String(e.ts), type: "status", state: String(e.state), summary: String(e.summary) }] : [];
      } catch { return []; }
    });
  }

  egress(name: string, limit = 300): EgressEntry[] {
    const out: EgressEntry[] = [];
    for (const line of tailLines(join(this.wbDir(name), "logs", "egress.jsonl"))) {
      try {
        const e = JSON.parse(line) as Record<string, unknown>;
        if (e.event !== "connect" && e.event !== "request") continue;
        const action = String(e.action ?? "");
        if (!["passthrough", "intercept", "inject", "allow", "deny"].includes(action)) continue;
        // Connections that were then decrypted show up again per request.
        if (e.event === "connect" && action === "intercept") continue;
        out.push({
          ts: String(e.ts), workbench: name, action: action as EgressEntry["action"],
          method: e.method ? String(e.method) : undefined, host: String(e.host ?? ""),
          path: e.path ? String(e.path) : undefined,
          why: e.why ? String(e.why) + (e.rule && typeof e.rule === "object" && (e.rule as { why?: string }).why ? `: ${(e.rule as { why: string }).why}` : "") : undefined,
          secret: e.secret ? String(e.secret) : undefined,
        });
      } catch { /* skip */ }
    }
    return out.reverse().slice(0, limit);
  }

  /** When agents may have written to a repo's issues, from the gateway's log. */
  issueWrites(name: string): { at: number; repo?: string; number?: number }[] {
    return tailLines(join(this.wbDir(name), "logs", "egress.jsonl")).flatMap((l) => {
      let e: Record<string, unknown>;
      try { e = JSON.parse(l); } catch { return []; }
      if (e.event !== "request" || e.action !== "inject" || e.secret !== "github") return [];
      const path = String(e.path ?? "");
      const rest = /^\/repos\/([^/]+\/[^/]+)\/issues(?:\/(\d+))?$/.exec(path);
      if (!(path === "/graphql" || (rest && (e.method === "POST" || e.method === "PATCH")))) return [];
      const repo = rest?.[1] ?? (typeof e.repo === "string" ? e.repo : undefined);
      return [{ at: Date.parse(String(e.ts)), repo: repo?.toLowerCase(), number: rest?.[2] ? Number(rest[2]) : undefined }];
    });
  }

  rules(defaultBase: string[]): NetworkRule[] {
    const path = join(this.wbHome, "rules.json");
    const raw = readJson<{ rules?: NetworkRule[] } | undefined>(path, undefined);
    if (raw?.rules) return raw.rules;
    return defaultBase.map((host) => ({ host, tier: "base", source: "default", created: "" }));
  }

  credentials(workbenches: Workbench[]): Credential[] {
    const raw = readJson<{ credentials?: Record<string, Omit<Credential, "name" | "usedBy">> }>(
      join(this.wbHome, "credentials.json"), {}).credentials ?? {};
    return Object.entries(raw).map(([name, c]) => ({
      name,
      description: c.description ?? "",
      envVar: c.envVar,
      delivery: c.delivery,
      hosts: c.hosts ?? [],
      header: c.header,
      scope: c.scope ?? "",
      created: c.created,
      rotated: c.rotated,
      usedBy: workbenches.filter((w) => w.credentials.some((b) => b.name === name)).map((w) => w.name),
    }));
  }

  /** https://pv-<name>.<domain>, the domain from wb's config (as in wb). */
  previewUrl(name: string): string {
    const domain = readJson<{ preview?: { domain?: string } }>(join(this.wbHome, "config.json"), {}).preview?.domain ?? "boopernet.dev";
    return `https://pv-${name}.${domain}`.toLowerCase();
  }

  baseFromConfig(): string[] {
    return readJson<{ base_allow?: string[] }>(join(this.wbHome, "config.json"), {}).base_allow ?? [];
  }
}

// --- Run events -------------------------------------------------------------

const MAX_TEXT = 4000;

/** Claude's stream-json (plus run-issue.sh's {"type":"workbench"} lines) as RunEvents. */
export function parseStream(lines: string[], fallbackTs: string): RunEvent[] {
  const events: RunEvent[] = [];
  let t = fallbackTs;
  for (const line of lines) {
    if (!line.startsWith("{")) continue;
    let ev: Record<string, unknown>;
    try { ev = JSON.parse(line); } catch { continue; }
    if (typeof ev.ts === "string") t = ev.ts;
    const type = ev.type;
    if (type === "workbench") {
      events.push({ t, type: "workbench", msg: String(ev.msg ?? "") });
    } else if (type === "system" && ev.subtype === "init") {
      events.push({ t, type: "workbench", msg: `session ${String(ev.session_id ?? "")} · ${String(ev.model ?? "")}` });
    } else if (type === "assistant") {
      const content = ((ev.message as { content?: unknown[] })?.content ?? []) as Record<string, unknown>[];
      for (const b of content) {
        if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
          events.push({ t, type: "text", text: b.text.trim().slice(0, MAX_TEXT) });
        } else if (b.type === "tool_use") {
          const input = (b.input ?? {}) as Record<string, unknown>;
          const arg = input.command ?? input.file_path ?? input.pattern ?? input.url ?? input.description ?? "";
          events.push({ t, type: "tool", name: String(b.name ?? "tool"), arg: String(arg).slice(0, 300) });
        }
      }
    } else if (type === "user") {
      const content = ((ev.message as { content?: unknown[] })?.content ?? []) as Record<string, unknown>[];
      for (const b of content) {
        if (b.type !== "tool_result") continue;
        const c = b.content;
        const text = typeof c === "string" ? c
          : Array.isArray(c) ? c.map((x) => (x as { text?: string }).text ?? "").join(" ") : "";
        events.push({ t, type: "tool_result", ok: !b.is_error, summary: text.replace(/\s+/g, " ").trim().slice(0, 200) });
      }
    } else if (type === "result") {
      const text = String(ev.result ?? "");
      const m = [...text.matchAll(/^(PR|DONE|BLOCKED|FAILED):\s*(.+)$/gm)].pop();
      const status: RunStatus = ev.is_error || ev.subtype !== "success" ? "failed"
        : m ? ({ PR: "pr-opened", DONE: "done", BLOCKED: "blocked", FAILED: "failed" } as const)[m[1] as "PR" | "DONE" | "BLOCKED" | "FAILED"] : "done";
      events.push({ t, type: "result", status, text: text.slice(-MAX_TEXT) });
    }
  }
  return events;
}

/** Gateway denials and injections during a run, as run events. */
export function gatewayEvents(egress: EgressEntry[], from: string, to?: string): RunEvent[] {
  const a = Date.parse(from), b = to ? Date.parse(to) : Infinity;
  return egress
    .filter((e) => (e.action === "deny" || e.action === "inject") && Date.parse(e.ts) >= a - 1000 && Date.parse(e.ts) <= b + 1000)
    .map((e) => ({ t: e.ts, type: "gateway" as const, action: e.action as "deny" | "inject", host: e.host, path: e.path, why: e.why }))
    .reverse();
}

export function readAudit(dataDir: string, limit = 500): AuditEntry[] {
  return tailLines(join(dataDir, "audit.jsonl")).flatMap((l) => {
    try { return [JSON.parse(l) as AuditEntry]; } catch { return []; }
  }).reverse().slice(0, limit);
}
