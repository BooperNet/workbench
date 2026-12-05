// Client state. On mock data (the mockup) actions mutate state locally and
// append audit entries the way the control plane would. When the control
// plane answers /api/state, live.ts replaces the live slices with server data
// and swaps in actions that call the API (see live.ts).
import { useRef, useSyncExternalStore } from "react";
import type {
  AgentRequest, AllowEntry, AuditEntry, Credential, CredentialBinding, Decision, EnvVariable, IssueContent, ManagedRepo, NetworkRule, NotifyInfo, ProjectInfo, UsageSettings,
  PlanIssue, UnplannedIssue, WorkbenchSpec, Deployment, EgressEntry, Plan, PullRequest,
  RepoGrant, Run, RunEvent, StandaloneIssue, UsageReading, Workbench, WorkbenchMode, GithubAuth,
} from "../shared/types";
import type { AcceptEditsInput, AcceptInput, ProposalView } from "../server/planner";
import { sameContent } from "./diff";
import { remember, type ProposalHistory } from "./proposal";
import { shortRef } from "./format";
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
  /** Issues outside any plan, each run in a workbench you picked. */
  standalone: StandaloneIssue[];
  usage: UsageReading;
  egress: EgressEntry[];
  audit: AuditEntry[];
  credentials: Credential[];
  rules: NetworkRule[];
  unplanned: UnplannedIssue[];
  repos: ManagedRepo[];
  /** Open issues per repo (loaded on demand when live). */
  openIssues: Record<string, { number: number; title: string }[]>;
  /** Plan proposals from the planner, newest revision of each run. */
  proposals: ProposalView[];
  /** Revisions this page has seen, by run (the server keeps only the newest). */
  proposalHistory: ProposalHistory;
  /** The planner workbench's name and the repos it can read. */
  planner: { workbench: string; exists: boolean; repos: string[] };
  /** Open GitHub Projects, loaded on demand (live only). */
  projects?: ProjectInfo[];
  /** Push notifications (live only). */
  notify?: NotifyInfo;
  /** Set when the page talks to a real control plane. */
  live?: LiveInfo;
  toast?: { id: number; text: string };
}

export interface LiveInfo {
  me: { email: string; github?: string; canConnect: boolean };
  errors: string[];
  /** Last successful refresh (ms). */
  at: number;
  /** Requests in flight, for busy indicators. */
  busy: number;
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
    standalone: clone(mock.standalone),
    usage: clone(mock.usage),
    egress: clone(mock.egress),
    audit: clone(mock.audit),
    credentials: clone(mock.CREDENTIALS),
    rules: clone(mock.NETWORK_RULES),
    unplanned: clone(mock.UNPLANNED),
    repos: clone(mock.MANAGED_REPOS),
    openIssues: clone(mock.OPEN_ISSUES),
    proposals: clone(mock.proposals),
    proposalHistory: remember({}, clone(mock.proposals)),
    planner: { workbench: "planner", exists: true, repos: ["BooperNet/phone-remote", "BooperNet/docs"] },
  };
}

const contentOf = (i: IssueContent): IssueContent =>
  ({ title: i.title, body: i.body, blockedBy: [...i.blockedBy] });

/** Apply a change to one issue in a plan, or a standalone issue (`si-…`). */
function mapIssue(s: State, planId: string, ref: string, f: (i: PlanIssue) => PlanIssue): State {
  if (planId.startsWith("si-")) {
    return { ...s, standalone: s.standalone.map((q) => (q.id === planId && q.issue?.ref === ref ? { ...q, issue: f(q.issue) } : q)) };
  }
  return { ...s, plans: s.plans.map((p) => (p.id === planId ? { ...p, issues: p.issues.map((i) => (i.ref === ref ? f(i) : i)) } : p)) };
}

/** State an issue should be in from its dependencies (when not running/done/blocked). */
function readiness(i: PlanIssue, all: PlanIssue[]): PlanIssue["state"] {
  if (["running", "done", "blocked", "failed", "deferred"].includes(i.state)) return i.state;
  const waiting = i.blockedBy.some((r) => all.find((x) => x.ref === r)?.state !== "done");
  return waiting ? "waiting" : "ready";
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

/** For live.ts: replace state from server data. */
export function setState(f: (s: State) => State): void {
  set(f(state));
}

export const isLive = (): boolean => !!state.live;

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

export function toast(s: State, text: string): State {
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
    case "variable": return r.name;
    case "question": return r.question;
    case "preview": return `port ${r.port}`;
  }
}

/** An answer changes nothing but the request and the audit log. */
function answerQuestion(s: State, req: Extract<AgentRequest, { kind: "question" }>, d: Decision): State {
  const answer = d.option !== undefined ? req.options[d.option] : d.answer;
  const decided: AgentRequest = { ...req, state: d.approve ? "answered" : "denied", decidedAt: nowIso(), decision: { ...d, answer } };
  const next = withAudit({ ...s, requests: s.requests.map((r) => (r.id === req.id ? decided : r)) },
    "you", d.approve ? "answered question" : "dismissed question", `${req.question} for ${req.workbench}`, answer ?? d.note);
  return toast(next, d.approve ? "Answer sent" : "Question dismissed");
}

