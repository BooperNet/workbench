// In-memory store for the mockup. Actions mutate mock state and append audit
// entries the way the control plane would; screens subscribe with useStore.
// Phase 3 replaces this with API calls and server-sent updates.
import { useRef, useSyncExternalStore } from "react";
import type {
  AgentRequest, AllowEntry, AuditEntry, Credential, CredentialBinding, Decision, NetworkRule, Deployment, EgressEntry, Plan, PullRequest,
  RepoGrant, Run, RunEvent, UsageReading, Workbench, WorkbenchMode, GithubAuth,
} from "../shared/types";
import { summary } from "./grants";
import * as mock from "./mock";

export interface State {
  workbenches: Workbench[];
  runs: Run[];
  runEvents: Record<string, RunEvent[]>;
  requests: AgentRequest[];
  pulls: PullRequest[];
  deployments: Deployment[];
  plans: Plan[];
  usage: UsageReading;
  egress: EgressEntry[];
  audit: AuditEntry[];
  credentials: Credential[];
  rules: NetworkRule[];
  toast?: { id: number; text: string };
}

const clone = <T,>(v: T): T => structuredClone(v);

export function initialState(): State {
  return {
    workbenches: clone(mock.workbenches),
    runs: clone(mock.runs),
    runEvents: clone(mock.runEvents),
    requests: clone(mock.requests),
    pulls: clone(mock.pulls),
    deployments: clone(mock.deployments),
    plans: clone(mock.plans),
    usage: clone(mock.usage),
    egress: clone(mock.egress),
    audit: clone(mock.audit),
    credentials: clone(mock.CREDENTIALS),
    rules: clone(mock.NETWORK_RULES),
  };
}

/** Add a host to the library if no rule covers it yet. */
function ensureRule(s: State, host: string, source: NetworkRule["source"]): State {
  if (s.rules.some((r) => r.host === host)) return s;
  return { ...s, rules: [...s.rules, { host, tier: "library", source, created: nowIso() }] };
}

let state: State = initialState();
const listeners = new Set<() => void>();

function set(next: State): void {
  state = next;
  listeners.forEach((l) => l());
}

export function getState(): State {
  return state;
}

export function resetState(): void {
  set(initialState());
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => { listeners.delete(l); };
}

/**
 * Subscribe to a slice of state. Selectors may build new arrays; the result
 * is cached per (state, selector) so useSyncExternalStore sees a stable value.
 */
export function useStore<T>(select: (s: State) => T): T {
  const cache = useRef<{ s: State; f: (s: State) => T; v: T } | null>(null);
  const get = () => {
    const c = cache.current;
    if (c && c.s === state && c.f === select) return c.v;
    const v = select(state);
    cache.current = { s: state, f: select, v };
    return v;
  };
  return useSyncExternalStore(subscribe, get);
}

const nowIso = () => new Date().toISOString();
let toastSeq = 0;

function withAudit(s: State, actor: string, action: string, target: string, detail?: string): State {
  return { ...s, audit: [{ ts: nowIso(), actor, action, target, detail }, ...s.audit] };
}

function toast(s: State, text: string): State {
  return { ...s, toast: { id: ++toastSeq, text } };
}

export const EXPIRY_LABEL: Record<NonNullable<Decision["expiry"]>, string> = {
  run: "until this run ends", "1h": "for 1 hour", "24h": "for 24 hours", "7d": "for 7 days",
  never: "permanently",
};

function expiryIso(e: Decision["expiry"]): string | undefined {
  const h = { run: 2, "1h": 1, "24h": 24, "7d": 168, never: undefined }[e ?? "never"];
  return h === undefined ? undefined : new Date(Date.now() + h * 3_600_000).toISOString();
}

export function requestTarget(r: AgentRequest): string {
  switch (r.kind) {
    case "egress": return r.domain;
    case "secret": return `${r.name} (${r.scope})`;
    case "repo": return `${r.repo} (${r.permission})`;
  }
}

