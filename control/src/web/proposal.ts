// The pure parts of reviewing a plan proposal: the editable draft, "changed
// from plan" per setup field, dropping and merging issues, the diff against the
// previous revision, and the checks before Create plan.
import type { WorkbenchSpec } from "../shared/types";
import type { AcceptEditsInput, AcceptInput, ProposalView } from "../server/planner";
import type { ProposalContent } from "../server/state";
import { validHost, withinPattern } from "./format";

export type Priority = "P0" | "P1" | "P2";
export const PRIORITIES: Priority[] = ["P0", "P1", "P2"];

export interface DraftIssue {
  key: string; title: string; body: string; repo: string; priority: Priority; dependsOn: string[];
  /** Empty: not in a phase. */
  phase: string;
}

export interface DraftHost { host: string; reason: string; on: boolean; proposed: string }
export interface CredentialChoice { value: string; later: boolean }

/** What the user edits. Starts as the proposal and is never sent anywhere until Create. */
export interface Draft {
  title: string;
  /** The parent issue's body (Markdown). */
  body: string;
  repo: string;
  project: { mode: "new" | "existing"; title: string; id: string };
  issues: DraftIssue[];
  spec: WorkbenchSpec;
  workbench: { name: string; create: boolean };
  hosts: DraftHost[];
  /** By credential name, for each one the proposal needs that isn't stored yet. */
  credentials: Record<string, CredentialChoice>;
  /** Checklist items already done, "manual:<n>" and "outside:<n>". The rest stay open in the plan's description. */
  ticked: string[];
  /** The user confirmed turning off the workbench's network limits. Only they can. */
  logOnlyOk?: boolean;
}

export const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 20).replace(/-+$/, "");
export const envName = (credential: string): string => credential.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^(\d)/, "_$1");

/**
 * The proposal's setup with the parts an agent may leave out filled in. The
 * network limits always start on: an agent can't propose turning them off
 * (the gateway refuses it), and older proposals that did are ignored.
 */
export function specOfProposal(c: ProposalContent): WorkbenchSpec {
  const w = c.workbench ?? {};
  return {
    grants: (w.grants ?? []).map((g) => ({ ...g })), hosts: [...(w.hosts ?? [])],
    credentials: (w.credentials ?? []).map((x) => ({ ...x })), variables: (w.variables ?? []).map((v) => ({ ...v })),
    logOnly: false,
  };
}

/** An older proposal asked to turn off the network limits. It's ignored, and the page says so. */
export const askedLogOnly = (c: ProposalContent): boolean => !!c.workbench?.logOnly;

/** A host pattern that covers every subdomain. */
export const isWildcard = (host: string): boolean => host.startsWith("*.");

export interface DraftContext {
  /** Repos a plan may use (managed, not excluded). */
  repos: string[];
  /** Names of stored credentials. */
  stored: string[];
}

/**
 * The setup the plan is proposed with: its own, plus the hosts and credentials
 * it says it needs. With `chosen`, the needed hosts are the ones the user kept
 * (as narrowed) under "What the plan needs", so "Changed from plan" and its
 * reset never bring back a host the user narrowed or turned off there.
 */
export function proposedSetup(c: ProposalContent, chosen?: DraftHost[]): WorkbenchSpec {
  const spec = specOfProposal(c);
  const needed = chosen ? chosen.filter((h) => h.on).map((h) => h.host) : c.needs.hosts.map((h) => h.host);
  for (const h of needed) if (!spec.hosts.includes(h)) spec.hosts.push(h);
  for (const n of c.needs.credentials) if (!spec.credentials.some((x) => x.name === n.name)) spec.credentials.push({ name: n.name, envVar: envName(n.name) });
  return spec;
}

