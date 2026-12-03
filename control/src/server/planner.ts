// The planner: what the user does with an agent's plan proposal.
//
// A proposal is only data. Accepting one creates real things (issues, a plan, a
// workbench, network rules, credentials) from the version the user edited, in
// steps. Each step is saved in plans.json when it is done, so after a crash the
// same request is sent again and only the missing steps run. An issue is never
// created twice: before it is created it is marked as "creating", and a marker
// in its body lets a retry find one that was created just before the crash.
import { createHash } from "node:crypto";
import type { WorkbenchSpec } from "../shared/types.ts";
import { CommandError } from "./exec.ts";
import type { PlanGitHub, Priority } from "./plan-github.ts";
import { PRIORITIES } from "./plan-github.ts";
import { parseRef, textHash, type PlanOps } from "./plan-ops.ts";
import { isSingle, type MadeIssue, type Plans, type RefineTarget } from "./plans.ts";
import { contentHash, contentOf } from "./schedule.ts";
import type { ProposalContent, RawProposal } from "./state.ts";

export const PROPOSAL_RE = /^pp-[0-9a-f]{8}$/;

export interface ProposalView {
  id: string;
  revision: number;
  run: string;
  status: "draft" | "accepted" | "rejected";
  /** Accepting has started but didn't finish: send the same version again. */
  accepting?: boolean;
  /** Identifies this version. Sent back when accepting. */
  hash: string;
  ts: string;
  plan?: string;
  content: ProposalContent;
  /** A refinement of an existing issue or plan: the versions it started from. */
  target?: RefineTarget;
}

/** At most this many revisions of a proposal; the agent's tool refuses more. */
export const MAX_REVISIONS = 5;

/** An accepted refinement: edits to existing issues, and new ones. */
export interface AcceptEditsInput {
  revision: number;
  hash: string;
  /** The version of each edited issue the proposal started from (RefineTarget.base). */
  edits: { ref: string; hash: string; title: string; body: string; blockedBy: string[]; priority: Priority }[];
  /** New issues. `dependsOn` is the key of another new issue or an issue ref. */
  creates: { key: string; title: string; body: string; repo: string; priority: Priority; dependsOn: string[] }[];
}

export interface AcceptIssue {
  key: string; title: string; body: string; repo: string; priority: Priority; dependsOn: string[];
}

export interface AcceptCredential {
  name: string; description: string; envVar: string; delivery: "injected" | "exposed"; hosts: string[]; scope: string; header?: string;
  /** Typed by the user. Without it nothing is created. Never stored. */
  value?: string;
}

export interface AcceptInput {
  revision: number;
  hash: string;
  /** The parent issue. */
  title: string;
  body: string;
  repo: string;
  project: { id: string } | { title: string };
  issues: AcceptIssue[];
  setup: WorkbenchSpec;
  workbench: { name: string; create: boolean };
  /** New hosts to add to the library. */
  hosts: string[];
  credentials: AcceptCredential[];
}

export interface PlannerDeps {
  plans: Plans;
  ops: Pick<PlanOps, "link" | "notPlanner" | "editIssue" | "editPlan" | "createIssue">;
  github: Pick<PlanGitHub, "createIssue" | "createProject" | "listProjects" | "ensureFields" | "addItem" | "setFields" | "addSubIssue"
    | "setDependencies" | "openIssues">;
  proposals(): RawProposal[];
  owner(): Promise<string>;
  repos(): Promise<string[]>;
  workbenchExists(name: string): boolean;
  isHeadless(name: string): boolean;
  createWorkbench(name: string, setup: WorkbenchSpec): Promise<void>;
  normHost(host: string): string;
  /** A new library rule with source "plan". */
  addRule(host: string): Promise<void>;
  credentialExists(name: string): boolean;
  createCredential(c: Omit<AcceptCredential, "value">, value: string): Promise<void>;
  audit(action: string, target: string, detail?: string): void;
  now(): number;
}

const RANK: Record<Priority, number> = { P0: 0, P1: 1, P2: 2 };

export function proposalHash(p: ProposalContent): string {
  return createHash("sha256").update(JSON.stringify(p)).digest("hex");
}

const marker = (pid: string, key: string) => `<!-- workbench-proposal ${pid} ${key} -->`;
export const withMarker = (body: string, pid: string, key: string) => `${body.trimEnd()}\n\n${marker(pid, key)}`;