/** Approve, deny, or approve with changes. Pure, so it can be unit tested. */
export function applyDecision(s: State, id: string, d: Decision): State {
  const req = s.requests.find((r) => r.id === id);
  if (!req || req.state !== "pending") return s;
  const decided: AgentRequest = { ...req, state: d.approve ? "approved" : "denied", decidedAt: nowIso(), decision: d };
  let next: State = { ...s, requests: s.requests.map((r) => (r.id === id ? decided : r)) };
  const value = d.narrowed ?? (req.kind === "egress" ? req.domain : req.kind === "repo" ? req.permission : req.scope);
  if (d.approve && req.kind === "egress") {
    const entry: AllowEntry = { host: value, addedBy: "request", requestId: id, expires: expiryIso(d.expiry) };
    next = {
      ...next,
      workbenches: next.workbenches.map((w) =>
        w.name === req.workbench ? { ...w, allow: [...w.allow.filter((a) => a.host !== value), entry] } : w),
    };
    next = ensureRule(next, value, "approved request");
  }
  if (d.approve && req.kind === "secret") {
    const cred = next.credentials.find((c) => c.name === req.name);
    const binding: CredentialBinding = {
      name: req.name, envVar: cred?.envVar ?? req.name.toUpperCase().replace(/-/g, "_"),
      addedBy: "request", requestId: id, expires: expiryIso(d.expiry),
    };
    next = {
      ...next,
      workbenches: next.workbenches.map((w) =>
        w.name === req.workbench ? { ...w, credentials: [...w.credentials.filter((c) => c.name !== req.name), binding] } : w),
    };
  }
  if (d.approve && req.kind === "repo") {
    next = {
      ...next,
      workbenches: next.workbenches.map((w) =>
        w.name === req.workbench && !w.repos.includes(req.repo) ? { ...w, repos: [...w.repos, req.repo] } : w),
    };
  }
  const verb = d.approve ? (d.narrowed ? "approved with changes" : "approved") : "denied";
  const what = req.kind === "egress" ? value : req.kind === "repo" ? `${req.repo} (${value})` : `${req.name} (${value})`;
  next = withAudit(next, "you", `${verb} ${req.kind}`, `${what} for ${req.workbench}`,
    d.approve ? `expires ${EXPIRY_LABEL[d.expiry ?? "never"]}` : d.note);
  return toast(next, `${d.approve ? "Approved" : "Denied"}: ${what}`);
}