export function draftFromProposal(p: ProposalView, ctx: DraftContext): Draft {
  const c = p.content;
  const spec = proposedSetup(c);
  const hostsNeeded = c.needs.hosts.map((h) => ({ host: h.host, reason: h.reason, on: true, proposed: h.host }));
  const credentials: Draft["credentials"] = {};
  for (const n of c.needs.credentials) if (!ctx.stored.includes(n.name)) credentials[n.name] = { value: "", later: false };
  return {
    // The agent picks the issues' repos: start with one the plan may use.
    title: c.title, body: c.summary, repo: c.issues.map((i) => i.repo).find((r) => ctx.repos.includes(r)) ?? ctx.repos[0] ?? "",
    project: { mode: "new", title: "", id: "" },
    issues: c.issues.map((i) => ({
      key: i.key, title: i.title, body: i.body, repo: i.repo, priority: i.priority,
      dependsOn: [...i.dependsOn], phase: i.phase ?? "",
    })),
    spec, workbench: { name: slug(c.title), create: true }, hosts: hostsNeeded, credentials, ticked: [],
  };
}

// --- issues ---------------------------------------------------------------------

/** Phases in the order they first appear. Issues without one come last. */
export function groupByPhase(issues: DraftIssue[]): { phase: string; issues: DraftIssue[] }[] {
  const out: { phase: string; issues: DraftIssue[] }[] = [];
  for (const i of issues) {
    let g = out.find((x) => x.phase === i.phase);
    if (!g) { g = { phase: i.phase, issues: [] }; out.push(g); }
    g.issues.push(i);
  }
  return out.sort((a, b) => (a.phase === "" ? 1 : 0) - (b.phase === "" ? 1 : 0));
}

/** Dropping an issue also drops the dependencies on it. */
export function dropIssue(issues: DraftIssue[], key: string): DraftIssue[] {
  return issues.filter((i) => i.key !== key).map((i) => (i.dependsOn.includes(key) ? { ...i, dependsOn: i.dependsOn.filter((d) => d !== key) } : i));
}

/**
 * Merge `from` into `into`: the text is added, `from`'s
 * dependencies (other than `into`) carry over, and whatever depended on `from`
 * depends on `into`. The result has no loop through `into` on itself.
 */
export function mergeIssue(issues: DraftIssue[], from: string, into: string): DraftIssue[] {
  const a = issues.find((i) => i.key === from), b = issues.find((i) => i.key === into);
  if (!a || !b || from === into) return issues;
  return issues.filter((i) => i.key !== from).map((i) => {
    if (i.key === into) {
      const deps = [...new Set([...i.dependsOn, ...a.dependsOn])].filter((d) => d !== from && d !== into);
      return { ...i, body: `${i.body.replace(/\s+$/, "")}\n\n${a.title}\n\n${a.body}`.trim(), dependsOn: deps };
    }
    if (!i.dependsOn.includes(from)) return i;
    return { ...i, dependsOn: [...new Set(i.dependsOn.map((d) => (d === from ? into : d)))].filter((d) => d !== i.key) };
  });
}

export function newKey(issues: Pick<DraftIssue, "key">[]): string {
  const used = new Set(issues.map((i) => i.key));
  for (let n = issues.length + 1; ; n++) if (!used.has(`new-${n}`)) return `new-${n}`;
}

export function addIssue(issues: DraftIssue[], repo: string, phase = ""): DraftIssue[] {
  return [...issues, { key: newKey(issues), title: "", body: "", repo, priority: "P1", dependsOn: [], phase }];
}

/** The first loop among the dependencies, as keys, or undefined. */
export function dependencyLoop(issues: Pick<DraftIssue, "key" | "dependsOn">[]): string[] | undefined {
  const by = new Map(issues.map((i) => [i.key, i]));
  const state = new Map<string, 1 | 2>();
  const path: string[] = [];
  const visit = (k: string): string[] | undefined => {
    if (state.get(k) === 2) return undefined;
    if (state.get(k) === 1) return [...path.slice(path.indexOf(k)), k];
    state.set(k, 1);
    path.push(k);
    for (const d of by.get(k)?.dependsOn ?? []) {
      if (!by.has(d)) continue;
      const loop = visit(d);
      if (loop) return loop;
    }
    path.pop();
    state.set(k, 2);
    return undefined;
  };
  for (const i of issues) {
    const loop = visit(i.key);
    if (loop) return loop;
  }
  return undefined;
}

// --- "changed from plan" --------------------------------------------------------

export type SpecField = "grants" | "hosts" | "credentials" | "variables" | "logOnly";
export const SPEC_FIELDS: SpecField[] = ["grants", "hosts", "credentials", "variables", "logOnly"];