/** Dependencies first. Among the ready ones: priority, then the user's order. */
export function creationOrder(issues: Pick<AcceptIssue, "key" | "priority" | "dependsOn">[]): string[] {
  const left = new Map(issues.map((i, n) => [i.key, { ...i, n }]));
  const done = new Set<string>();
  const out: string[] = [];
  while (left.size) {
    const ready = [...left.values()].filter((i) => i.dependsOn.every((d) => done.has(d)))
      .sort((a, b) => RANK[a.priority] - RANK[b.priority] || a.n - b.n);
    if (!ready.length) throw new CommandError("the issues depend on each other in a loop");
    const next = ready[0]!;
    left.delete(next.key);
    done.add(next.key);
    out.push(next.key);
  }
  return out;
}

export class Planner {
  private d: PlannerDeps;
  /** Proposals being accepted by this process right now. */
  private working = new Set<string>();

  constructor(deps: PlannerDeps) { this.d = deps; }

  views(): ProposalView[] {
    return this.d.proposals().map((e) => {
      const st = this.d.plans.proposalState(e.id);
      return {
        id: e.id, revision: e.revision, run: e.run, ts: e.ts, content: e.proposal, hash: proposalHash(e.proposal),
        status: st?.status === "accepted" ? "accepted" : st?.status === "rejected" ? "rejected" : "draft",
        ...(st?.status === "accepting" ? { accepting: true } : {}), ...(st?.planId ? { plan: st.planId } : {}),
        ...(this.d.plans.target(e.run) ? { target: this.d.plans.target(e.run)! } : {}),
      };
    });
  }

  /** The newest revision of a run's proposal that is still open for changes. */
  draft(pid: string): RawProposal {
    const e = this.find(pid);
    const st = this.d.plans.proposalState(pid);
    if (st?.status === "accepted" || st?.status === "rejected") throw new CommandError(`the proposal is already ${st.status}`, 409);
    if (st) throw new CommandError("accepting this proposal has started; finish it first", 409);
    return e;
  }

  private find(pid: string): RawProposal {
    const e = PROPOSAL_RE.test(pid) ? this.d.proposals().find((x) => x.id === pid) : undefined;
    // An older revision is gone from the list: the agent replaced it.
    if (!e) throw new CommandError("no such proposal, or the agent has replaced it with a newer revision", 404);
    return e;
  }

  /** A proposal that can be refined once more, or an error. */
  refinable(pid: string): RawProposal {
    const e = this.draft(pid);
    if (e.revision >= MAX_REVISIONS) {
      throw new CommandError(`this proposal has had ${MAX_REVISIONS} revisions; accept or reject it, or start a new planner run`, 409);
    }
    return e;
  }

  /**
   * What a refinement run is shown: the approved text of the issue and of the
   * issues under it. The target is a plan's parent issue, or an issue that is
   * in a plan or queued on its own.
   */
  async targetOf(ref: string): Promise<{ target: RefineTarget; subIssues: { ref: string; title: string; body: string }[]; repos: string[]; title: string; body: string }> {
    const { repo, number } = parseRef(ref);
    const same = (a: { repo: string; number: number }) => a.repo.toLowerCase() === repo.toLowerCase() && a.number === number;
    const plan = this.d.plans.list().find((p) => same(p.parent));
    const q = plan ?? this.d.plans.queueOf(repo, number);
    if (!q) throw new CommandError(`${ref} isn't in a plan or queued on its own; add it to a plan first`, 404);
    const base: RefineTarget["base"] = {};
    const subs: { ref: string; title: string; body: string }[] = [];
    const add = (issue: { ref: string; title: string; body: string; blockedBy: { ref: string }[] }, hash: string) => {
      base[issue.ref] = { title: issue.title, body: issue.body, blockedBy: issue.blockedBy.map((b) => b.ref), hash };
    };
    let title: string, body: string, repos: string[];
    if (plan) {
      const data = await this.d.plans.read(plan.id);
      title = data.parent.title; body = data.parent.body;
      const pref = `${data.parent.repo}#${data.parent.number}`;
      add({ ref: pref, title, body, blockedBy: [] }, textHash(title, body));
      for (const i of data.issues) {
        if (i.closed) continue;
        if (!i.complete) throw new CommandError(`GitHub returned only part of ${i.ref}, so it can't be refined now`, 409);
        add(i, contentHash(contentOf(i)));
        subs.push({ ref: i.ref, title: i.title, body: i.body });
      }
      repos = plan.setup.grants.map((g) => g.repo);
      return { target: { ref: pref, plan: plan.id, base }, subIssues: subs, repos, title, body };
    }
    const { issues } = await this.d.plans.readQueue(q.id);
    const issue = issues.find((i) => same(i));
    if (!issue) throw new CommandError(`${ref} isn't in its queue`, 404);
    if (!issue.complete) throw new CommandError(`GitHub returned only part of ${ref}, so it can't be refined now`, 409);
    add(issue, contentHash(contentOf(issue)));
    repos = isSingle(q) ? [q.issue.repo] : q.setup.grants.map((g) => g.repo);
    return { target: { ref: issue.ref, plan: q.id, base }, subIssues: [], repos, title: issue.title, body: issue.body };
  }