export const actions = {
  decide(id: string, d: Decision) {
    set(applyDecision(state, id, d));
  },

  reviewPr(repo: string, number: number, kind: "approve" | "merge" | "send-back", comment?: string) {
    const pr = state.pulls.find((p) => p.repo === repo && p.number === number);
    if (!pr) return;
    const reviewState = kind === "merge" ? "merged" : kind === "approve" ? "approved" : "changes-requested";
    let next: State = {
      ...state,
      pulls: state.pulls.map((p) => (p === pr ? { ...p, reviewState } : p)),
    };
    const label = { approve: "approved PR", merge: "merged PR", "send-back": "requested changes on PR" }[kind];
    next = withAudit(next, "you", label, `${repo.split("/")[1]}#${number}`, comment);
    if (kind === "send-back" && pr.workbench && pr.runId) {
      next = startResume(next, pr.runId, comment || "Address the review comments on the PR.");
    }
    set(toast(next, `${label[0]!.toUpperCase()}${label.slice(1)} ${repo.split("/")[1]}#${number}`));
  },

  decideDeployment(id: number, approve: boolean) {
    const d = state.deployments.find((x) => x.id === id);
    if (!d) return;
    let next: State = {
      ...state,
      deployments: state.deployments.map((x) => (x.id === id ? { ...x, state: approve ? "approved" : "rejected" } : x)),
    };
    next = withAudit(next, "you", approve ? "approved deployment" : "rejected deployment",
      `${d.repo.split("/")[1]} → ${d.environment}`, `${d.workflow} @ ${d.sha}`);
    set(toast(next, `${approve ? "Approved" : "Rejected"} ${d.environment} deployment`));
  },

  resume(runId: string, message: string) {
    set(toast(startResume(state, runId, message), "Resumed with your answer"));
  },

  startRun(workbench: string, repo: string, issue: number, title: string) {
    const id = `r-${100 + state.runs.length + 1}`;
    const run: Run = {
      id, workbench, repo, issue, issueTitle: title, kind: "issue", status: "running",
      startedBy: "user", started: nowIso(), model: "claude-sonnet-5-5", turns: 0,
    };
    let next: State = {
      ...state,
      runs: [run, ...state.runs],
      runEvents: { ...state.runEvents, [id]: [{ t: nowIso(), type: "workbench", msg: `cloning ${repo}` }] },
      workbenches: state.workbenches.map((w) => (w.name === workbench ? { ...w, state: "running", currentRunId: id } : w)),
    };
    next = withAudit(next, "you", "started run", `${workbench} · ${repo.split("/")[1]}#${issue}`);
    set(toast(next, `Started run for #${issue}`));
    return id;
  },

  createWorkbench(input: {
    name: string; mode: WorkbenchMode; grants: RepoGrant[]; github: GithubAuth; allow: string[]; logOnly: boolean;
    credentials: { name: string; envVar: string }[];
    startIssue?: { repo: string; number: number; title: string };
  }) {
    const repos = input.grants.map((g) => g.repo);
    const wb: Workbench = {
      name: input.name, mode: input.mode, state: "starting", repos, grants: input.grants, github: input.github,
      credentials: input.credentials.map((c) => ({ ...c, addedBy: "user" as const })),
      gateway: "running", memoryMb: input.mode === "rc" ? 1536 : 1024, created: nowIso(),
      logOnly: input.logOnly, allow: input.allow.map((host) => ({ host, addedBy: "user" })),
      loggedIn: input.mode === "rc" ? false : undefined,
    };
    let next: State = { ...state, workbenches: [...state.workbenches, wb] };
    next = withAudit(next, "you", "created workbench", input.name,
      `${input.mode}, ${input.grants.map((g) => `${g.repo} (${summary(g)})`).join("; ")}, github=${input.github}`
      + `${input.credentials.length ? `, credentials: ${input.credentials.map((c) => `${c.name} as ${c.envVar}`).join(", ")}` : ""}`
      + `${input.logOnly ? ", log-only" : ""}`);
    set(toast(next, `Creating ${input.name}…`));
    setTimeout(() => {
      set({ ...state, workbenches: state.workbenches.map((w) => (w.name === input.name ? { ...w, state: "idle" } : w)) });
      const s = input.startIssue;
      if (s) actions.startRun(input.name, s.repo, s.number, s.title);
    }, 1500);
  },

  allowHost(name: string, host: string) {
    let next: State = {
      ...state,
      workbenches: state.workbenches.map((w) =>
        w.name === name && !w.allow.some((a) => a.host === host)
          ? { ...w, allow: [...w.allow, { host, addedBy: "user" }] } : w),
    };
    next = ensureRule(next, host, "added by you");
    next = withAudit(next, "you", "allowed host", `${host} for ${name}`);
    set(toast(next, `${host} allowed for ${name} (live)`));
  },

  disallowHost(name: string, host: string) {
    let next: State = {
      ...state,
      workbenches: state.workbenches.map((w) => (w.name === name ? { ...w, allow: w.allow.filter((a) => a.host !== host) } : w)),
    };
    next = withAudit(next, "you", "removed host", `${host} from ${name}`);
    set(toast(next, `${host} removed from ${name}`));
  },

  addRule(host: string, tier: NetworkRule["tier"], note?: string) {
    if (state.rules.some((r) => r.host === host)) return;
    let next: State = { ...state, rules: [...state.rules, { host, tier, note, source: "added by you", created: nowIso() }] };
    next = withAudit(next, "you", tier === "base" ? "added base host" : "added library host", host,
      tier === "base" ? "every workbench, live" : undefined);
    set(toast(next, tier === "base" ? `${host} allowed for every workbench` : `${host} added to the library`));
  },

  /** Edit a rule; a renamed host is renamed in every workbench that uses it. */
  updateRule(host: string, patch: { host?: string; note?: string; tier?: NetworkRule["tier"] }, keepOn = false) {
    const to = patch.host ?? host;
    if (to !== host && state.rules.some((r) => r.host === to)) return;
    const wasBase = state.rules.find((r) => r.host === host)?.tier === "base";
    let next: State = {
      ...state,
      rules: state.rules.map((r) => (r.host === host ? { ...r, ...patch, host: to } : r)),
      workbenches: state.workbenches.map((w) => {
        let allow = to === host ? w.allow : w.allow.map((a) => (a.host === host ? { ...a, host: to } : a));
        // Base -> library: optionally keep it on where it was (everywhere).
        if (wasBase && patch.tier === "library" && keepOn && !allow.some((a) => a.host === to)) {
          allow = [...allow, { host: to, addedBy: "user" }];
        }
        return { ...w, allow };
      }),
    };
    const what = [to !== host && `host → ${to}`, patch.tier && `tier → ${patch.tier}`, patch.note !== undefined && "note"]
      .filter(Boolean).join(", ");
    next = withAudit(next, "you", "edited network rule", host, what || undefined);
    set(toast(next, `${to} updated`));
  },

  deleteRule(host: string) {
    const users = state.workbenches.filter((w) => w.allow.some((a) => a.host === host)).map((w) => w.name);
    let next: State = {
      ...state,
      rules: state.rules.filter((r) => r.host !== host),
      workbenches: state.workbenches.map((w) => ({ ...w, allow: w.allow.filter((a) => a.host !== host) })),
    };
    next = withAudit(next, "you", "deleted network rule", host, users.length ? `removed from ${users.join(", ")}` : undefined);
    set(toast(next, `${host} deleted`));
  },

  updateCredential(name: string, patch: Partial<Omit<Credential, "name" | "created" | "usedBy">>) {
    let next: State = { ...state, credentials: state.credentials.map((c) => (c.name === name ? { ...c, ...patch } : c)) };
    next = withAudit(next, "you", "edited credential", name, Object.keys(patch).join(", "));
    set(toast(next, `${name} updated (live in every workbench using it)`));
  },

  /** Replace the stored value. Placeholders stay the same, so nothing restarts. */
  rotateCredential(name: string, value: string) {
    void value; // mockup: goes to the secret store only
    let next: State = { ...state, credentials: state.credentials.map((c) => (c.name === name ? { ...c, rotated: nowIso() } : c)) };
    next = withAudit(next, "you", "replaced credential value", name);
    set(toast(next, `${name}: new value stored`));
  },

  deleteCredential(name: string) {
    const users = state.workbenches.filter((w) => w.credentials.some((c) => c.name === name)).map((w) => w.name);
    let next: State = {
      ...state,
      credentials: state.credentials.filter((c) => c.name !== name),
      workbenches: state.workbenches.map((w) => ({ ...w, credentials: w.credentials.filter((c) => c.name !== name) })),
    };
    next = withAudit(next, "you", "deleted credential", name, users.length ? `detached from ${users.join(", ")}` : undefined);
    set(toast(next, `${name} deleted`));
  },

  attachCredential(wb: string, cred: string, envVar: string) {
    let next: State = {
      ...state,
      workbenches: state.workbenches.map((w) => (w.name === wb && !w.credentials.some((c) => c.name === cred)
        ? { ...w, credentials: [...w.credentials, { name: cred, envVar, addedBy: "user" }] } : w)),
    };
    next = withAudit(next, "you", "attached credential", `${cred} to ${wb}`, `as ${envVar}`);
    set(toast(next, `${cred} attached as ${envVar}`));
  },

  detachCredential(wb: string, cred: string) {
    let next: State = {
      ...state,
      workbenches: state.workbenches.map((w) => (w.name === wb ? { ...w, credentials: w.credentials.filter((c) => c.name !== cred) } : w)),
    };
    next = withAudit(next, "you", "detached credential", `${cred} from ${wb}`, "gateway stops injecting immediately");
    set(toast(next, `${cred} detached`));
  },

  renameCredentialEnv(wb: string, cred: string, envVar: string) {
    let next: State = {
      ...state,
      workbenches: state.workbenches.map((w) => (w.name === wb
        ? { ...w, credentials: w.credentials.map((c) => (c.name === cred ? { ...c, envVar } : c)) } : w)),
    };
    next = withAudit(next, "you", "renamed credential variable", `${cred} on ${wb}`, `now ${envVar}`);
    set(next);
  },

  /** The value goes to the secret store; the UI keeps only metadata. */
  createCredential(c: Omit<Credential, "created" | "usedBy">, value: string) {
    void value; // mockup: a real control plane stores this and forgets it client-side
    let next: State = {
      ...state,
      credentials: [...state.credentials, { ...c, created: nowIso(), usedBy: [] }],
    };
    next = withAudit(next, "you", "stored credential", c.name, `${c.delivery}, ${c.hosts.join(", ")}`);
    set(toast(next, `${c.name} stored`));
  },

  setLogOnly(name: string, logOnly: boolean) {
    let next: State = {
      ...state,
      workbenches: state.workbenches.map((w) => (w.name === name ? { ...w, logOnly } : w)),
    };
    next = withAudit(next, "you", logOnly ? "set gateway log-only" : "set gateway enforcing", name);
    set(toast(next, logOnly ? "Gateway is log-only: everything allowed" : "Gateway enforcing"));
  },

  setPower(name: string, on: boolean) {
    let next: State = {
      ...state,
      workbenches: state.workbenches.map((w) =>
        w.name === name ? { ...w, state: on ? "idle" : "stopped", gateway: on ? "running" : "stopped" } : w),
    };
    next = withAudit(next, "you", on ? "started workbench" : "stopped workbench", name);
    set(toast(next, `${name} ${on ? "started" : "stopped"}`));
  },

  destroyWorkbench(name: string) {
    let next: State = { ...state, workbenches: state.workbenches.filter((w) => w.name !== name) };
    next = withAudit(next, "you", "destroyed workbench", name, "logs archived");
    set(toast(next, `${name} destroyed`));
  },

  setScheduler(planId: string, scheduler: Plan["scheduler"]) {
    let next: State = {
      ...state,
      plans: state.plans.map((p) => (p.id === planId ? { ...p, scheduler, note: scheduler === "paused" ? "Paused by you." : undefined } : p)),
    };
    const plan = state.plans.find((p) => p.id === planId);
    next = withAudit(next, "you", scheduler === "running" ? "resumed plan" : "paused plan", plan?.title ?? planId);
    set(toast(next, scheduler === "running" ? "Scheduler running" : "Scheduler paused"));
  },

  completeLogin(name: string) {
    let next: State = {
      ...state,
      workbenches: state.workbenches.map((w) => (w.name === name ? { ...w, loggedIn: true } : w)),
    };
    next = withAudit(next, "you", "logged in to claude.ai", name, "via login console");
    set(toast(next, `${name} is logged in; Remote Control is starting`));
  },

  /** Append the next scripted event to the running run (live streaming demo). */
  tick() {
    const run = state.runs.find((r) => r.id === "r-104" && r.status === "running");
    if (!run) return;
    const events = state.runEvents[run.id] ?? [];
    const scripted = events.length - (mock.runEvents["r-104"]?.length ?? 0);
    const ev = mock.liveScript[scripted];
    if (!ev) return;
    const e = { ...ev, t: nowIso() } as RunEvent;
    let next: State = {
      ...state,
      runEvents: { ...state.runEvents, [run.id]: [...events, e] },
      runs: state.runs.map((r) => (r.id === run.id ? {
        ...r, turns: (r.turns ?? 0) + 1,
        usage: r.usage && { ...r.usage, outputTokens: r.usage.outputTokens + 1800, inputTokens: r.usage.inputTokens + 600 },
      } : r)),
    };
    if (e.type === "gateway") {
      next = { ...next, egress: [{ ts: e.t, workbench: run.workbench, action: e.action, method: "POST", host: e.host, path: e.path, secret: "github" }, ...next.egress] };
    }
    if (e.type === "result") {
      const pr = e.text.replace(/^PR:\s*/, "");
      next = {
        ...next,
        runs: next.runs.map((r) => (r.id === run.id ? { ...r, status: "pr-opened", pr, finished: e.t } : r)),
        workbenches: next.workbenches.map((w) => (w.name === run.workbench ? { ...w, state: "idle", currentRunId: undefined } : w)),
        pulls: [{
          repo: run.repo, number: 17, title: run.issueTitle, branch: "wb/issue-14-latency",
          author: "booper-workbench[bot]", workbench: run.workbench, runId: run.id, created: e.t,
          checks: "pending", checkSummary: "3 checks running", additions: 142, deletions: 9, files: 5,
          reviewState: "review-needed", closesIssue: run.issue,
        }, ...next.pulls],
        plans: next.plans.map((p) => ({
          ...p,
          issues: p.issues.map((i) => (i.runId === run.id ? { ...i, state: "done", actual: 40_000, pr } :
            i.blockedBy.includes(run.issue) && p.id === run.planId ? { ...i, state: "ready" } : i)),
        })),
      };
      next = withAudit(next, `agent:${run.workbench}`, "opened PR", `${run.repo.split("/")[1]}#17`);
      next = toast(next, "remote opened phone-remote#17");
    }
    set(next);
  },

  dismissToast() {
    set({ ...state, toast: undefined });
  },
};

