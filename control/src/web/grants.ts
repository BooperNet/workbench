// Repo grants: presets, validation and token grouping. Pure functions, shared
// by the create form, the workbench overview and the tests.
import type { Access, ManagedRepo, Plan, PlanIssue, RepoGrant, Scope, WorkbenchSpec } from "../shared/types";

export const SCOPE_LABEL: Record<Scope, string> = {
  contents: "Code", pullRequests: "Pull requests", issues: "Issues", actions: "Actions", checks: "Checks",
};

/** Scopes where the App can grant write. Actions and checks are read-only here. */
export const WRITABLE: Record<Scope, boolean> = {
  contents: true, pullRequests: true, issues: true, actions: false, checks: false,
};

export type Preset = "read" | "work" | "custom";

export const PRESETS: Record<Exclude<Preset, "custom">, { label: string; hint: string; grant: Omit<RepoGrant, "repo"> }> = {
  read: { label: "Read", hint: "Clone and read issues",
    grant: { contents: "read", pullRequests: "read", issues: "read", actions: "read", checks: "read" } },
  work: { label: "Read & write", hint: "Push branches, open PRs, edit issues: everything the App allows",
    grant: { contents: "write", pullRequests: "write", issues: "write", actions: "read", checks: "read" } },
};

export function grantFor(repo: string, preset: Exclude<Preset, "custom"> = "work"): RepoGrant {
  return { repo, ...PRESETS[preset].grant };
}

export function presetOf(g: RepoGrant): Preset {
  const same = (p: Omit<RepoGrant, "repo">) =>
    (Object.keys(p) as Scope[]).every((k) => g[k] === p[k]);
  if (same(PRESETS.read.grant)) return "read";
  if (same(PRESETS.work.grant)) return "work";
  return "custom";
}

export function summary(g: RepoGrant): string {
  const w = (Object.keys(SCOPE_LABEL) as Scope[]).filter((k) => g[k] === "write").map((k) => SCOPE_LABEL[k].toLowerCase());
  const r = (Object.keys(SCOPE_LABEL) as Scope[]).filter((k) => g[k] === "read").map((k) => SCOPE_LABEL[k].toLowerCase());
  const parts = [];
  if (w.length) parts.push(`write: ${w.join(", ")}`);
  if (r.length) parts.push(`read: ${r.join(", ")}`);
  return parts.join(" · ") || "no access";
}

/** Problems a grant combination will cause, in plain words. */
export function grantWarnings(g: RepoGrant, meta?: ManagedRepo): string[] {
  const out: string[] = [];
  if (g.contents === "none" && meta?.private) out.push("No code access: the agent can't clone this private repo.");
  if (g.pullRequests === "write" && g.contents !== "write") out.push("Opening PRs needs code write to push a branch.");
  if (g.contents === "write" && g.pullRequests === "none") out.push("Can push branches but not open PRs for them.");
  return out;
}

/** Grants with identical permissions share one installation token. */
export function tokenGroups(grants: RepoGrant[]): { key: string; repos: string[]; grant: Omit<RepoGrant, "repo"> }[] {
  const groups = new Map<string, { key: string; repos: string[]; grant: Omit<RepoGrant, "repo"> }>();
  for (const g of grants) {
    const { repo, ...perm } = g;
    const key = JSON.stringify(perm);
    const existing = groups.get(key);
    if (existing) existing.repos.push(repo);
    else groups.set(key, { key, repos: [repo], grant: perm });
  }
  return [...groups.values()];
}

export function setAccess(g: RepoGrant, scope: Scope, a: Access): RepoGrant {
  return { ...g, [scope]: WRITABLE[scope] || a !== "write" ? a : "read" };
}

/**
 * Recommended workbench for an issue: the plan's recommendation plus the
 * issue's own additions. Without a plan: the issue's repo with "work" access.
 */
export function recommendation(repo: string, issue: number, plans: Plan[]):
  { spec: WorkbenchSpec; source?: { plan: Plan; issue?: PlanIssue } } {
  for (const plan of plans) {
    const pi = plan.issues.find((i) => i.repo === repo && i.number === issue);
    if (!pi) continue;
    const base: WorkbenchSpec = plan.recommended ?? { grants: [grantFor(repo)], hosts: [], credentials: [] };
    const grants = [...base.grants];
    for (const g of pi.recommended?.grants ?? []) {
      const i = grants.findIndex((x) => x.repo === g.repo);
      if (i >= 0) grants[i] = g; else grants.push(g);
    }
    if (!grants.some((g) => g.repo === repo)) grants.unshift(grantFor(repo));
    const hosts = [...new Set([...base.hosts, ...(pi.recommended?.hosts ?? [])])];
    const credentials = [...base.credentials];
    for (const c of pi.recommended?.credentials ?? []) {
      if (!credentials.some((x) => x.name === c.name)) credentials.push(c);
    }
    return {
      spec: { grants, hosts, credentials, logOnly: pi.recommended?.logOnly ?? base.logOnly ?? false },
      source: { plan, issue: pi },
    };
  }
  return { spec: { grants: [grantFor(repo)], hosts: [], credentials: [], logOnly: false } };
}

/** Whether the form still matches the recommendation (for the "reset" button). */
export function sameSpec(a: WorkbenchSpec, b: WorkbenchSpec): boolean {
  const norm = (s: WorkbenchSpec) => JSON.stringify({
    g: [...s.grants].sort((x, y) => x.repo.localeCompare(y.repo)),
    h: [...s.hosts].sort(),
    c: [...s.credentials].sort((x, y) => x.name.localeCompare(y.name)),
    v: [...(s.variables ?? [])].sort((x, y) => x.name.localeCompare(y.name)),
    l: !!s.logOnly,
  });
  return norm(a) === norm(b);
}
