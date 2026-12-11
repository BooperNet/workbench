// Live mode: talk to the control plane. boot() tries /api/state; when it
// answers, server data replaces the live slices of the store and the actions
// below replace the mock ones. Phases that aren't built yet (deployments,
// interactive workbenches) stay empty in live mode.
// `?mock` in the URL keeps the mockup.
import type { LabLimits, LabRun, LabView, ServiceAction, ServicesView, AgentRequest, AuditEntry, Credential, EgressEntry, IssueContent, ManagedRepo, NetworkRule, NotifyInfo, Plan, PlanIssue, ProjectInfo, PullRequest, StandaloneIssue, UsageReading, Run, RunEvent, Workbench, WorkbenchSpec } from "../shared/types";
import type { IssueView, PlanView, StandaloneView, UnplannedView, UsageView } from "../server/plan-ops";
import type { AcceptEditsInput, AcceptInput, ProposalView } from "../server/planner";
import { remember } from "./proposal";
import { readingProblem, WINDOWS } from "../server/schedule-usage";
import { actions, getState, setState, toast, type CreateInput, type State } from "./store";

interface Snapshot {
  live: true;
  me: { email: string; github?: string; canConnect: boolean };
  workbenches: Workbench[];
  runs: Run[];
  requests: AgentRequest[];
  notify: NotifyInfo;
  credentials: Credential[];
  rules: NetworkRule[];
  repos: ManagedRepo[];
  pulls: PullRequest[];
  egress: EgressEntry[];
  audit: AuditEntry[];
  plans: PlanView[];
  standalone: StandaloneView[];
  unplanned: UnplannedView[];
  usage: UsageView;
  proposals: ProposalView[];
  planner: { workbench: string; exists: boolean; repos: string[] };
  errors: string[];
}

export class ApiError extends Error {}

async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: body !== undefined ? { "Content-Type": "application/json" } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    // Not JSON: a proxy's error page (Cloudflare, Access login). Never show its HTML.
    data = { error: `${res.status} ${res.statusText || "error"} from ${/<html/i.test(text) ? "the proxy" : "the server"}` };
    if (res.ok) throw new ApiError(`unexpected response (${res.status}); reload the page`);
  }
  if (!res.ok) throw new ApiError((data as { error?: string }).error ?? `${res.status}`);
  return data as T;
}

function toIssue({ attempt, approved, ...i }: IssueView): PlanIssue {
  return {
    ...i, approved: approved && { content: { title: approved.content.title, body: approved.content.body, blockedBy: approved.content.blockedBy }, at: approved.at, by: "you" as const },
    runId: attempt?.runId, actual: attempt?.actual,
    // Attempts from before "done" and "PR" were told apart have no result; the page then doesn't guess.
    ...(i.state === "review" && attempt?.result ? { result: attempt.result } : {}),
    why: attempt?.error && i.state === "failed" ? `${i.why ?? ""} (${attempt.error})`.trim() : i.why,
  };
}

export function toPlan(p: PlanView): Plan {
  return {
    id: p.id, title: p.title, body: p.body, hash: p.hash, parent: p.parent, project: p.project?.title ?? "", projectUrl: p.project?.url,
    workbench: p.workbench, recommended: p.setup, scheduler: p.scheduler, note: p.note, error: p.error,
    issues: p.issues.map(toIssue),
  };
}

export function toStandalone(q: StandaloneView): StandaloneIssue {
  return {
    id: q.id, repo: q.repo, number: q.number, workbench: q.workbench, priority: q.priority, scheduler: q.scheduler, note: q.note, error: q.error,
    ...(q.issue ? { issue: toIssue(q.issue) } : {}),
  };
}

export function toUsage(u: UsageView, now = Date.now()): UsageReading {
  const { reading, settings, holding, running } = u;
  const problem = readingProblem(reading, now);
  return {
    source: problem ? "unknown" : "reported", updated: reading?.at ?? "", holding, settings, running,
    // An old reading is still shown, but not used to schedule anything.
    windows: !reading || problem === "missing" ? [] : WINDOWS.map((w) => ({
      label: w === "five_hour" ? "5-hour window" : "Weekly",
      usedPct: Math.round(reading.windows[w].used * 100), resetsAt: reading.windows[w].resetsAt,
      reservePct: settings.reservePct[w],
    })),
  };
}