function startResume(s: State, runId: string, message: string): State {
  const prev = s.runs.find((r) => r.id === runId);
  if (!prev) return s;
  const id = `r-${100 + s.runs.length + 1}`;
  const run: Run = {
    ...prev, id, kind: "resume", resumes: prev.id, status: "running", startedBy: "user",
    started: nowIso(), finished: undefined, detail: undefined, pr: prev.pr, turns: 0,
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
  };
  let next: State = {
    ...s,
    runs: [run, ...s.runs.map((r) => (r.id === runId && r.status === "blocked" ? { ...r, status: "done" as const } : r))],
    runEvents: {
      ...s.runEvents,
      [id]: [
        { t: nowIso(), type: "workbench", msg: `resuming session ${prev.sessionId ?? ""}` },
        { t: nowIso(), type: "text", text: `User: ${message}` },
      ],
    },
    workbenches: s.workbenches.map((w) => (w.name === prev.workbench ? { ...w, state: "running", currentRunId: id } : w)),
    plans: s.plans.map((p) => (p.id === prev.planId ? {
      ...p, scheduler: "running", note: undefined,
      issues: p.issues.map((i) => (i.runId === runId ? { ...i, state: "running", runId: id } : i)),
    } : p)),
  };
  next = withAudit(next, "you", "resumed run", `${prev.workbench} · ${prev.repo.split("/")[1]}#${prev.issue}`, message);
  return next;
}