  /**
   * Apply a refinement's edits and new issues, as the user wrote them. Each
   * edited issue is saved to GitHub and approved in that version by the existing
   * edit flow, and refused if it changed on GitHub since the run was shown it.
   * Safe to send again after a failure.
   */
  async acceptEdits(pid: string, input: AcceptEditsInput, email: string): Promise<{ plan: string }> {
    if (!PROPOSAL_RE.test(pid)) throw new CommandError("no such proposal", 404);
    if (this.working.has(pid)) throw new CommandError("this proposal is being accepted right now", 409);
    this.working.add(pid);
    try {
      return await this.runEdits(email, pid, input);
    } finally {
      this.working.delete(pid);
    }
  }

  private async runEdits(email: string, pid: string, input: AcceptEditsInput): Promise<{ plan: string }> {
    const { plans, ops } = this.d;
    let st = plans.proposalState(pid);
    if (st?.status === "accepted" || st?.status === "rejected") throw new CommandError(`the proposal is already ${st.status}`, 409);
    const e = this.find(pid);
    const target = plans.target(e.run);
    if (!target) throw new CommandError("this proposal doesn't refine an existing issue; accept it as a plan", 409);
    const inputHash = createHash("sha256").update(JSON.stringify(input)).digest("hex");
    if (st) {
      if (st.hash !== input.hash || st.revision !== input.revision || st.input !== inputHash) {
        throw new CommandError("accepting this proposal has started with other content; send the same version again", 409);
      }
    } else {
      if (e.revision !== input.revision || proposalHash(e.proposal) !== input.hash) {
        throw new CommandError("the proposal has changed since you opened it; look at it again", 409);
      }
      await this.checkEdits(e.proposal, target, input);
      st = { status: "accepting", revision: input.revision, hash: input.hash, at: this.iso(), input: inputHash, planId: target.plan, issues: {}, rules: [], credentials: [] };
      plans.saveProposalState(pid, st);
    }
    const save = () => plans.saveProposalState(pid, st!);
    const made = new Map<string, string>();
    for (const [k, r] of Object.entries(st.issues)) if (r.ref && !k.includes("#")) made.set(k, r.ref);
    const resolve = (d: string) => made.get(d) ?? d;

    for (const key of creationOrder(input.creates.map((c) => ({ key: c.key, priority: c.priority, dependsOn: c.dependsOn.filter((d) => input.creates.some((x) => x.key === d)) })))) {
      const c = input.creates.find((x) => x.key === key)!;
      const rec = (st.issues[key] ??= {});
      if (!rec.ref) {
        rec.ref = await ops.createIssue(email, target.plan, c.repo, { title: c.title, body: c.body, priority: c.priority, blockedBy: c.dependsOn.map(resolve) });
        save();
      }
      made.set(key, rec.ref);
    }
    for (const ed of input.edits) {
      const rec = (st.issues[ed.ref] ??= {});
      if (rec.approved) continue;
      const want = { title: ed.title, body: ed.body, priority: ed.priority };
      if (ed.ref === target.ref && !isSingle(plans.queue(target.plan))) {
        await ops.editPlan(email, target.plan, { title: want.title, body: want.body, hash: ed.hash });
      } else {
        await ops.editIssue(email, target.plan, ed.ref, ed.hash, { ...want, blockedBy: ed.blockedBy.map(resolve) });
      }
      rec.approved = true; save();
    }
    st.status = "accepted";
    save();
    this.d.audit("accepted plan edits", e.proposal.title,
      `${pid} revision ${input.revision}; ${input.edits.length} edited, ${input.creates.length} new in ${target.ref}`);
    return { plan: target.plan };
  }