function apply(snap: Snapshot): void {
  const plans = snap.plans.map(toPlan);
  setState((s) => ({
    ...s,
    live: { me: snap.me, errors: snap.errors, at: Date.now(), busy: s.live?.busy ?? 0 },
    workbenches: snap.workbenches.map((w) => ({ ...w, plan: plans.find((p) => p.workbench === w.name)?.id })),
    plans,
    standalone: snap.standalone.map(toStandalone),
    unplanned: snap.unplanned.map(({ ref: _, ...x }) => x),
    usage: toUsage(snap.usage),
    runs: snap.runs,
    requests: snap.requests,
    notify: snap.notify,
    credentials: snap.credentials,
    rules: snap.rules,
    repos: snap.repos,
    pulls: snap.pulls,
    egress: snap.egress,
    audit: snap.audit,
    proposals: snap.proposals,
    proposalHistory: remember(s.proposalHistory, snap.proposals),
    planner: snap.planner,
    // Not live yet (later phases).
    deployments: [],
  }));
}

let refreshing: Promise<void> | undefined;

export function refresh(): Promise<void> {
  refreshing ??= api<Snapshot>("GET", "/api/state").then(apply).finally(() => { refreshing = undefined; });
  return refreshing;
}

const say = (text: string) => setState((s) => toast(s, text));
const busy = (d: number) => setState((s) => (s.live ? { ...s, live: { ...s.live, busy: Math.max(0, s.live.busy + d) } } : s));

/** Run an API call with a pending toast, then refresh. Errors become toasts. */
async function act<T>(pending: string | undefined, f: () => Promise<T>, done?: (v: T) => string | undefined): Promise<T | undefined> {
  if (pending) say(pending);
  busy(1);
  try {
    const v = await f();
    await refresh().catch(() => undefined);
    const msg = done?.(v);
    if (msg) say(msg);
    return v;
  } catch (e) {
    say(`Failed: ${(e as Error).message}`);
    await refresh().catch(() => undefined);
    return undefined;
  } finally {
    busy(-1);
  }
}

const wbOf = (name: string) => getState().workbenches.find((w) => w.name === name);
const runOf = (id: string) => getState().runs.find((r) => r.id === id);
const enc = encodeURIComponent;

function setup(name: string, patch: Partial<WorkbenchSpec>, pending: string, done: string) {
  return act(pending, () => api<{ applied: string }>("PUT", `/api/workbenches/${enc(name)}/setup`, patch), ({ applied }) => ({
    live: `${done} (live)`,
    restarted: `${done}; gateway restarted`,
    pending: `${done}; applies when the workbench starts`,
    "next-run": `${done}; applies after the current run`,
  }[applied] ?? done));
}

/**
 * The setup's own entries. Saving a setup replaces these lists, so approved
 * requests must stay out of them or they would lose their expiry.
 */
const ownHosts = (w: Workbench) => w.allow.filter((a) => a.addedBy === "user").map((a) => a.host);
const ownCredentials = (w: Workbench) =>
  w.credentials.filter((c) => c.addedBy === "user").map(({ name, envVar }) => ({ name, envVar }));

function revoke(name: string, id: string, what: string) {
  return act("Revoking…", () => api("DELETE", `/api/workbenches/${enc(name)}/additions/${enc(id)}`), () => `${what} revoked`);
}

const notLive = (what: string) => () => { say(`${what} isn't live yet`); };