// Selectors ------------------------------------------------------------------

export const baseHosts = (s: State): string[] => s.rules.filter((r) => r.tier === "base").map((r) => r.host);

/** Workbenches whose allowlist includes a host (base hosts: all of them). */
export function hostUsers(s: State, host: string): string[] {
  const rule = s.rules.find((r) => r.host === host);
  if (rule?.tier === "base") return s.workbenches.map((w) => w.name);
  return s.workbenches.filter((w) => w.allow.some((a) => a.host === host)).map((w) => w.name);
}

export function credentialUsers(s: State, name: string): { workbench: string; envVar: string }[] {
  return s.workbenches.flatMap((w) => w.credentials.filter((c) => c.name === name).map((c) => ({ workbench: w.name, envVar: c.envVar })));
}

export function inboxCount(s: State): number {
  return s.requests.filter((r) => r.state === "pending").length
    + s.pulls.filter((p) => p.reviewState === "review-needed").length
    + s.deployments.filter((d) => d.state === "waiting").length
    + s.runs.filter((r) => r.status === "blocked").length;
}

/** Whether the scheduler may start an issue now: quota left above the reserve. */
export function quotaCheck(u: UsageReading): { ok: boolean; reason: string } {
  for (const w of u.windows) {
    const free = 100 - w.usedPct - w.reservePct;
    if (w.nextEstimatePct > free) {
      return { ok: false, reason: `${w.label}: next estimate ${w.nextEstimatePct}% > ${Math.max(0, free)}% free above the reserve` };
    }
  }
  return { ok: true, reason: "Enough quota above the interactive reserve" };
}