const norm = (s: WorkbenchSpec, f: SpecField): string => {
  switch (f) {
    case "grants": return JSON.stringify([...s.grants].sort((x, y) => x.repo.localeCompare(y.repo)));
    case "hosts": return JSON.stringify([...s.hosts].sort());
    case "credentials": return JSON.stringify([...s.credentials].sort((x, y) => x.name.localeCompare(y.name)));
    case "variables": return JSON.stringify([...(s.variables ?? [])].sort((x, y) => x.name.localeCompare(y.name)));
    case "logOnly": return JSON.stringify(!!s.logOnly);
  }
};

/** The setup fields that differ from what the planner proposed. */
export function changedFields(proposed: WorkbenchSpec, current: WorkbenchSpec): SpecField[] {
  return SPEC_FIELDS.filter((f) => norm(proposed, f) !== norm(current, f));
}

/** Put one field back to the proposal's. */
export function resetField(proposed: WorkbenchSpec, current: WorkbenchSpec, f: SpecField): WorkbenchSpec {
  const p = specOfCopy(proposed);
  switch (f) {
    case "grants": return { ...current, grants: p.grants };
    case "hosts": return { ...current, hosts: p.hosts };
    case "credentials": return { ...current, credentials: p.credentials };
    case "variables": return { ...current, variables: p.variables };
    case "logOnly": return { ...current, logOnly: p.logOnly };
  }
}

const specOfCopy = (s: WorkbenchSpec): WorkbenchSpec => structuredClone(s);

export const FIELD_LABEL: Record<SpecField, string> = {
  grants: "Repositories and permissions", hosts: "Network", credentials: "Credentials", variables: "Variables", logOnly: "Log-only mode",
};

/** Is a (possibly narrowed) host still within what the planner asked for? */
export const narrowedHostOk = (host: string, proposed: string): boolean => validHost(host) && withinPattern(host, proposed);

/**
 * Narrowing a needed host changes the same host in the setup. The old host
 * leaves the setup only if nothing else still asks for it: `own` is the
 * proposal's own setup hosts (`specOfProposal(c).hosts`).
 */
export function setNeededHost(d: Draft, index: number, patch: Partial<Pick<DraftHost, "host" | "on">>, own: string[]): Draft {
  const cur = d.hosts[index];
  if (!cur) return d;
  const next = { ...cur, ...patch };
  const hosts = d.hosts.map((h, n) => (n === index ? next : h));
  const stillNeeded = (host: string) => own.includes(host) || hosts.some((h) => h.on && h.host === host);
  let list = cur.on && !stillNeeded(cur.host) ? d.spec.hosts.filter((h) => h !== cur.host) : d.spec.hosts;
  if (next.on && !list.includes(next.host)) list = [...list, next.host];
  return { ...d, hosts, spec: { ...d.spec, hosts: list } };
}

// --- revisions ------------------------------------------------------------------

export interface RevisionChange { label: string; kind: "added" | "removed" | "changed"; before?: string; after?: string }

const ISSUE_FIELDS = ["title", "body", "repo", "priority", "phase"] as const;

/** What the newer revision changed in the older one. Empty: the same. */
export function diffRevisions(prev: ProposalContent, next: ProposalContent): RevisionChange[] {
  const out: RevisionChange[] = [];
  const text = (label: string, a: string, b: string) => { if (a !== b) out.push({ label, kind: "changed", before: a, after: b }); };
  text("Title", prev.title, next.title);
  text("Summary", prev.summary, next.summary);
  const pi = new Map(prev.issues.map((i) => [i.key, i])), ni = new Map(next.issues.map((i) => [i.key, i]));
  for (const [k, i] of ni) {
    const old = pi.get(k);
    if (!old) { out.push({ label: `Issue ${k}: ${i.title}`, kind: "added", after: i.body }); continue; }
    for (const f of ISSUE_FIELDS) text(`Issue ${k}: ${f}`, String(old[f] ?? ""), String(i[f] ?? ""));
    text(`Issue ${k}: depends on`, [...old.dependsOn].sort().join(", "), [...i.dependsOn].sort().join(", "));
  }
  for (const [k, i] of pi) if (!ni.has(k)) out.push({ label: `Issue ${k}: ${i.title}`, kind: "removed", before: i.body });
  const ps = specOfProposal(prev), ns = specOfProposal(next);
  for (const f of changedFields(ps, ns)) text(FIELD_LABEL[f], norm(ps, f), norm(ns, f));
  const list = (label: string, a: string[], b: string[]) => {
    for (const x of b) if (!a.includes(x)) out.push({ label, kind: "added", after: x });
    for (const x of a) if (!b.includes(x)) out.push({ label, kind: "removed", before: x });
  };
  list("Credential needed", prev.needs.credentials.map((c) => c.name), next.needs.credentials.map((c) => c.name));
  list("Host needed", prev.needs.hosts.map((h) => h.host), next.needs.hosts.map((h) => h.host));
  list("Manual step", prev.needs.manual.map((m) => m.text), next.needs.manual.map((m) => m.text));
  list("Outside change", prev.needs.outside.map((m) => m.text), next.needs.outside.map((m) => m.text));
  list("Risk", prev.risks, next.risks);
  list("Open question", prev.questions, next.questions);
  return out;
}

