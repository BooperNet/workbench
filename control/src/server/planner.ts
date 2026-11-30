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
import type { PlanOps } from "./plan-ops.ts";
import type { MadeIssue, Plans } from "./plans.ts";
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
}

export interface AcceptIssue {
  key: string; title: string; body: string; repo: string; priority: Priority; estimate: number; dependsOn: string[];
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
  ops: Pick<PlanOps, "link" | "notPlanner">;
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
const withMarker = (body: string, pid: string, key: string) => `${body.replace(/\s+$/, "")}\n\n${marker(pid, key)}`;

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
        await github.setFields(email, project.id, rec.itemId, project.fields, { priority: want.priority, estimate: want.estimate });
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
        blockedBy: want.dependsOn.map((k) => ref(st!.issues[k]!.issue!)), estimate: want.estimate,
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
      if (!Number.isInteger(i.estimate) || i.estimate < 1) throw new CommandError(`give issue ${i.key} an estimate`);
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