/** Approve, deny, or approve with changes. Pure, so it can be unit tested. */
export function applyDecision(s: State, id: string, d: Decision): State {
  const req = s.requests.find((r) => r.id === id);
  if (!req || req.state !== "pending") return s;
  if (req.kind === "question") return answerQuestion(s, req, d);
  const decided: AgentRequest = { ...req, state: d.approve ? "approved" : "denied", decidedAt: nowIso(), decision: d };
  let next: State = { ...s, requests: s.requests.map((r) => (r.id === id ? decided : r)) };
  const value = d.narrowed ?? (req.kind === "egress" ? req.domain : req.kind === "repo" ? req.permission : req.kind === "variable" ? d.value ?? ""
    : req.kind === "preview" ? String(req.port) : req.scope);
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
  if (d.approve && req.kind === "variable") {
    const added = { requestId: id, kind: req.kind, what: `${req.name}=${value}`, expires: expiryIso(d.expiry) };
    next = {
      ...next,
      workbenches: next.workbenches.map((w) => (w.name === req.workbench ? { ...w, additions: [...(w.additions ?? []), added] } : w)),
    };
  }
  if (d.approve && req.kind === "preview") {
    next = {
      ...next,
      workbenches: next.workbenches.map((w) => (w.name !== req.workbench || w.preview?.addedBy === "user" ? w : {
        ...w,
        preview: { port: req.port, url: `https://pv-${w.name}.boopernet.dev`, addedBy: "request", requestId: id, expires: expiryIso(d.expiry) },
        additions: [...(w.additions ?? []), { requestId: id, kind: req.kind, what: `preview of port ${req.port}`, expires: expiryIso(d.expiry) }],
      })),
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
  const what = req.kind === "egress" ? value : req.kind === "repo" ? `${req.repo} (${value})` : req.kind === "preview" ? `preview of port ${req.port}` : `${req.name} (${value})`;
  next = withAudit(next, "you", `${verb} ${req.kind}`, `${what} for ${req.workbench}`,
    d.approve ? `expires ${EXPIRY_LABEL[d.expiry ?? "never"]}` : d.note);
  return toast(next, `${d.approve ? "Approved" : "Denied"}: ${what}`);
}

export const actions = {
  decide(id: string, d: Decision) {
    set(applyDecision(state, id, d));
  },

  setVariables(name: string, variables: EnvVariable[]) {
    const next = { ...state, workbenches: state.workbenches.map((w) => (w.name === name ? { ...w, variables } : w)) };
    set(toast(withAudit(next, "you", "changed variables", name, variables.map((v) => v.name).join(", ")), "Variables saved"));
  },

  /** Take back access approved through a request (live only). */
  revoke(_workbench: string, _requestId: string) {},

  /** Push notification settings (live only). */
  setNotify(_action: "on" | "off" | "new-topic" | "test") {},

  /** `_head` is the commit shown on the card, which the approval covers. Not needed to send it back. */
  reviewPr(repo: string, number: number, kind: "approve" | "merge" | "send-back", _head?: string, comment?: string) {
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

  /** Close a PR without merging it, as you. */
  closePr(repo: string, number: number, comment?: string) {
    let next: State = { ...state, pulls: state.pulls.filter((p) => !(p.repo === repo && p.number === number)) };
    next = withAudit(next, "you", "closed PR", `${repo.split("/")[1]}#${number}`, comment);
    set(toast(next, `Closed ${repo.split("/")[1]}#${number}`));
  },

  /** Start the planner on a brief. Resolves to the run's ID. */
  startPlanner(brief: string, repos: string[]): Promise<string | undefined> {
    const id = `r-${100 + state.runs.length + 1}`;
    const first = brief.trim().split("\n")[0]!.slice(0, 120);
    const run: Run = {
      id, workbench: state.planner.workbench, repo: repos[0] ?? "", issueTitle: `Plan: ${first}`, prompt: brief, kind: "plan",
      status: "running", prs: [], startedBy: "user", started: nowIso(), model: "claude-sonnet-5-5", turns: 0,
    };
    const events: RunEvent[] = [
      { t: nowIso(), type: "workbench", msg: `cloning ${repos.join(", ")} (read-only)` },
      { t: nowIso(), type: "text", text: "Reading the repositories and the brief." },
    ];
    let next: State = {
      ...state, runs: [run, ...state.runs], runEvents: { ...state.runEvents, [id]: events },
      planner: { ...state.planner, exists: true, repos },
    };
    next = withAudit(next, "you", "started planner run", state.planner.workbench, `${repos.join(", ")} · brief: ${first}`);
    set(toast(next, "Planner started"));
    return Promise.resolve(id);
  },

  /** Ask the planner for changes. The agent stores a new revision. */
  refineProposal(id: string, feedback: string): Promise<boolean> {
    const p = state.proposals.find((x) => x.id === id);
    if (!p || p.status !== "draft") return Promise.resolve(false);
    const revised: ProposalView = {
      ...clone(p), id: `pp-${(parseInt(p.id.slice(3), 16) + 1).toString(16).padStart(8, "0").slice(-8)}`, revision: p.revision + 1,
      ts: nowIso(), hash: `${p.revision + 1}`.repeat(64).slice(0, 64),
    };
    revised.content.summary = `${p.content.summary}\n\nRevised after your feedback: ${feedback.trim().slice(0, 200)}`;
    revised.content.issues = revised.content.issues.map((i, n) => (n === 0 ? { ...i, body: `${i.body}\n- Covers: ${feedback.trim().slice(0, 100)}` } : i));
    let next: State = {
      ...state, proposals: state.proposals.map((x) => (x.id === id ? revised : x)),
      proposalHistory: remember(state.proposalHistory, [revised]),
    };
    next = withAudit(next, "you", "refined plan proposal", p.content.title, `${id}: ${feedback.trim().slice(0, 200)}`);
    set(toast(next, "The planner is revising the proposal"));
    return Promise.resolve(true);
  },

  /** Create everything accepted. Resolves to the new plan's ID. */
  acceptProposal(id: string, input: AcceptInput): Promise<string | undefined> {
    const p = state.proposals.find((x) => x.id === id);
    if (!p || p.status !== "draft") return Promise.resolve(undefined);
    // Credentials first, as the server does: the new workbench's setup uses them.
    const made = input.credentials.filter((c) => c.value);
    set({
      ...state, credentials: [...state.credentials, ...made.map((c): Credential => ({
        name: c.name, description: c.description, envVar: c.envVar, delivery: c.delivery, hosts: c.hosts, scope: c.scope, created: nowIso(), usedBy: [],
      }))],
    });
    const planId = actions.createPlan({
      title: input.title, body: input.body, repo: input.repo,
      project: "title" in input.project ? input.project.title : "Existing project",
      workbench: input.workbench.name, newWorkbench: input.workbench.create, setup: input.setup,
    }) as string;
    // Every accepted issue is a new, approved sub-issue, numbered after the parent.
    const plan = state.plans.find((x) => x.id === planId)!;
    const numbers = new Map<string, number>();
    let last = plan.parent.number;
    for (const i of input.issues) numbers.set(i.key, ++last);
    const ref = (key: string) => { const i = input.issues.find((x) => x.key === key)!; return `${i.repo}#${numbers.get(key)}`; };
    const issues: PlanIssue[] = [];
    for (const i of input.issues) {
      const content: IssueContent = { title: i.title, body: i.body, blockedBy: i.dependsOn.map(ref) };
      issues.push({
        ...contentOf(content), ref: ref(i.key), repo: i.repo, number: numbers.get(i.key)!, state: "ready", priority: i.priority,
        origin: { by: "you", at: nowIso() }, approved: { by: "you", at: nowIso(), content: contentOf(content) },
      });
    }
    for (const i of issues) i.state = readiness(i, issues);
    let next: State = {
      ...state, plans: state.plans.map((x) => (x.id === planId ? { ...x, issues } : x)),
      proposals: state.proposals.map((x) => (x.id === id ? { ...x, status: "accepted", plan: planId } : x)),
    };
    for (const h of input.hosts) next = ensureRule(next, h, "plan");
    next = withAudit(next, "you", "accepted plan proposal", input.title, `${id} revision ${input.revision}; ${input.issues.length} issues`);
    set(next);
    return Promise.resolve(planId);
  },

  /** Ask the planner to refine an existing plan or issue. Resolves to the run's ID. */
  startRefinement(brief: string, ref: string): Promise<string | undefined> {
    return actions.startPlanner(brief, [ref.slice(0, ref.lastIndexOf("#"))]);
  },

  /** Apply a refinement's edits and new issues. Resolves to the plan's ID. */
  acceptEdits(id: string, input: AcceptEditsInput): Promise<string | undefined> {
    const p = state.proposals.find((x) => x.id === id);
    if (!p?.target || p.status !== "draft") return Promise.resolve(undefined);
    const plan = p.target.plan;
    const edits = new Map(input.edits.map((e) => [e.ref, e]));
    let next: State = {
      ...state,
      plans: state.plans.map((x) => (x.id !== plan ? x : {
        ...x, issues: x.issues.map((i) => {
          const e = edits.get(i.ref);
          if (!e) return i;
          const content = contentOf({ title: e.title, body: e.body, blockedBy: e.blockedBy.filter((b) => b.includes("#")) });
          return { ...i, ...content, priority: e.priority, approved: { by: "you", at: nowIso(), content } };
        }),
      })),
      proposals: state.proposals.map((x) => (x.id === id ? { ...x, status: "accepted", plan } : x)),
    };
    next = withAudit(next, "you", "accepted plan edits", p.content.title, `${id} revision ${input.revision}; ${input.edits.length} edited, ${input.creates.length} new`);
    set(toast(next, "Changes applied"));
    return Promise.resolve(plan);
  },

  rejectProposal(id: string): Promise<boolean> {
    const p = state.proposals.find((x) => x.id === id);
    if (!p || p.status !== "draft") return Promise.resolve(false);
    let next: State = { ...state, proposals: state.proposals.map((x) => (x.id === id ? { ...x, status: "rejected" } : x)) };
    next = withAudit(next, "you", "rejected plan proposal", p.content.title, id);
    set(toast(next, "Proposal rejected"));
    return Promise.resolve(true);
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

  /** Start a run on an issue, from a prompt, or both. */
  startRun(workbench: string, t: RunTarget): Promise<string | undefined> {
    const w = state.workbenches.find((x) => x.name === workbench);
    const firstLine = t.prompt?.trim().split("\n")[0]?.slice(0, 120) ?? "";
    return Promise.resolve(mockStartRun(workbench, t.issue?.repo ?? w?.repos[0] ?? "", t.issue?.number, t.issue?.title ?? firstLine, t.prompt, t.model ?? w?.model));
  },

  createWorkbench(input: CreateInput): Promise<boolean> {
    mockCreateWorkbench(input);
    return Promise.resolve(true);
  },

  destroyWorkbench(name: string): Promise<boolean> {
    let next: State = { ...state, workbenches: state.workbenches.filter((w) => w.name !== name) };
    next = withAudit(next, "you", "destroyed workbench", name, "logs archived");
    set(toast(next, `${name} destroyed`));
    return Promise.resolve(true);
  },

  /** Live only: load a repo's open issues. */
  loadIssues(repo: string): void { void repo; },
  /** Live only: keep a run's log fresh while it's open. */
  watchRun(id: string): () => void { void id; return () => {}; },
  stopRun(id: string): void { void id; },
  /** Replace a workbench's repositories and their permissions. */
  setGrants(name: string, grants: RepoGrant[]) {
    const w = state.workbenches.find((x) => x.name === name);
    if (!w) return;
    let next: State = {
      ...state,
      workbenches: state.workbenches.map((x) => (x.name === name ? { ...x, grants, repos: grants.map((g) => g.repo) } : x)),
    };
    next = withAudit(next, "you", "changed repository permissions", name, grants.map((g) => `${g.repo} (${summary(g)})`).join("; "));
    set(toast(next, `${name}: permissions saved (live)`));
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

  /** For the next runs. Undefined: Claude Code's default. */
  setModel(name: string, model: string | undefined) {
    let next: State = { ...state, workbenches: state.workbenches.map((w) => (w.name === name ? { ...w, model } : w)) };
    next = withAudit(next, "you", "changed model", name, model ?? "Claude Code's default");
    set(toast(next, `${name}: ${model ?? "default model"} from the next run`));
  },

  /** The preview setting: a port, or null for off. */
  setPreview(name: string, port: number | null) {
    const url = `https://pv-${name}.boopernet.dev`;
    let next: State = {
      ...state,
      workbenches: state.workbenches.map((w) => (w.name !== name ? w
        : port === null ? { ...w, preview: w.preview?.addedBy === "request" ? w.preview : undefined }
        : { ...w, preview: { port, url, addedBy: "user" } })),
    };
    next = withAudit(next, "you", port === null ? "turned preview off" : "turned preview on", name, port === null ? undefined : `port ${port}, ${url}`);
    set(toast(next, port === null ? `${name}: preview off` : `${name}: port ${port} at ${url}`));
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


  setScheduler(planId: string, scheduler: Plan["scheduler"]) {
    const note = scheduler === "paused" ? "Paused by you." : undefined;
    let next: State = {
      ...state,
      plans: state.plans.map((p) => (p.id === planId ? { ...p, scheduler, note } : p)),
      standalone: state.standalone.map((q) => (q.id === planId ? { ...q, scheduler, note } : q)),
    };
    const what = planId.startsWith("si-") ? "standalone issue" : "plan";
    next = withAudit(next, "you", scheduler === "running" ? `resumed ${what}` : `paused ${what}`, queueById(state, planId)?.title ?? planId);
    set(toast(next, scheduler === "running" ? "Scheduler running" : "Scheduler paused"));
  },

  /** Login console (mock): a fake link; any code logs in. */
  startLogin(name: string): Promise<string | undefined> {
    set(toast(state, `Login started for ${name}`));
    return Promise.resolve("https://claude.ai/oauth/authorize?code=true&client_id=mock&state=mock");
  },

  submitLogin(name: string, _code: string): Promise<boolean> {
    let next: State = { ...state, workbenches: state.workbenches.map((w) => (w.name === name ? { ...w, loggedIn: true } : w)) };
    next = withAudit(next, "you", "logged in to claude.ai", name);
    set(toast(next, `${name} is logged in; Remote Control is starting`));
    return Promise.resolve(true);
  },

  cancelLogin(_name: string) {},

  consoleScreen(name: string): Promise<{ screen: string; loggedIn: boolean } | undefined> {
    const w = state.workbenches.find((x) => x.name === name);
    return Promise.resolve({ loggedIn: !!w?.loggedIn, screen: w?.loggedIn
      ? `Remote Control is active. Waiting for sessions as “${name}”…`
      : "No claude.ai login yet. Log in from the workbench's page in the control\npanel (Log in). Rechecking every 15s." });
  },

  consoleKey(_name: string, _key: string): Promise<void> {
    return Promise.resolve();
  },

  /** Append the next scripted event to the running run (live streaming demo). */
  tick() {
    const planning = state.runs.find((r) => r.kind === "plan" && r.status === "running");
    if (planning) { finishMockPlanner(planning); return; }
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
        runs: next.runs.map((r) => (r.id === run.id ? { ...r, status: "pr-opened", pr, prs: [...r.prs, pr], finished: e.t } : r)),
        workbenches: next.workbenches.map((w) => (w.name === run.workbench ? { ...w, state: "idle", currentRunId: undefined } : w)),
        pulls: [{
          repo: run.repo, number: 17, title: run.issueTitle, branch: "wb/issue-14-latency",
          author: "booper-workbench[bot]", workbench: run.workbench, runId: run.id, created: e.t,
          checks: "pending", head: "f".repeat(40), base: "main", baseSha: "0".repeat(40), checkSummary: "3 checks running", additions: 142, deletions: 9, files: 5,
          reviewState: "review-needed", closesIssue: run.issue,
        }, ...next.pulls],
        plans: next.plans.map((p) => ({
          ...p,
          issues: p.issues.map((i) => (i.runId === run.id ? { ...i, state: "done", actual: 40_000, pr } :
            run.issue !== undefined && i.blockedBy.includes(`${run.repo}#${run.issue}`) && p.id === run.planId ? { ...i, state: "ready" } : i)),
        })),
      };
      next = withAudit(next, `agent:${run.workbench}`, "opened PR", `${run.repo.split("/")[1]}#17`);
      next = toast(next, "remote opened phone-remote#17");
    }
    set(next);
  },

  /** Accept the current GitHub version as the approved one. */
  approveIssue(planId: string, ref: string, _hash?: string) {
    let next = mapIssue(state, planId, ref, (i) => ({ ...i, approved: { by: "you", at: nowIso(), content: contentOf(i) } }));
    const i = issueOf(next, planId, ref);
    next = withAudit(next, "you", "approved issue", shortRef(ref), i?.lastEdit && i.lastEdit.by !== "you" ? `incl. changes by ${i.lastEdit.by}` : undefined);
    set(toast(next, `${shortRef(ref)} approved`));
  },

  /** Take an issue out of a plan, or out of the standalone queue. Resolves to false if that failed. */
  removeIssue(planId: string, ref: string): Maybe<boolean> {
    const issue = queueById(state, planId)?.issues.find((i) => i.ref === ref);
    if (!issue) return false;
    let next: State = {
      ...state,
      plans: state.plans.map((p) => (p.id === planId ? { ...p, issues: p.issues.filter((i) => i.ref !== ref) } : p)),
      standalone: state.standalone.filter((q) => q.id !== planId),
      unplanned: [{ repo: issue.repo, number: issue.number, title: issue.title, body: issue.body, origin: issue.origin, labels: [] }, ...state.unplanned],
    };
    const single = planId.startsWith("si-");
    next = withAudit(next, "you", single ? "removed standalone issue" : "removed issue from plan", shortRef(ref));
    set(toast(next, `${shortRef(ref)} ${single ? "is unplanned again" : "removed from the plan"}`));
    return true;
  },

  /**
   * Close an issue as you. "completed" marks it done; "not_planned" deletes
   * it from its plan or the standalone queue too. Resolves to false if it failed.
   */
  closeIssue(planId: string, ref: string, reason: "completed" | "not_planned", _hash?: string): Maybe<boolean> {
    const issue = queueById(state, planId)?.issues.find((i) => i.ref === ref);
    if (!issue || isClosed(issue) || ["running", "blocked"].includes(issue.state)) return false;
    let next: State;
    if (reason === "completed") {
      next = mapIssue(state, planId, ref, (i) => ({ ...i, state: "done", result: undefined, why: undefined }));
      // What waited only on it can start now.
      next = { ...next, plans: next.plans.map((p) => (p.id === planId ? { ...p, issues: p.issues.map((i) => ({ ...i, state: i.state === "waiting" ? readiness(i, p.issues) : i.state })) } : p)) };
    } else {
      next = {
        ...state,
        plans: state.plans.map((p) => (p.id === planId ? { ...p, issues: p.issues.filter((i) => i.ref !== ref) } : p)),
        standalone: state.standalone.filter((q) => q.id !== planId),
      };
    }
    next = withAudit(next, "you", reason === "completed" ? "marked issue as done" : "deleted issue", shortRef(ref),
      reason === "completed" ? "closed as completed" : "closed as not planned and taken out");
    set(toast(next, reason === "completed" ? `${shortRef(ref)} is done` : `${shortRef(ref)} closed as not planned`));
    return true;
  },

  /** Move an issue to another plan, or to the standalone queue. Resolves to the queue it's in now. */
  moveIssue(from: string, ref: string, to: MoveTarget, _hash?: string): Maybe<string | undefined> {
    const issue = queueById(state, from)?.issues.find((i) => i.ref === ref);
    if (!issue || ["running", "blocked"].includes(issue.state) || isClosed(issue)) return undefined;
    const approved = approvalOf(issue) === "approved";
    const moved: PlanIssue = {
      ...issue, priority: to.priority, approved: approved ? issue.approved : undefined, approval: undefined,
      state: approved ? "ready" : "unapproved", why: approved ? undefined : "Not approved yet.",
    };
    let next: State = {
      ...state,
      plans: state.plans.map((p) => (p.id === from ? { ...p, issues: p.issues.filter((i) => i.ref !== ref) } : p)),
      standalone: state.standalone.filter((q) => q.id !== from),
    };
    let id: string;
    if ("plan" in to) {
      id = to.plan;
      next = { ...next, plans: next.plans.map((p) => (p.id === to.plan ? { ...p, issues: [...p.issues, { ...moved, state: approved ? readiness(moved, p.issues) : moved.state }] } : p)) };
    } else {
      id = `si-${Math.random().toString(16).slice(2, 10).padEnd(8, "0")}`;
      next = { ...next, standalone: [...next.standalone, { id, repo: issue.repo, number: issue.number, workbench: to.workbench, priority: to.priority, scheduler: "running", issue: moved }] };
    }
    next = withAudit(next, "you", "moved issue", shortRef(ref), `to ${queueById(next, id)?.title ?? id}`);
    set(toast(next, `${shortRef(ref)} moved`));
    return id;
  },

  /** Unplanned → standalone. Adding it approves the version you see and queues it. */
  addStandalone(repo: string, number: number, workbench: string, priority: PlanIssue["priority"], _hash?: string): Maybe<string | undefined> {
    const u = state.unplanned.find((x) => x.repo === repo && x.number === number);
    if (!u) return undefined;
    const content: IssueContent = { title: u.title, body: u.body, blockedBy: [] };
    const id = `si-${Math.random().toString(16).slice(2, 10).padEnd(8, "0")}`;
    const issue: PlanIssue = {
      ...contentOf(content), ref: `${repo}#${number}`, repo, number, state: "ready", priority, origin: u.origin,
      approved: { by: "you", at: nowIso(), content: contentOf(content) },
    };
    let next: State = {
      ...state,
      unplanned: state.unplanned.filter((x) => x !== u),
      standalone: [...state.standalone, { id, repo, number, workbench, priority, scheduler: "running", issue }],
    };
    next = withAudit(next, "you", "added standalone issue", `${repo.split("/")[1]}#${number}`, `runs in ${workbench}, ${priority}, approved`);
    set(toast(next, `#${number} queued in ${workbench}`));
    return id;
  },

  /** Write the approved version back to GitHub (as you). */
  revertIssue(planId: string, ref: string, _hash?: string) {
    let next = mapIssue(state, planId, ref, (i) => (i.approved
      ? { ...i, ...contentOf(i.approved.content), lastEdit: { by: "you", at: nowIso() } } : i));
    next = withAudit(next, "you", "reverted issue to approved version", shortRef(ref));
    set(toast(next, `${shortRef(ref)} reverted on GitHub`));
  },

  /** Your edits are written to GitHub and approved in one step. */
  /** `hash` is the version the form was opened with. Resolves to false if it wasn't saved. */
  editIssue(planId: string, ref: string, content: IssueContent, priority?: PlanIssue["priority"], _hash?: string): Maybe<boolean> {
    let next = mapIssue(state, planId, ref, (i) => ({
      ...i, ...contentOf(content), priority: priority ?? i.priority,
      lastEdit: { by: "you", at: nowIso() }, approved: { by: "you", at: nowIso(), content: contentOf(content) },
    }));
    next = { ...next, plans: next.plans.map((p) => (p.id === planId ? { ...p, issues: p.issues.map((i) => ({ ...i, state: readiness(i, p.issues) })) } : p)) };
    next = withAudit(next, "you", "edited issue", shortRef(ref), "saved to GitHub and approved");
    set(toast(next, `${shortRef(ref)} saved and approved`));
    return true;
  },

  createIssue(planId: string, repo: string, content: IssueContent, priority: PlanIssue["priority"]): Maybe<string | undefined> {
    const plan = state.plans.find((p) => p.id === planId);
    if (!plan) return undefined;
    const used = [...state.plans.flatMap((p) => p.issues), ...state.unplanned].filter((i) => i.repo === repo).map((i) => i.number);
    const open = (mock.OPEN_ISSUES[repo] ?? []).map((i) => i.number);
    const number = Math.max(0, ...used, ...open) + 1;
    const issue: PlanIssue = {
      ...contentOf(content), ref: `${repo}#${number}`, repo, number, state: "ready", priority,
      origin: { by: "you", at: nowIso() }, approved: { by: "you", at: nowIso(), content: contentOf(content) },
    };
    issue.state = readiness(issue, plan.issues);
    let next: State = { ...state, plans: state.plans.map((p) => (p.id === planId ? { ...p, issues: [...p.issues, issue] } : p)) };
    next = withAudit(next, "you", "created issue", `${repo.split("/")[1]}#${number}`, `in ${plan.title}, approved`);
    set(toast(next, `Created ${shortRef(issue.ref)}`));
    return issue.ref;
  },

  /** Unplanned → plan. Adding it approves the version you see. */
  triageAdd(repo: string, number: number, planId: string, priority: PlanIssue["priority"], blockedBy: string[], _hash?: string) {
    const u = state.unplanned.find((x) => x.repo === repo && x.number === number);
    const plan = state.plans.find((p) => p.id === planId);
    if (!u || !plan) return;
    const content: IssueContent = { title: u.title, body: u.body, blockedBy };
    const issue: PlanIssue = {
      ...contentOf(content), ref: `${repo}#${number}`, repo, number, state: "ready", priority, origin: u.origin,
      approved: { by: "you", at: nowIso(), content: contentOf(content) },
    };
    issue.state = readiness(issue, plan.issues);
    let next: State = {
      ...state,
      unplanned: state.unplanned.filter((x) => x !== u),
      plans: state.plans.map((p) => (p.id === planId ? { ...p, issues: [...p.issues, issue] } : p)),
    };
    next = withAudit(next, "you", "added issue to plan", `${repo.split("/")[1]}#${number}`, `${plan.title}, ${priority}, approved`);
    set(toast(next, `#${number} added to ${plan.title}`));
  },

  triageDismiss(repo: string, number: number, _hash?: string) {
    let next: State = { ...state, unplanned: state.unplanned.filter((x) => !(x.repo === repo && x.number === number)) };
    next = withAudit(next, "you", "closed issue as not planned", `${repo.split("/")[1]}#${number}`);
    set(toast(next, `#${number} closed as not planned`));
  },

  setPriority(planId: string, ref: string, priority: PlanIssue["priority"]) {
    let next = mapIssue(state, planId, ref, (i) => ({ ...i, priority }));
    next = withAudit(next, "you", "set priority", shortRef(ref), priority);
    set(next);
  },

  /** Move an issue up or down within its priority (the Project's order). */
  move(planId: string, ref: string, dir: -1 | 1) {
    const plan = state.plans.find((p) => p.id === planId);
    if (!plan) return;
    const order = queueOrder(plan.issues);
    const idx = order.findIndex((i) => i.ref === ref);
    const other = order[idx + dir];
    const me = order[idx];
    if (!me || !other || other.priority !== me.priority) return;
    const issues = [...plan.issues];
    const a = issues.indexOf(me), b = issues.indexOf(other);
    [issues[a], issues[b]] = [issues[b]!, issues[a]!];
    let next: State = { ...state, plans: state.plans.map((p) => (p.id === planId ? { ...p, issues } : p)) };
    next = withAudit(next, "you", "reordered issue", shortRef(ref), dir < 0 ? "up" : "down");
    set(next);
  },

  /**
   * New plan: a parent issue (written as you), a GitHub Project, and the
   * setup the plan's workbench runs with. Creates the workbench if needed.
   */
  createPlan(input: {
    title: string; body: string; repo: string; project: string; projectId?: string; workbench: string; newWorkbench: boolean;
    setup: WorkbenchSpec;
  }): Maybe<string | undefined> {
    const used = [...state.plans.flatMap((p) => [...p.issues, p.parent]), ...state.unplanned].filter((i) => i.repo === input.repo).map((i) => i.number);
    const open = (mock.OPEN_ISSUES[input.repo] ?? []).map((i) => i.number);
    const number = Math.max(0, ...used, ...open) + 1;
    const id = `pl-${state.plans.length + 1}`;
    const plan: Plan = {
      id, title: input.title, body: input.body, parent: { repo: input.repo, number }, project: input.project,
      workbench: input.workbench, scheduler: "paused", note: "New plan: add issues, then resume the scheduler.",
      recommended: input.setup, issues: [],
    };
    let next: State = { ...state, plans: [...state.plans, plan] };
    next = withAudit(next, "you", "created plan", input.title,
      `parent ${input.repo.split("/")[1]}#${number}, project “${input.project}”, workbench ${input.workbench}`);
    set(toast(next, `Plan created: ${input.title}`));
    if (input.newWorkbench) {
      mockCreateWorkbench({
        name: input.workbench, mode: "headless", grants: input.setup.grants, github: "app", allow: input.setup.hosts,
        logOnly: !!input.setup.logOnly, credentials: input.setup.credentials, plan: id,
      });
    } else {
      set({ ...state, workbenches: state.workbenches.map((w) => (w.name === input.workbench ? { ...w, plan: id } : w)) });
      applySetup(input.workbench, input.setup);
    }
    return id;
  },

  updatePlan(planId: string, patch: Partial<Pick<Plan, "title" | "body" | "project" | "workbench">>, _hash?: string) {
    let next: State = { ...state, plans: state.plans.map((p) => (p.id === planId ? { ...p, ...patch } : p)) };
    next = withAudit(next, "you", "edited plan", state.plans.find((p) => p.id === planId)?.title ?? planId, Object.keys(patch).join(", "));
    set(toast(next, "Plan saved"));
  },

  /**
   * Complete ("completed") or delete ("not_planned") a plan: its open issues
   * and its parent close on GitHub as you, and the plan is forgotten.
   * "forget" changes nothing on GitHub. False if it failed.
   */
  closePlan(planId: string, reason: "completed" | "not_planned" | "forget", destroyWorkbench: boolean): Maybe<boolean> {
    const plan = state.plans.find((p) => p.id === planId);
    if (!plan || plan.issues.some((i) => ["running", "blocked"].includes(i.state))) return false;
    const open = plan.issues.filter((i) => !isClosed(i)).length + 1;
    const gone = destroyWorkbench ? plan.workbench : undefined;
    let next: State = {
      ...state, plans: state.plans.filter((p) => p.id !== planId),
      workbenches: state.workbenches.filter((w) => w.name !== gone).map((w) => (w.plan === planId ? { ...w, plan: undefined } : w)),
    };
    const what = reason === "completed" ? "completed plan" : reason === "not_planned" ? "deleted plan" : "removed plan";
    next = withAudit(next, "you", what, plan.title, reason === "forget" ? "nothing changed on GitHub" : `closed ${open} issues as ${reason === "completed" ? "completed" : "not planned"}`);
    if (gone) next = withAudit(next, "you", "destroyed workbench", gone, "logs archived");
    set(toast(next, `${reason === "completed" ? "Plan completed" : reason === "not_planned" ? "Plan deleted" : "Plan removed"}${gone ? ` and ${gone} destroyed` : ""}`));
    return true;
  },

  /** Live only: the open Projects, for new plans. */
  loadProjects() {},

  /** Live only: the scheduler's reserve and token settings. */
  setUsageSettings(settings: UsageSettings) {
    const usage = { ...state.usage, settings, windows: state.usage.windows.map((w) => ({ ...w, reservePct: w.label === "Weekly" ? settings.reservePct.seven_day : settings.reservePct.five_hour })) };
    set(toast({ ...state, usage }, "Usage settings saved"));
  },

  /** Save the plan's setup and apply it to the plan's workbench (live). */
  updatePlanSetup(planId: string, setup: WorkbenchSpec) {
    const plan = state.plans.find((p) => p.id === planId);
    if (!plan) return;
    const linked = state.workbenches.filter((w) => w.plan === planId).map((w) => w.name);
    let next: State = { ...state, plans: state.plans.map((p) => (p.id === planId ? { ...p, recommended: setup } : p)) };
    next = withAudit(next, "you", "changed plan setup", plan.title, linked.length ? `applied to ${linked.join(", ")}` : "no linked workbenches");
    set(toast(next, linked.length ? `Setup saved and applied to ${linked.join(", ")}` : "Setup saved"));
    linked.forEach((w) => applySetup(w, setup));
  },

  /** Link a standalone workbench to a plan; its setup is replaced by the plan's. */
  linkWorkbench(wb: string, planId: string) {
    const plan = state.plans.find((p) => p.id === planId);
    const w = state.workbenches.find((x) => x.name === wb);
    if (!plan || !w) return;
    let next: State = {
      ...state,
      workbenches: state.workbenches.map((x) => (x.name === wb ? { ...x, plan: planId } : x)),
      plans: state.plans.map((p) => (p.id === planId && w.mode === "headless" && !p.workbench ? { ...p, workbench: wb } : p)),
    };
    next = withAudit(next, "you", "linked workbench to plan", `${wb} → ${plan.title}`, "setup replaced by the plan's");
    set(toast(next, `${wb} now uses ${plan.title}'s setup`));
    if (plan.recommended) applySetup(wb, plan.recommended);
  },

  /** Unlink: the workbench keeps its current setup as its own. */
  unlinkWorkbench(wb: string) {
    const w = state.workbenches.find((x) => x.name === wb);
    const plan = state.plans.find((p) => p.id === w?.plan);
    if (!w || !plan) return;
    let next: State = {
      ...state,
      workbenches: state.workbenches.map((x) => (x.name === wb ? { ...x, plan: undefined, credentials: x.credentials.map((c) => ({ ...c, addedBy: "user" as const })) } : x)),
      plans: state.plans.map((p) => (p.id === plan.id && p.workbench === wb ? { ...p, workbench: "" } : p)),
    };
    next = withAudit(next, "you", "unlinked workbench from plan", `${wb} ✕ ${plan.title}`,
      plan.workbench === wb ? "plan has no headless workbench now" : undefined);
    set(toast(next, `${wb} is standalone now`));
  },

  /** Run an issue now in its queue's workbench, with the approved version. */
  runIssue(planId: string, ref: string): Maybe<string | undefined> {
    const q = queueById(state, planId);
    const issue = q?.issues.find((i) => i.ref === ref);
    if (!q || !issue?.approved || !q.workbench) return undefined;
    const id = mockStartRun(q.workbench, issue.repo, issue.number, issue.approved.content.title);
    set(mapIssue(state, planId, ref, (i) => ({ ...i, state: "running", runId: id })));
    return id;
  },

  mockToast(text: string) {
    set(toast(state, text));
  },
  dismissToast() {
    set({ ...state, toast: undefined });
  },
};

/** Mock actions answer at once, and live ones after the server does. */
export type Maybe<T> = T | Promise<T>;

/** The mock planner ends its run with a proposal, a few ticks after it starts. */
function finishMockPlanner(run: Run): void {
  const events = state.runEvents[run.id] ?? [];
  if (events.length < 4) {
    set({ ...state, runEvents: { ...state.runEvents, [run.id]: [...events, { t: nowIso(), type: "tool", name: "Read", arg: "README.md" }, { t: nowIso(), type: "tool_result", ok: true, summary: "120 lines" }] } });
    return;
  }
  const pid = `pp-${(0x2b3c4d5e + state.proposals.length).toString(16).padStart(8, "0")}`;
  const proposal: ProposalView = {
    ...clone(mock.proposals[0]!), id: pid, run: run.id, revision: 1, ts: nowIso(), hash: pid.slice(3).repeat(8),
  };
  proposal.content.title = (run.prompt ?? "New plan").trim().split("\n")[0]!.slice(0, 80);
  let next: State = {
    ...state,
    proposals: [proposal, ...state.proposals], proposalHistory: remember(state.proposalHistory, [proposal]),
    runs: state.runs.map((r) => (r.id === run.id ? { ...r, status: "done", finished: nowIso(), turns: 12, detail: `PROPOSED: ${pid}` } : r)),
    runEvents: { ...state.runEvents, [run.id]: [...events,
      { t: nowIso(), type: "tool", name: "mcp__workbench__propose_plan", arg: proposal.content.title },
      { t: nowIso(), type: "result", status: "done", text: `PROPOSED: ${pid}` }] },
  };
  next = withAudit(next, `agent:${run.workbench}`, "proposed plan", proposal.content.title, pid);
  set(toast(next, "The planner has a proposal ready"));
}

export interface CreateInput {
  name: string; mode: WorkbenchMode; grants: RepoGrant[]; github: GithubAuth; allow: string[]; logOnly: boolean;
  credentials: { name: string; envVar: string }[];
  variables?: EnvVariable[];
  startIssue?: { repo: string; number: number; title: string };
  startPrompt?: string;
  /** Undefined: Claude Code's default. Headless only. */
  model?: string;
  /** Show this port at the workbench's preview address. */
  preview?: number;
  /** Link to a plan: its setup is used, and a headless one becomes the scheduler's target. */
  plan?: string;
}

/** `model`: this run only; undefined uses the workbench's. */
export interface RunTarget { issue?: { repo: string; number: number; title: string }; prompt?: string; model?: string }

function mockStartRun(workbench: string, repo: string, issue: number | undefined, title: string, prompt?: string, model?: string): string {
  const id = `r-${100 + state.runs.length + 1}`;

  const run: Run = {
    id, workbench, repo, issue, issueTitle: title, prompt, kind: issue ? "issue" : "prompt", status: "running",
    prs: [], startedBy: "user", started: nowIso(), model: model ?? "claude-sonnet-5-5", turns: 0,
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
}

function mockCreateWorkbench(input: CreateInput): void {
  const linked = input.plan ? state.plans.find((p) => p.id === input.plan) : undefined;
  if (linked?.recommended) {
    input = { ...input, grants: linked.recommended.grants, allow: linked.recommended.hosts,
      credentials: linked.recommended.credentials, variables: linked.recommended.variables, logOnly: !!linked.recommended.logOnly };
  }
  const repos = input.grants.map((g) => g.repo);
  const wb: Workbench = {
    name: input.name, mode: input.mode, plan: linked?.id, state: "starting", repos, grants: input.grants, github: input.github,
    credentials: input.credentials.map((c) => ({ ...c, addedBy: linked ? "plan" as const : "user" as const })),
    variables: input.variables ?? [],
    gateway: "running", memoryMb: input.mode === "interactive" ? 1536 : 1024, created: nowIso(),
    logOnly: input.logOnly, allow: input.allow.map((host) => ({ host, addedBy: "user" })),
    ...(input.model ? { model: input.model } : {}),
    ...(input.preview ? { preview: { port: input.preview, url: `https://pv-${input.name}.boopernet.dev`, addedBy: "user" as const } } : {}),
    loggedIn: input.mode === "interactive" ? false : undefined,
  };
  let next: State = { ...state, workbenches: [...state.workbenches, wb] };
  if (linked && input.mode === "headless" && !linked.workbench) {
    next = { ...next, plans: next.plans.map((p) => (p.id === linked.id ? { ...p, workbench: input.name } : p)) };
  }
  next = withAudit(next, "you", "created workbench", input.name + (linked ? ` (plan ${linked.title})` : ""),
      `${input.mode}, ${input.grants.map((g) => `${g.repo} (${summary(g)})`).join("; ")}, github=${input.github}`
      + `${input.credentials.length ? `, credentials: ${input.credentials.map((c) => `${c.name} as ${c.envVar}`).join(", ")}` : ""}`
      + `${input.logOnly ? ", log-only" : ""}`);
  set(toast(next, `Creating ${input.name}…`));
  setTimeout(() => {
      set({ ...state, workbenches: state.workbenches.map((w) => (w.name === input.name ? { ...w, state: "idle" } : w)) });
      const s = input.startIssue;
      if (s || input.startPrompt) {
        mockStartRun(input.name, s?.repo ?? input.grants[0]?.repo ?? "", s?.number, s?.title ?? input.startPrompt!.split("\n")[0]!.slice(0, 120), input.startPrompt, input.model);
      }
    }, 1500);
}

/** Make a workbench match a plan setup: repos/permissions, hosts, credentials. */
function applySetup(wb: string, setup: WorkbenchSpec): void {
  const next: State = {
    ...state,
    workbenches: state.workbenches.map((w) => {
      if (w.name !== wb) return w;
      // Keep hosts approved by request; replace the rest with the setup's.
      const fromRequests = w.allow.filter((a) => a.addedBy === "request" && !setup.hosts.includes(a.host));
      return {
        ...w,
        grants: setup.grants, repos: setup.grants.map((g) => g.repo),
        allow: [...setup.hosts.map((host) => ({ host, addedBy: "user" as const })), ...fromRequests],
        credentials: setup.credentials.map((c) => ({ ...c, addedBy: "plan" as const })),
        logOnly: !!setup.logOnly,
      };
    }),
  };
  set(next);
}

/** Resuming continues the same run: a new round, appended to its log. */
function startResume(s: State, runId: string, message: string): State {
  const prev = s.runs.find((r) => r.id === runId);
  if (!prev) return s;
  let next: State = {
    ...s,
    runs: s.runs.map((r) => (r.id === runId
      ? { ...r, status: "running" as const, finished: undefined, detail: undefined, rounds: (r.rounds ?? 1) + 1 } : r)),
    runEvents: {
      ...s.runEvents,
      [runId]: [
        ...(s.runEvents[runId] ?? []),
        { t: nowIso(), type: "workbench", msg: "resumed" },
        { t: nowIso(), type: "text", text: `You: ${message}` },
      ],
    },
    workbenches: s.workbenches.map((w) => (w.name === prev.workbench ? { ...w, state: "running", currentRunId: runId } : w)),
    plans: s.plans.map((p) => (p.id === prev.planId ? {
      ...p, scheduler: "running", note: undefined,
      issues: p.issues.map((i) => (i.runId === runId ? { ...i, state: "running" } : i)),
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

export type Approval = "draft" | "approved" | "changed";

export function approvalOf(i: PlanIssue): Approval {
  if (i.approval) return i.approval;
  if (!i.approved) return "draft";
  return sameContent(i, i.approved.content) ? "approved" : "changed";
}

export function issueOf(s: State, planId: string, ref: string): PlanIssue | undefined {
  return queueById(s, planId)?.issues.find((i) => i.ref === ref);
}

/** Where to move an issue: another plan, or the standalone queue with a workbench. */
export type MoveTarget = { plan: string; priority: PlanIssue["priority"] } | { workbench: string; priority: PlanIssue["priority"] };

/** A plan, or a standalone issue as a queue of one: what the issue page needs. */
export interface IssueQueue {
  id: string;
  kind: "plan" | "standalone";
  title: string;
  workbench: string;
  scheduler: "running" | "paused";
  issues: PlanIssue[];
  plan?: Plan;
  standalone?: StandaloneIssue;
}

export function queueById(s: State, id: string): IssueQueue | undefined {
  if (id.startsWith("si-")) {
    const q = s.standalone.find((x) => x.id === id);
    return q && {
      id: q.id, kind: "standalone", title: "Standalone issues", workbench: q.workbench, scheduler: q.scheduler,
      issues: q.issue ? [q.issue] : [], standalone: q,
    };
  }
  const p = s.plans.find((x) => x.id === id);
  return p && { id: p.id, kind: "plan", title: p.title, workbench: p.workbench, scheduler: p.scheduler, issues: p.issues, plan: p };
}

/** Every issue in a plan or the standalone queue, with its queue's ID. */
export function queuedIssues(s: State): { queue: string; issue: PlanIssue }[] {
  return [
    ...s.plans.flatMap((p) => p.issues.map((issue) => ({ queue: p.id, issue }))),
    ...s.standalone.flatMap((q) => (q.issue ? [{ queue: q.id, issue: q.issue }] : [])),
  ];
}

/** Issues whose GitHub version differs from what you approved. */
export function changedIssues(s: State): { plan: string; issue: PlanIssue }[] {
  return queuedIssues(s).filter(({ issue: i }) => !isClosed(i) && approvalOf(i) === "changed").map(({ queue, issue }) => ({ plan: queue, issue }));
}

/** Runs that ended without a PR, on issues that are still open: you check them and mark them done. */
export function finishedIssues(s: State): { plan: string; issue: PlanIssue }[] {
  return queuedIssues(s).filter(({ issue: i }) => i.state === "review" && i.result === "done").map(({ queue, issue }) => ({ plan: queue, issue }));
}

/** Closed on GitHub, whether or not that counts as done. */
export const isClosed = (i: PlanIssue): boolean => i.state === "done" || i.state === "closed";

const PRIO = { P0: 0, P1: 1, P2: 2 } as const;

/** Scheduler order: priority, then position in the plan (the Project order). */
export function queueOrder(issues: PlanIssue[]): PlanIssue[] {
  return issues.map((i, pos) => ({ i, pos })).sort((a, b) => PRIO[a.i.priority] - PRIO[b.i.priority] || a.pos - b.pos).map((x) => x.i);
}

/** Whether the scheduler may start an issue on its own. */
export function schedulable(i: PlanIssue): { ok: boolean; why?: string } {
  if (i.state !== "ready") return { ok: false, why: i.why ?? i.state };
  const a = approvalOf(i);
  if (a === "draft") return { ok: false, why: "not approved yet" };
  if (a === "changed") return { ok: false, why: "changed since approval" };
  return { ok: true };
}

/** Proposals waiting for you: not accepted or rejected yet. */
export const openProposals = (s: State): ProposalView[] => s.proposals.filter((p) => p.status === "draft");

/**
 * PRs waiting for your review: none has been made on their current commit,
 * and the run that opened them isn't still going (it may push more).
 */
export function pullsToReview(s: State): PullRequest[] {
  return s.pulls.filter((p) => p.reviewState === "review-needed"
    && !(p.runId && s.runs.some((r) => r.id === p.runId && r.workbench === p.workbench && r.status === "running")));
}

/** What is waiting on you in one workbench, and what you have decided there. */
export function workbenchActions(s: State, wb: string) {
  const pending = s.requests.filter((r) => r.workbench === wb && r.state === "pending");
  const decided = s.requests.filter((r) => r.workbench === wb && r.state !== "pending")
    .sort((a, b) => (b.decidedAt ?? "").localeCompare(a.decidedAt ?? ""));
  const blocked = s.runs.filter((r) => r.workbench === wb && r.status === "blocked");
  const pulls = pullsToReview(s).filter((p) => p.workbench === wb);
  const finished = finishedIssues(s).filter((c) => s.runs.find((r) => r.id === c.issue.runId)?.workbench === wb);
  return { pending, decided, blocked, pulls, finished, count: pending.length + blocked.length + pulls.length + finished.length };
}

export function inboxCount(s: State): number {
  return s.requests.filter((r) => r.state === "pending").length
    + changedIssues(s).length + finishedIssues(s).length + s.unplanned.length
    + openProposals(s).length
    + pullsToReview(s).length
    + s.deployments.filter((d) => d.state === "waiting").length
    + s.runs.filter((r) => r.status === "blocked").length;
}

/**
 * Whether the scheduler may start another run now: fewer than the maximum
 * are going, and every window is below its reserve.
 */
export function quotaCheck(u: UsageReading): { ok: boolean; reason: string } {
  if (u.holding) return { ok: false, reason: u.holding.replace(/\.$/, "") };
  const max = u.settings.maxRuns;
  if (u.running >= max) return { ok: false, reason: `${u.running} of ${max} runs are going. The next one starts when one ends` };
  if (u.source === "unknown") return { ok: false, reason: "No current usage reading. It's checked when an issue is ready" };
  const full = u.windows.find((w) => w.usedPct >= 100 - w.reservePct);
  if (full) return { ok: false, reason: `${full.label} is ${full.usedPct}% used, into the ${full.reservePct}% kept for you` };
  return { ok: true, reason: `Below the reserve, and ${u.running} of ${max} runs going` };
}