// --- before Create --------------------------------------------------------------

export interface ReviewContext extends DraftContext {
  /** Every workbench name. */
  workbenches: string[];
  /** Headless workbenches that no plan uses. */
  free: string[];
}

export const checklist = (c: ProposalContent): { id: string; text: string; reason: string }[] => [
  ...c.needs.manual.map((m, n) => ({ id: `manual:${n}`, ...m })),
  ...c.needs.outside.map((m, n) => ({ id: `outside:${n}`, ...m })),
];

/** What stops Create plan, in the order the screen shows things. Empty: ready. */
export function problems(_p: ProposalView, d: Draft, ctx: ReviewContext): string[] {
  const out: string[] = [];
  if (!d.title.trim()) out.push("Give the plan a title");
  if (!d.repo) out.push("Pick the repository for the parent issue");
  else if (!ctx.repos.includes(d.repo)) out.push(`The parent issue can't be in ${d.repo}: pick another repository`);
  if (d.project.mode === "existing" && !d.project.id) out.push("Pick a Project");
  if (!d.issues.length) out.push("A plan needs at least one issue");
  const keys = new Set<string>();
  for (const i of d.issues) {
    const name = i.title.trim() || i.key;
    if (keys.has(i.key)) out.push(`Issue key ${i.key} is used twice`);
    keys.add(i.key);
    if (!i.title.trim()) out.push(`Give issue ${i.key} a title`);
    if (!ctx.repos.includes(i.repo)) out.push(`“${name}”: ${i.repo || "no repository"} can't be used`);
    else if (!d.spec.grants.some((g) => g.repo === i.repo)) out.push(`“${name}” is in ${i.repo}, which the workbench can't reach: add it to the setup`);
  }
  for (const i of d.issues) {
    for (const k of i.dependsOn) if (!keys.has(k)) out.push(`“${i.title || i.key}” depends on ${k}, which isn't in the plan`);
  }
  const loop = dependencyLoop(d.issues);
  if (loop) out.push(`Issues depend on each other in a loop: ${loop.join(" → ")}`);
  if (!d.spec.grants.length) out.push("Give the workbench at least one repository");
  const wb = d.workbench.name;
  if (!wb) out.push("Name the workbench");
  else if (d.workbench.create) {
    if (!/^[a-z][a-z0-9-]{0,19}$/.test(wb)) out.push("Workbench name: lower-case letters, digits and dashes; max 20");
    else if (ctx.workbenches.includes(wb)) out.push(`A workbench named ${wb} exists`);
  } else if (!ctx.free.includes(wb)) out.push("Pick a headless workbench that no plan uses");
  for (const h of d.hosts) {
    if (h.on && !narrowedHostOk(h.host, h.proposed)) out.push(`${h.host || "A host"} must stay within ${h.proposed}`);
  }
  for (const [name, c] of Object.entries(d.credentials)) {
    if (!c.later && !c.value) out.push(`Enter a value for ${name}, or choose “I'll add it later”`);
  }
  for (const c of d.spec.credentials) {
    if (!ctx.stored.includes(c.name) && !(c.name in d.credentials)) {
      out.push(`The setup uses the credential ${c.name}, which isn't stored: remove it from the setup, or store it under Access → Credentials first`);
    }
  }
  if (d.spec.logOnly && !d.logOnlyOk) out.push("Confirm that the workbench runs with its network limits off, or turn log-only mode off");
  return out;
}