  /** Everything that can be checked before anything is written. */
  private async checkEdits(p: ProposalContent, target: RefineTarget, input: AcceptEditsInput): Promise<void> {
    if (!input.edits.length && !input.creates.length) throw new CommandError("there is nothing to apply");
    const proposed = new Set(p.issues.map((i) => i.replaces?.toLowerCase()).filter(Boolean));
    const seen = new Set<string>();
    for (const ed of input.edits) {
      if (seen.has(ed.ref)) throw new CommandError(`${ed.ref} is edited twice`);
      seen.add(ed.ref);
      const base = target.base[ed.ref];
      if (!base || !proposed.has(ed.ref.toLowerCase())) throw new CommandError(`${ed.ref.slice(0, 100)} isn't an edit in this proposal`, 400);
      if (!ed.title.trim()) throw new CommandError(`give ${ed.ref} a title`);
      if (!PRIORITIES.includes(ed.priority)) throw new CommandError(`${ed.ref}: priority must be P0, P1 or P2`);
      // The version the user saw must be the one the run started from, and still the one on GitHub.
      if (ed.hash !== base.hash) throw new CommandError(`${ed.ref} has changed since the planner was shown it; start the refinement again`, 409);
    }
    const { issues } = await this.d.plans.readQueue(target.plan);
    const parent = isSingle(this.d.plans.queue(target.plan)) ? undefined : (await this.d.plans.read(target.plan)).parent;
    for (const ed of input.edits) {
      const now = ed.ref === target.ref && parent ? textHash(parent.title, parent.body) : (() => {
        const i = issues.find((x) => x.ref === ed.ref);
        return i && contentHash(contentOf(i));
      })();
      if (now !== ed.hash) throw new CommandError(`${ed.ref} has changed on GitHub since the proposal; it was not edited. Start the refinement again`, 409);
    }
    const keys = new Set<string>();
    for (const c of input.creates) {
      if (keys.has(c.key)) throw new CommandError(`issue key ${c.key} is used twice`);
      keys.add(c.key);
      if (!c.title.trim()) throw new CommandError(`give issue ${c.key} a title`);
      if (!PRIORITIES.includes(c.priority)) throw new CommandError(`issue ${c.key}: priority must be P0, P1 or P2`);
    }
    for (const c of input.creates) {
      for (const d of c.dependsOn) if (!keys.has(d) && !target.base[d] && !issues.some((i) => i.ref === d)) throw new CommandError(`issue ${c.key} depends on ${d.slice(0, 100)}, which isn't in the plan`);
    }
    creationOrder(input.creates.map((c) => ({ key: c.key, priority: c.priority, dependsOn: c.dependsOn.filter((d) => keys.has(d)) })));
  }

  reject(pid: string): void {
    const e = this.draft(pid);
    this.d.plans.saveProposalState(pid, { status: "rejected", revision: e.revision, hash: proposalHash(e.proposal), at: this.iso(), issues: {}, rules: [], credentials: [] });
    this.d.audit("rejected plan proposal", e.proposal.title, `${pid} revision ${e.revision}`);
  }

  /** Create everything the user accepted. Safe to send again after a failure. */
  async accept(email: string, pid: string, input: AcceptInput): Promise<{ plan: string }> {
    if (!PROPOSAL_RE.test(pid)) throw new CommandError("no such proposal", 404);
    if (this.working.has(pid)) throw new CommandError("this proposal is being accepted right now", 409);
    this.working.add(pid);
    try {
      return await this.run(email, pid, input);
    } finally {
      this.working.delete(pid);
    }
  }

