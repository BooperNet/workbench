// Reads bin/wb's state ($WB_HOME) and container state into the API types in
// src/shared/types.ts. bin/wb stays the only writer of workbench state; the
// control plane owns rules.json (shared), audit.jsonl and its own session.
import { existsSync, openSync, readFileSync, readSync, readdirSync, statSync, closeSync } from "node:fs";
import { join } from "node:path";
import type {
  AuditEntry, Credential, EgressEntry, NetworkRule, RepoGrant, Run, RunEvent, RunStatus, Workbench,
} from "../shared/types.ts";

export const LABEL = "dev.boopernet.workbench";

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

interface RawWorkbench {
  name: string;
  mode: "run" | "rc";
  repos?: string[];
  grants?: RepoGrant[];
  credentials?: { name: string; envVar: string }[];
  allow?: string[];
  github?: "app" | "pat" | "none";
  log_only?: boolean;
  created?: string;
  model?: string | null;
}

interface RawRun {
  id: string;
  workbench: string;
  container: string;
  started: string;
  status: string;
  kind?: "issue" | "prompt" | "resume";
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
  detail?: string;
  message?: string;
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
    detail: status === "pr-opened" ? undefined : r.detail,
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
    detail: last.detail,
    rounds: runs.length,
  };
}

export class StateReader {
  private wbHome: string;
  constructor(wbHome: string) { this.wbHome = wbHome; }

  private wbDir(name: string) { return join(this.wbHome, "workbenches", name); }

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
    return readdirSync(root).sort().reverse()
      .map((id) => readJson<RawRun | undefined>(join(root, id, "run.json"), undefined))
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
    return readJson<RawRun | undefined>(join(this.wbDir(name), "runs", id, "run.json"), undefined);
  }

  streamPath(name: string, id: string) { return join(this.wbDir(name), "runs", id, "stream.jsonl"); }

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
    if (gateway !== "running") state = "stopped";
    else if (running) state = "running";
    else if (latest?.status === "blocked") state = "blocked";
    const grants = w.grants ?? [];
    return {
      name: w.name,
      mode: w.mode === "rc" ? "interactive" : "headless",
      state,
      repos: grants.map((g) => g.repo),
      grants,
      credentials: (w.credentials ?? []).map((c) => ({ ...c, addedBy: "user" as const })),
      github: w.github ?? "none",
      allow: (w.allow ?? []).map((host) => ({ host, addedBy: "user" as const })),
      logOnly: !!w.log_only,
      gateway,
      memoryMb: w.mode === "rc" ? 1536 : runMemoryMb,
      created: w.created ?? "",
      currentRunId: running?.id,
    };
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