/** One line of Markdown: agent text mustn't break the list or start new blocks. */
const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim();

/**
 * The steps for the user, as a task list for the plan's description: they
 * often belong to later in the work, so they don't have to be done before
 * the plan is created. Ticked ones are already done.
 */
export function stepsSection(c: ProposalContent, ticked: string[]): string {
  const items = checklist(c);
  if (!items.length) return "";
  const lines = items.map((it) => {
    const reason = oneLine(it.reason);
    return `- [${ticked.includes(it.id) ? "x" : " "}] ${oneLine(it.text)}${reason ? ` (${reason})` : ""}`;
  });
  return `## Steps for you, outside the workbench\n\nProposed by the planner. Tick them here as they're done.\n\n${lines.join("\n")}`;
}

/** The request body for accept. Credentials the user adds later are left out of the setup. */
export function buildAccept(p: ProposalView, d: Draft): AcceptInput {
  const later = new Set(Object.entries(d.credentials).filter(([, c]) => c.later).map(([n]) => n));
  const setup: WorkbenchSpec = {
    ...d.spec,
    credentials: d.spec.credentials.filter((c) => !later.has(c.name)),
    variables: d.spec.variables ?? [],
    logOnly: !!d.spec.logOnly,
  };
  const known = new Map(p.content.needs.credentials.map((c) => [c.name, c]));
  const credentials = Object.entries(d.credentials).filter(([, c]) => !c.later && c.value).map(([name, c]) => {
    const n = known.get(name)!;
    const bound = setup.credentials.find((x) => x.name === name);
    return {
      name, description: n.description, envVar: bound?.envVar ?? envName(name), delivery: n.delivery, hosts: n.hosts, scope: n.scope,
      value: c.value,
    };
  });
  return {
    revision: p.revision, hash: p.hash, title: d.title.trim(),
    body: [d.body.replace(/\s+$/, ""), stepsSection(p.content, d.ticked)].filter(Boolean).join("\n\n"), repo: d.repo,
    project: d.project.mode === "existing" ? { id: d.project.id } : { title: d.project.title.trim() || d.title.trim() },
    issues: d.issues.map((i) => ({
      key: i.key, title: i.title.trim(), body: i.body, repo: i.repo, priority: i.priority, dependsOn: i.dependsOn,
    })),
    setup, workbench: { name: d.workbench.name, create: d.workbench.create },
    hosts: d.hosts.filter((h) => h.on).map((h) => h.host), credentials,
  };
}

// --- revisions the page has seen ------------------------------------------------

/** The server keeps only a run's newest revision, so the page remembers the ones it has seen. */
export type ProposalHistory = Record<string, ProposalView[]>;

export function remember(history: ProposalHistory, views: ProposalView[]): ProposalHistory {
  let next = history;
  for (const v of views) {
    const seen = next[v.run] ?? [];
    if (seen.some((x) => x.id === v.id)) continue;
    next = { ...next, [v.run]: [...seen, v].sort((a, b) => a.revision - b.revision) };
  }
  return next;
}

/** The revision before this one, if the page has seen it. */
export function previousRevision(history: ProposalHistory, p: ProposalView): ProposalView | undefined {
  return [...(history[p.run] ?? [])].reverse().find((x) => x.revision < p.revision);
}

// --- Refinements: edits to existing issues, and new ones ------------------------

/** An edit to an existing issue, as the user will apply it. */
export interface EditDraft {
  ref: string; include: boolean; title: string; body: string; priority: Priority;
  /** Issue refs, or keys of new issues in this proposal. */
  blockedBy: string[];
  /** The approved version the planner was shown. */
  base: { title: string; body: string; blockedBy: string[]; hash: string };
}
export interface NewDraft { key: string; include: boolean; title: string; body: string; repo: string; priority: Priority; dependsOn: string[] }
export interface RefineDraft { edits: EditDraft[]; creates: NewDraft[] }

/**
 * A proposal issue's dependencies, as refs where they are existing issues: an
 * edit's key becomes the ref it replaces. New issues' keys stay keys.
 */