  private async run(email: string, pid: string, input: AcceptInput): Promise<{ plan: string }> {
    const { plans, github } = this.d;
    let st = plans.proposalState(pid);
    if (st?.status === "accepted" || st?.status === "rejected") throw new CommandError(`the proposal is already ${st.status}`, 409);
    const inputHash = hashInput(input);
    if (st) {
      // A retry: the version it started with is the only one that can finish.
      if (st.hash !== input.hash || st.revision !== input.revision || st.input !== inputHash) {
        throw new CommandError("accepting this proposal has started with other content; send the same version again", 409);
      }
    } else {
      const e = this.find(pid);
      if (this.d.plans.target(e.run)) throw new CommandError("this proposal refines an existing issue; accept its edits instead", 409);
      if (e.revision !== input.revision || proposalHash(e.proposal) !== input.hash) {
        throw new CommandError("the proposal has changed since you opened it; look at it again", 409);
      }
      await this.check(input);
      st = {
        status: "accepting", revision: input.revision, hash: input.hash, at: this.iso(), input: inputHash,
        order: creationOrder(input.issues), issues: {}, rules: [], credentials: [],
      };
      plans.saveProposalState(pid, st);
    }
    const save = () => plans.saveProposalState(pid, st!);
    const issues = new Map(input.issues.map((i) => [i.key, i]));

    // 1. The Project, the parent issue and the sub-issues, dependencies first.
    if (!st.project) {
      let id: string;
      if ("id" in input.project) id = input.project.id;
      else id = (await github.createProject(email, await this.d.owner(), input.project.title.trim() || input.title.trim())).id;
      st.project = { id, fields: await github.ensureFields(email, id) };
      save();
    }
    const project = st.project;
    if (!st.parent) {
      if (st.parentCreating) st.parent = await this.find_(input.repo, pid, "parent");
      if (!st.parent) {
        st.parentCreating = true;
        save();
        st.parent = await github.createIssue(email, input.repo, input.title.trim(), withMarker(input.body, pid, "parent"));
      }
      save();
    }
    const parent = st.parent!;
    for (const key of st.order!) {
      const want = issues.get(key)!;
      const rec = (st.issues[key] ??= {});
      if (!rec.issue) {
        if (rec.creating) {
          const found = await this.find_(want.repo, pid, key);
          if (found) { rec.issue = found; save(); }
        }
        if (!rec.issue) {
          rec.creating = true;
          save();
          rec.issue = await github.createIssue(email, want.repo, want.title.trim(), withMarker(want.body, pid, key));
          save();
        }
      }
      const issue = rec.issue;
      if (!rec.deps) {
        await github.setDependencies(email, issue, want.dependsOn.map((k) => st!.issues[k]!.issue!.databaseId));
        rec.deps = true; save();
      }
      if (!rec.itemId) { rec.itemId = await github.addItem(email, project.id, issue.id); save(); }
      if (!rec.fields) {
        await github.setFields(email, project.id, rec.itemId, project.fields, { priority: want.priority });
        rec.fields = true; save();
      }
      if (!rec.sub) { await github.addSubIssue(email, parent, issue.databaseId); rec.sub = true; save(); }
    }

    // 2. The plan, with every issue approved as the user saw it.
    if (!st.planId) {
      // After a crash the plan may exist without being recorded here.
      const old = plans.list().find((p) => p.parent.id === parent.id);
      st.planId = (old ?? plans.add({
        parent: { id: parent.id, repo: parent.repo, number: parent.number }, projectId: project.id, fields: project.fields,
        setup: input.setup, workbench: "",
      })).id;
      save();
    }
    const planId = st.planId;
    for (const key of st.order!) {
      const rec = st.issues[key]!;
      if (rec.approved) continue;
      const want = issues.get(key)!;
      const ref = (m: MadeIssue) => `${m.repo}#${m.number}`;
      plans.saveApproved(planId, ref(rec.issue!), {
        title: want.title.trim(), body: withMarker(want.body, pid, key),
        blockedBy: want.dependsOn.map((k) => ref(st!.issues[k]!.issue!)),
      });
      rec.approved = true; save();
    }

    // 3. Hosts and credentials. They come before the workbench: its setup uses them.
    for (const h of input.hosts) {
      const host = this.d.normHost(h);
      if (st.rules.includes(host)) continue;
      await this.d.addRule(host);
      st.rules.push(host); save();
    }
    for (const c of input.credentials) {
      if (!c.value || st.credentials.includes(c.name)) continue;
      const { value, ...meta } = c;
      if (!this.d.credentialExists(c.name)) await this.d.createCredential(meta, value);
      st.credentials.push(c.name); save();
    }

    // The workbench gets the plan's setup, now that what it needs exists.
    const wb = input.workbench;
    if (wb.create && !st.workbenchMade) {
      if (!this.d.workbenchExists(wb.name)) await this.d.createWorkbench(wb.name, input.setup);
      st.workbenchMade = true; save();
    }
    if (!st.workbenchLinked) {
      if (plans.get(planId).workbench === wb.name) {
        // linked just before a crash
      } else if (wb.create) {
        plans.link(planId, wb.name);
      } else {
        await this.d.ops.link(planId, wb.name);
      }
      st.workbenchLinked = true; save();
    }

    // 4. Done.
    st.status = "accepted";
    save();
    await plans.read(planId).catch(() => undefined);
    this.d.audit("accepted plan proposal", input.title.trim(), [
      `${pid} revision ${input.revision}`, `${st.order!.length} issues under ${parent.repo}#${parent.number}`, `plan ${planId}`,
      `workbench ${wb.name}${wb.create ? " (new)" : ""}`, input.hosts.length ? `hosts: ${input.hosts.join(", ")}` : "",
      st.credentials.length ? `credentials: ${st.credentials.join(", ")}` : "",
    ].filter(Boolean).join("; "));
    return { plan: planId };
  }