const liveActions: Partial<typeof actions> = {
  async createWorkbench(input: CreateInput) {
    const spec: WorkbenchSpec = { grants: input.grants, hosts: input.allow, credentials: input.credentials, variables: input.variables ?? [], logOnly: input.logOnly };
    const w = await act(`Creating ${input.name}…`, () => api<Workbench>("POST", "/api/workbenches", {
      name: input.name, spec, mode: input.mode,
      ...(input.model ? { model: input.model } : {}),
      ...(input.preview ? { preview: input.preview } : {}),
      ...(input.startIssue ? { startIssue: { repo: input.startIssue.repo, number: input.startIssue.number } } : {}),
      ...(input.startPrompt ? { startPrompt: input.startPrompt } : {}),
    }), (wb) => `${wb.name} is ready${input.startIssue || input.startPrompt ? "; run started" : ""}`);
    return !!w;
  },
  async startRun(workbench, t) {
    const body = { ...(t.issue ? { repo: t.issue.repo, issue: t.issue.number } : {}), ...(t.prompt ? { prompt: t.prompt } : {}), ...(t.model ? { model: t.model } : {}) };
    const what = t.issue ? `#${t.issue.number}` : "your prompt";
    const r = await act(`Starting a run for ${what}…`, () => api<Run>("POST", `/api/workbenches/${enc(workbench)}/runs`, body),
      () => `Started run for ${what}`);
    return r?.id;
  },
  resume(runId, message) {
    const run = runOf(runId);
    if (!run) return;
    void act("Resuming…", () => api<Run>("POST", `/api/workbenches/${enc(run.workbench)}/runs/${enc(runId)}/resume`, { message }),
      () => "Resumed with your answer");
  },
  stopRun(runId) {
    const run = runOf(runId);
    if (!run) return;
    void act("Stopping run…", () => api("POST", `/api/workbenches/${enc(run.workbench)}/runs/${enc(runId)}/stop`, {}), () => "Run stopped");
  },
  setPower(name, on) {
    void act(on ? `Starting ${name}…` : `Stopping ${name}…`, () => api("POST", `/api/workbenches/${enc(name)}/power`, { on }),
      () => `${name} ${on ? "started" : "stopped"}`);
  },
  setModel(name, model) {
    void act(undefined, () => api("POST", `/api/workbenches/${enc(name)}/model`, { model: model ?? null }),
      () => `${name}: ${model ?? "Claude Code's default model"} from the next run`);
  },
  setPreview(name, port) {
    void act(undefined, () => api<{ url?: string; running: boolean }>("POST", `/api/workbenches/${enc(name)}/preview`, { port }),
      (r) => (port === null ? `${name}: preview off` : `${name}: port ${port} at ${r.url}${r.running ? "" : " when it runs"}`));
  },
  setLogOnly(name, logOnly) {
    void act(undefined, () => api("POST", `/api/workbenches/${enc(name)}/log-only`, { logOnly }),
      () => (logOnly ? "Gateway is log-only: everything allowed" : "Gateway enforcing"));
  },
  async destroyWorkbench(name) {
    const r = await act(`Destroying ${name}…`, () => api("DELETE", `/api/workbenches/${enc(name)}`), () => `${name} destroyed; logs archived`);
    return !!r;
  },
  setGrants(name, grants) {
    void setup(name, { grants }, "Saving permissions…", `${name}: permissions saved`);
  },
  setVariables(name, variables) {
    void act("Saving variables…", () => api("PUT", `/api/workbenches/${enc(name)}/setup`, { variables }),
      () => `${name}: variables saved; they apply from the next round`);
  },
  allowHost(name, host) {
    const w = wbOf(name);
    if (!w) return;
    void setup(name, { hosts: [...new Set([...ownHosts(w), host])] }, `Allowing ${host}…`, `${host} allowed for ${name}`);
  },
  disallowHost(name, host) {
    const w = wbOf(name);
    if (!w) return;
    const added = w.allow.find((a) => a.host === host && a.addedBy === "request");
    if (added?.requestId) { void revoke(name, added.requestId, host); return; }
    void setup(name, { hosts: ownHosts(w).filter((h) => h !== host) }, `Removing ${host}…`, `${host} removed from ${name}`);
  },
  attachCredential(name, cred, envVar) {
    const w = wbOf(name);
    if (!w) return;
    const credentials = [...ownCredentials(w).filter((c) => c.name !== cred), { name: cred, envVar }];
    void setup(name, { credentials }, `Attaching ${cred}…`, `${cred} attached as ${envVar}`);
  },
  detachCredential(name, cred) {
    const w = wbOf(name);
    if (!w) return;
    const added = w.credentials.find((c) => c.name === cred && c.addedBy === "request");
    if (added?.requestId) { void revoke(name, added.requestId, cred); return; }
    const credentials = ownCredentials(w).filter((c) => c.name !== cred);
    void setup(name, { credentials }, `Detaching ${cred}…`, `${cred} detached`);
  },
  renameCredentialEnv(name, cred, envVar) {
    const w = wbOf(name);
    if (!w) return;
    if (w.credentials.some((c) => c.name === cred && c.addedBy === "request")) {
      say("Approved through a request: its variable can't be renamed");
      return;
    }
    const credentials = ownCredentials(w).map((c) => ({ name: c.name, envVar: c.name === cred ? envVar : c.envVar }));
    void setup(name, { credentials }, `Renaming…`, `${cred} is now ${envVar}`);
  },
  addRule(host, tier, note) {
    void act(undefined, () => api("POST", "/api/rules", { host, tier, note }),
      () => (tier === "base" ? `${host} allowed for every workbench` : `${host} added to the library`));
  },
  updateRule(host, patch, keepOn = false) {
    void act(undefined, () => api("PATCH", `/api/rules/${enc(host)}`, { ...patch, keepOn }), () => `${patch.host ?? host} updated`);
  },
  deleteRule(host) {
    void act(undefined, () => api("DELETE", `/api/rules/${enc(host)}`), () => `${host} deleted`);
  },
  createCredential(c, value) {
    void act(`Storing ${c.name}…`, () => api("POST", "/api/credentials", {
      credential: { name: c.name, description: c.description, envVar: c.envVar, delivery: c.delivery, hosts: c.hosts, header: headerName(c.header), scope: c.scope },
      value,
    }), () => `${c.name} stored`);
  },
  updateCredential(name, patch) {
    const { header, ...rest } = patch;
    void act(undefined, () => api("PATCH", `/api/credentials/${enc(name)}`, { ...rest, ...(header !== undefined ? { header: headerName(header) } : {}) }),
      () => `${name} updated`);
  },
  rotateCredential(name, value) {
    void act(`Replacing ${name}…`, () => api("POST", `/api/credentials/${enc(name)}/rotate`, { value }), () => `${name}: new value stored`);
  },
  deleteCredential(name) {
    void act(undefined, () => api("DELETE", `/api/credentials/${enc(name)}`), () => `${name} deleted`);
  },
  reviewPr(repo, number, kind, head, comment) {
    const pending = { approve: "Approving…", merge: "Approving and merging…", "send-back": "Sending back…" }[kind];
    void act(pending, () => api<{ message: string }>("POST", `/api/pulls/${repo}/${number}/review`, { kind, head, comment }), (r) => r.message);
  },
  closePr(repo, number, comment) {
    void act("Closing…", () => api<{ message: string }>("POST", `/api/pulls/${repo}/${number}/close`, comment ? { comment } : {}), (r) => r.message);
  },
  loadIssues(repo) {
    if (loadedIssues.has(repo)) return;
    loadedIssues.add(repo);
    const [owner, name] = repo.split("/");
    void api<{ number: number; title: string }[]>("GET", `/api/repos/${enc(owner!)}/${enc(name!)}/issues`)
      .then((issues) => setState((s) => ({ ...s, openIssues: { ...s.openIssues, [repo]: issues } })))
      .catch(() => { loadedIssues.delete(repo); });
  },
  watchRun(id) {
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      const run = runOf(id);
      if (!run || stop) return;
      try {
        const r = await api<{ run: Run; events: RunEvent[] }>("GET", `/api/workbenches/${enc(run.workbench)}/runs/${enc(id)}`);
        setState((s) => ({ ...s, runEvents: { ...s.runEvents, [id]: r.events }, runs: s.runs.map((x) => (x.id === id ? r.run : x)) }));
        if (r.run.status === "running" && !stop) timer = setTimeout(tick, 2500);
        else if (r.run.status !== "running") void refresh();
      } catch { if (!stop) timer = setTimeout(tick, 5000); }
    };
    void tick();
    return () => { stop = true; if (timer) clearTimeout(timer); };
  },
  decide(id, d) {
    const r = getState().requests.find((x) => x.id === id);
    if (!r) return;
    const question = r.kind === "question";
    const note = question ? (d.approve ? "Answer sent" : "Question dismissed") : d.approve ? "Approved" : "Denied";
    void act(question ? "Sending…" : d.approve ? "Approving…" : "Denying…",
      () => api<{ applied: string }>("POST", `/api/workbenches/${enc(r.workbench)}/requests/${enc(id)}/decision`, d),
      ({ applied }) => (d.approve && applied === "next-run" ? `${note}; applies when the run resumes` : note));
  },
  revoke(workbench, requestId) {
    void revoke(workbench, requestId, "Access");
  },
  setNotify(action) {
    const done = { on: "Notifications on", off: "Notifications off", "new-topic": "New topic: subscribe to it again", test: "Test sent" }[action];
    void act(action === "test" ? "Sending…" : undefined, () => api("POST", "/api/notify", { action }), () => done);
  },
  async createPlan(input) {
    const r = await act("Creating the plan…", () => api<{ id: string; warning?: string }>("POST", "/api/plans", {
      title: input.title, body: input.body, repo: input.repo, setup: input.setup,
      project: input.projectId ? { id: input.projectId } : { title: input.project },
      workbench: { name: input.workbench, create: input.newWorkbench },
    }), (v) => v.warning ?? `Plan created: ${input.title}`);
    return r?.id;
  },
  updatePlan(id, patch, hash) {
    const plan = getState().plans.find((p) => p.id === id);
    if (!plan || !hash) { say("The plan hasn't been read from GitHub yet"); return; }
    void act("Saving…", () => api("PATCH", `/api/plans/${enc(id)}`, { title: patch.title ?? plan.title, body: patch.body ?? plan.body, hash }),
      () => "Plan saved to GitHub");
  },
  async closePlan(id, reason, destroyWorkbench) {
    const pending = { completed: "Completing the plan…", not_planned: "Deleting the plan…", forget: "Removing the plan…" }[reason];
    return !!(await act(pending, () => api<{ message: string }>("POST", `/api/plans/${enc(id)}/close`, { reason, destroyWorkbench }), (r) => r.message));
  },
  updatePlanSetup(id, spec) {
    void act("Saving the setup…", () => api("PUT", `/api/plans/${enc(id)}/setup`, spec), () => "Setup saved and applied");
  },
  linkWorkbench(workbench, id) {
    void act("Linking…", () => api("POST", `/api/plans/${enc(id)}/link`, { workbench }), () => `${workbench} now uses the plan's setup`);
  },
  unlinkWorkbench(workbench) {
    const plan = getState().plans.find((p) => p.workbench === workbench);
    if (!plan) return;
    void act("Unlinking…", () => api("POST", `/api/plans/${enc(plan.id)}/unlink`, {}), () => `${workbench} is standalone; the plan is paused`);
  },
  setScheduler(id, scheduler) {
    const single = id.startsWith("si-");
    void act(undefined, () => api("POST", `/api/plans/${enc(id)}/scheduler`, { scheduler }),
      () => (single ? (scheduler === "running" ? "Queued again" : "On hold") : scheduler === "running" ? "Scheduler running" : "Scheduler paused"));
  },
  setUsageSettings(settings) {
    void act(undefined, () => api("PUT", "/api/scheduler/usage", settings), () => "Usage settings saved");
  },
  loadProjects() {
    void api<ProjectInfo[]>("GET", "/api/projects").then((projects) => setState((s) => ({ ...s, projects })), (e) => say(`Projects: ${(e as Error).message}`));
  },
  async createIssue(id, repo, content, priority) {
    const r = await act("Creating the issue…", () => api<{ ref: string }>("POST", `/api/plans/${enc(id)}/issues`, { repo, ...fields(content), priority }),
      (v) => `Created ${v.ref}`);
    return r?.ref;
  },
  async editIssue(id, ref, content, priority, hash) {
    const r = await act("Saving…", () => api("POST", `/api/plans/${enc(id)}/issues/edit`, { ref, hash, ...fields(content), priority }),
      () => "Saved to GitHub and approved");
    return !!r;
  },
  approveIssue(id, ref, hash) {
    void act("Approving…", () => api("POST", `/api/plans/${enc(id)}/issues/approve`, { ref, hash }), () => `${ref} approved`);
  },
  revertIssue(id, ref, hash) {
    void act("Reverting…", () => api("POST", `/api/plans/${enc(id)}/issues/revert`, { ref, hash }), () => `${ref} reverted on GitHub`);
  },
  async removeIssue(id, ref) {
    return !!(await act("Removing…", () => api("POST", `/api/plans/${enc(id)}/issues/remove`, { ref }),
      () => (id.startsWith("si-") ? `${ref} is unplanned again` : `${ref} removed from the plan`)));
  },
  async closeIssue(id, ref, reason, hash) {
    return !!(await act(reason === "completed" ? "Marking as done…" : "Deleting…",
      () => api("POST", `/api/plans/${enc(id)}/issues/close`, { ref, hash, reason }),
      () => (reason === "completed" ? `${ref} is done` : `${ref} closed as not planned`)));
  },
  async moveIssue(id, ref, to, hash) {
    const r = await act("Moving…", () => api<{ id: string }>("POST", `/api/plans/${enc(id)}/issues/transfer`, { ref, hash, to }), () => `${ref} moved`);
    return r?.id;
  },
  async addStandalone(repo, number, workbench, priority, hash) {
    const r = await act("Adding…", () => api<{ id: string }>("POST", "/api/standalone", { ref: `${repo}#${number}`, hash, workbench, priority }),
      () => `Approved and queued in ${workbench}`);
    return r?.id;
  },
  move(id, ref, dir) {
    void act("Moving…", () => api("POST", `/api/plans/${enc(id)}/issues/move`, { ref, dir: dir < 0 ? "up" : "down" }));
  },
  async runIssue(id, ref) {
    const r = await act(`Starting ${ref}…`, () => api<{ id: string }>("POST", `/api/plans/${enc(id)}/issues/run`, { ref }), () => `Started ${ref}`);
    return r?.id;
  },
  triageAdd(repo, number, plan, priority, blockedBy, hash) {
    void act("Adding…", () => api("POST", "/api/unplanned/add", { ref: `${repo}#${number}`, hash, plan, priority, blockedBy }),
      () => "Approved and added to the plan");
  },
  triageDismiss(repo, number, hash) {
    void act("Closing…", () => api("POST", "/api/unplanned/dismiss", { ref: `${repo}#${number}`, hash }), () => "Closed as not planned");
  },
  async startPlanner(brief, repos) {
    const r = await act("Starting the planner…", () => api<Run>("POST", "/api/planner/runs", { brief, repos }), () => "Planner started");
    return r?.id;
  },
  async refineProposal(id, feedback) {
    return !!(await act("Asking for changes…", () => api("POST", `/api/planner/proposals/${enc(id)}/refine`, { feedback }),
      () => "The planner is revising the proposal"));
  },
  async acceptProposal(id, input: AcceptInput) {
    const r = await act("Creating the plan…", () => api<{ plan: string }>("POST", `/api/planner/proposals/${enc(id)}/accept`, input),
      () => `Plan created: ${input.title}`);
    return r?.plan;
  },
  async startRefinement(brief, ref) {
    const r = await act("Starting the planner…", () => api<Run>("POST", "/api/planner/refinements", { brief, ref }), () => "Planner started");
    return r?.id;
  },
  async acceptEdits(id, input: AcceptEditsInput) {
    const r = await act("Applying the changes…", () => api<{ plan: string }>("POST", `/api/planner/proposals/${enc(id)}/accept-edits`, input),
      () => "Changes applied");
    return r?.plan;
  },
  async rejectProposal(id) {
    return !!(await act("Rejecting…", () => api("POST", `/api/planner/proposals/${enc(id)}/reject`, {}), () => "Proposal rejected"));
  },
  decideDeployment: notLive("Deployments (Phase 6)"),
  async startLogin(name) {
    const r = await act("Starting the login…", () => api<{ url: string }>("POST", `/api/workbenches/${enc(name)}/login`, {}));
    return r?.url;
  },
  async submitLogin(name, code) {
    const r = await act(undefined, () => api<{ loggedIn: boolean }>("POST", `/api/workbenches/${enc(name)}/login/code`, { code }),
      () => `${name} is logged in`);
    return !!r?.loggedIn;
  },
  cancelLogin(name) {
    void api("DELETE", `/api/workbenches/${enc(name)}/login`).catch(() => undefined);
  },
  async consoleScreen(name) {
    try {
      return await api<{ screen: string; loggedIn: boolean }>("GET", `/api/workbenches/${enc(name)}/console`);
    } catch {
      return undefined;
    }
  },
  async consoleKey(name, key) {
    await act(undefined, () => api("POST", `/api/workbenches/${enc(name)}/console/keys`, { key }));
  },
  tick: () => {},
};