function depsOf(p: ProposalView, deps: string[]): string[] {
  const byKey = new Map(p.content.issues.map((i) => [i.key, i]));
  return [...new Set(deps.map((d) => byKey.get(d)?.replaces ?? d))];
}

/** Undefined when the proposal isn't a refinement. */
export function refineDraft(p: ProposalView): RefineDraft | undefined {
  const t = p.target;
  if (!t) return undefined;
  const edits: EditDraft[] = [];
  const creates: NewDraft[] = [];
  const base = new Map(Object.entries(t.base).map(([r, b]) => [r.toLowerCase(), [r, b] as const]));
  for (const i of p.content.issues) {
    const hit = i.replaces ? base.get(i.replaces.toLowerCase()) : undefined;
    if (hit) {
      const [ref, b] = hit;
      edits.push({ ref, include: true, title: i.title, body: i.body, priority: i.priority, blockedBy: depsOf(p, i.dependsOn), base: b });
    } else if (!i.replaces) {
      creates.push({ key: i.key, include: true, title: i.title, body: i.body, repo: i.repo, priority: i.priority, dependsOn: depsOf(p, i.dependsOn) });
    }
    // An edit to an issue the run wasn't shown can't be applied: refineIgnored lists it.
  }
  return { edits, creates };
}

/** Edits the proposal makes to issues the planner wasn't shown. They are left out. */
export const refineIgnored = (p: ProposalView): string[] => !p.target ? [] : p.content.issues
  .filter((i) => i.replaces && !Object.keys(p.target!.base).some((r) => r.toLowerCase() === i.replaces!.toLowerCase()))
  .map((i) => i.replaces!);

/** What to fix before the changes can be applied. */
export function refineProblems(d: RefineDraft): string[] {
  const out: string[] = [];
  const edits = d.edits.filter((e) => e.include);
  const creates = d.creates.filter((c) => c.include);
  if (!edits.length && !creates.length) out.push("Pick at least one change to apply.");
  for (const e of edits) if (!e.title.trim()) out.push(`Give ${e.ref} a title.`);
  for (const c of creates) if (!c.title.trim()) out.push(`Give the new issue ${c.key} a title.`);
  const dropped = new Set(d.creates.filter((c) => !c.include).map((c) => c.key));
  for (const x of [...edits.map((e) => ({ name: e.ref, deps: e.blockedBy })), ...creates.map((c) => ({ name: c.title || c.key, deps: c.dependsOn }))]) {
    const gone = x.deps.filter((k) => dropped.has(k));
    if (gone.length) out.push(`${x.name} depends on a new issue you left out (${gone.join(", ")}).`);
  }
  return out;
}

export function buildAcceptEdits(p: ProposalView, d: RefineDraft): AcceptEditsInput {
  return {
    revision: p.revision, hash: p.hash,
    edits: d.edits.filter((e) => e.include).map((e) => ({
      ref: e.ref, hash: e.base.hash, title: e.title.trim(), body: e.body, blockedBy: e.blockedBy, priority: e.priority,
    })),
    creates: d.creates.filter((c) => c.include).map((c) => ({
      key: c.key, title: c.title.trim(), body: c.body, repo: c.repo, priority: c.priority, dependsOn: c.dependsOn,
    })),
  };
}

/** The refine API's limit on feedback. */
export const MAX_FEEDBACK = 4000;

/**
 * Answers to a proposal's open questions, as feedback for a new revision.
 * Questions are quoted short so the answers fit; unanswered ones are left out.
 */
export function answersFeedback(questions: string[], answers: Record<number, string>): string {
  const parts = questions.flatMap((q, n) => {
    const a = answers[n]?.trim();
    if (!a) return [];
    const short = q.replace(/\s+/g, " ").trim();
    return [`Q: ${short.length > 300 ? `${short.slice(0, 299)}…` : short}\nA: ${a}`];
  });
  if (!parts.length) return "";
  const rest = questions.length - parts.length;
  return `My answers to the open questions in your proposal:\n\n${parts.join("\n\n")}`
    + (rest ? `\n\nThe other ${rest === 1 ? "question is" : `${rest} questions are`} still open: keep your assumption, and say so.` : "")
    + "\n\nRevise the proposal with these answers.";
}