  /** An issue made for this proposal before a crash, found by its marker. */
  private async find_(repo: string, pid: string, key: string): Promise<MadeIssue | undefined> {
    const m = marker(pid, key);
    const hit = (await this.d.github.openIssues(repo)).find((i) => i.body.includes(m));
    return hit && { id: hit.id, databaseId: hit.databaseId, repo: hit.repo, number: hit.number };
  }

  /** Everything that can be checked before anything is created. */
  private async check(input: AcceptInput): Promise<void> {
    if (!input.title.trim()) throw new CommandError("give the plan a title");
    const managed = (await this.d.repos()).map((r) => r.toLowerCase());
    if (!managed.includes(input.repo.toLowerCase())) throw new CommandError(`${input.repo} is not a managed repository`, 403);
    if ("id" in input.project && !(await this.d.github.listProjects(await this.d.owner())).some((p) => p.id === (input.project as { id: string }).id)) {
      throw new CommandError("no such Project", 404);
    }
    if (!input.issues.length) throw new CommandError("a plan needs at least one issue");
    const granted = new Set(input.setup.grants.map((g) => g.repo.toLowerCase()));
    if (!granted.size) throw new CommandError("a plan needs at least one repository");
    const keys = new Set<string>();
    for (const i of input.issues) {
      if (keys.has(i.key)) throw new CommandError(`issue key ${i.key} is used twice`);
      keys.add(i.key);
      if (!i.title.trim()) throw new CommandError(`give issue ${i.key} a title`);
      if (!PRIORITIES.includes(i.priority)) throw new CommandError(`issue ${i.key}: priority must be P0, P1 or P2`);
      if (!managed.includes(i.repo.toLowerCase())) throw new CommandError(`${i.repo} is not a managed repository`, 403);
      if (!granted.has(i.repo.toLowerCase())) throw new CommandError(`${i.repo} isn't in the plan's setup`);
    }
    for (const i of input.issues) {
      for (const d of i.dependsOn) if (!keys.has(d)) throw new CommandError(`issue ${i.key} depends on ${d}, which isn't in the plan`);
      if (new Set(i.dependsOn).size !== i.dependsOn.length || i.dependsOn.includes(i.key)) throw new CommandError(`issue ${i.key} has a bad dependency list`);
    }
    creationOrder(input.issues);
    const { name, create } = input.workbench;
    this.d.ops.notPlanner(name);
    this.d.plans.checkLinks({ workbench: name });
    if (create ? this.d.workbenchExists(name) : !this.d.isHeadless(name)) {
      throw new CommandError(create ? `${name} already exists` : `${name} isn't a headless workbench`);
    }
    for (const h of input.hosts) this.d.normHost(h);
    const typed = new Set(input.credentials.filter((c) => c.value).map((c) => c.name));
    for (const c of input.credentials) {
      if (c.value && this.d.credentialExists(c.name)) throw new CommandError(`a credential named ${c.name} already exists`);
    }
    for (const c of input.setup.credentials) {
      if (!typed.has(c.name) && !this.d.credentialExists(c.name)) {
        throw new CommandError(`the setup uses the credential ${c.name}, which doesn't exist: type its value or remove it from the setup`);
      }
    }
  }

  private iso(): string { return new Date(this.d.now()).toISOString(); }
}

/** What will be created, without the secret values. */
function hashInput(i: AcceptInput): string {
  const credentials = i.credentials.map(({ value, ...c }) => ({ ...c, typed: !!value }));
  return createHash("sha256").update(JSON.stringify({ ...i, credentials })).digest("hex");
}