/** Only what the API takes: forms can pass a whole issue. */
function fields(c: IssueContent): IssueContent {
  return { title: c.title, body: c.body, blockedBy: c.blockedBy };
}

const loadedIssues = new Set<string>();

/** The UI edits headers as "Authorization: Bearer {}"; the server stores the name. */
function headerName(h?: string): string | undefined {
  if (!h) return undefined;
  return h.split(":")[0]!.trim() || undefined;
}

// --- the autonomous lab ---------------------------------------------------------

export const lab = {
  view: () => api<LabView>("GET", "/api/lab"),
  run: (name: string) => api<{ events: RunEvent[]; state: "running" | "finished" | "unknown"; summary?: LabRun["summary"] }>("GET", `/api/lab/runs/${enc(name)}`),
  power: (action: "start" | "stop") => api<{ id: string }>("POST", "/api/lab/power", { action }),
  limits: (limits: Partial<Omit<LabLimits, "nightHours">>) => api<{ id: string }>("POST", "/api/lab/limits", limits),
};

// --- services ------------------------------------------------------------------

export const services = {
  view: () => api<ServicesView>("GET", "/api/services"),
  power: (id: string, action: ServiceAction) => act(
    { stop: `Stopping ${id}…`, start: `Starting ${id}…`, restart: `Restarting ${id}…` }[action],
    () => api<{ ok: true }>("POST", `/api/services/${enc(id)}/power`, { action }),
    () => ({ stop: `Stopped ${id}`, start: `Started ${id}`, restart: `Restarted ${id}` }[action])),
  propose: (app: string, commit?: string) => act(undefined,
    () => api<{ id: string }>("POST", `/api/services/${enc(app)}/propose`, commit ? { commit } : {}),
    () => `Asked the release bot for a ${app} release PR`),
};

export async function disconnectGithub(): Promise<void> {
  await act(undefined, () => api("POST", "/api/github/disconnect", {}), () => "GitHub disconnected");
}

/** Try the control plane; stay on mock data if it isn't there. */
export async function boot(): Promise<boolean> {
  if (new URLSearchParams(location.search).has("mock")) return false;
  try {
    await refresh();
  } catch {
    return false;
  }
  Object.assign(actions, liveActions);
  const poll = () => { if (document.visibilityState === "visible") void refresh().catch(() => undefined); };
  setInterval(poll, 5000);
  document.addEventListener("visibilitychange", poll);
  return true;
}

export type { State };
