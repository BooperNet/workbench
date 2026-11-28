// Live mode: talk to the control plane. boot() tries /api/state; when it
// answers, server data replaces the live slices of the store and the actions
// below replace the mock ones. Phases that aren't built yet (agent requests,
// plans, deployments, interactive workbenches) stay empty in live mode.
// `?mock` in the URL keeps the mockup.
import type { AuditEntry, Credential, EgressEntry, ManagedRepo, NetworkRule, PullRequest, Run, RunEvent, Workbench, WorkbenchSpec } from "../shared/types";
import { actions, getState, setState, toast, type CreateInput, type State } from "./store";

interface Snapshot {
  live: true;
  me: { email: string; github?: string; canConnect: boolean };
  workbenches: Workbench[];
  runs: Run[];
  credentials: Credential[];
  rules: NetworkRule[];
  repos: ManagedRepo[];
  pulls: PullRequest[];
  egress: EgressEntry[];
  audit: AuditEntry[];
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

function apply(snap: Snapshot): void {
  setState((s) => ({
    ...s,
    live: { me: snap.me, errors: snap.errors, at: Date.now(), busy: s.live?.busy ?? 0 },
    workbenches: snap.workbenches,
    runs: snap.runs,
    credentials: snap.credentials,
    rules: snap.rules,
    repos: snap.repos,
    pulls: snap.pulls,
    egress: snap.egress,
    audit: snap.audit,
    // Not live yet (later phases).
    requests: [], deployments: [], unplanned: [], plans: [],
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

const notLive = (what: string) => () => { say(`${what} isn't live yet`); };

const liveActions: Partial<typeof actions> = {
  async createWorkbench(input: CreateInput) {
    const spec: WorkbenchSpec = { grants: input.grants, hosts: input.allow, credentials: input.credentials, logOnly: input.logOnly };
    const w = await act(`Creating ${input.name}…`, () => api<Workbench>("POST", "/api/workbenches", {
      name: input.name, spec,
      ...(input.startIssue ? { startIssue: { repo: input.startIssue.repo, number: input.startIssue.number } } : {}),
      ...(input.startPrompt ? { startPrompt: input.startPrompt } : {}),
    }), (wb) => `${wb.name} is ready${input.startIssue || input.startPrompt ? "; run started" : ""}`);
    return !!w;
  },
  async startRun(workbench, t) {
    const body = { ...(t.issue ? { repo: t.issue.repo, issue: t.issue.number } : {}), ...(t.prompt ? { prompt: t.prompt } : {}) };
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
  allowHost(name, host) {
    const w = wbOf(name);
    if (!w) return;
    void setup(name, { hosts: [...new Set([...w.allow.map((a) => a.host), host])] }, `Allowing ${host}…`, `${host} allowed for ${name}`);
  },
  disallowHost(name, host) {
    const w = wbOf(name);
    if (!w) return;
    void setup(name, { hosts: w.allow.map((a) => a.host).filter((h) => h !== host) }, `Removing ${host}…`, `${host} removed from ${name}`);
  },
  attachCredential(name, cred, envVar) {
    const w = wbOf(name);
    if (!w) return;
    const credentials = [...w.credentials.filter((c) => c.name !== cred).map(({ name: n, envVar: e }) => ({ name: n, envVar: e })), { name: cred, envVar }];
    void setup(name, { credentials }, `Attaching ${cred}…`, `${cred} attached as ${envVar}`);
  },
  detachCredential(name, cred) {
    const w = wbOf(name);
    if (!w) return;
    const credentials = w.credentials.filter((c) => c.name !== cred).map(({ name: n, envVar: e }) => ({ name: n, envVar: e }));
    void setup(name, { credentials }, `Detaching ${cred}…`, `${cred} detached`);
  },
  renameCredentialEnv(name, cred, envVar) {
    const w = wbOf(name);
    if (!w) return;
    const credentials = w.credentials.map((c) => ({ name: c.name, envVar: c.name === cred ? envVar : c.envVar }));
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
  reviewPr(repo, number, kind, comment) {
    const pending = { approve: "Approving…", merge: "Approving and merging…", "send-back": "Sending back…" }[kind];
    void act(pending, () => api<{ message: string }>("POST", `/api/pulls/${repo}/${number}/review`, { kind, comment }), (r) => r.message);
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
  decide: notLive("Agent requests (Phase 4)"),
  decideDeployment: notLive("Deployments (Phase 6)"),
  completeLogin: notLive("Interactive workbenches (Phase 6)"),
  tick: () => {},
};

const loadedIssues = new Set<string>();

/** The UI edits headers as "Authorization: Bearer {}"; the server stores the name. */
function headerName(h?: string): string | undefined {
  if (!h) return undefined;
  return h.split(":")[0]!.trim() || undefined;
}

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
